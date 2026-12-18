"""Bounded public catalog index; pagination never fetches a source or image.

Only public card data and aggregate counters belong here. Authentication,
whitelist/revocation decisions and private user data stay in their own stores.
"""
from contextlib import contextmanager
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
import time
import unicodedata
from uuid import uuid4


class CatalogPreparing(RuntimeError):
    pass


def slug(value):
    value = unicodedata.normalize("NFKD", str(value or "").casefold().replace("đ", "d"))
    return re.sub(r"[^a-z0-9]+", "-", "".join(c for c in value if not unicodedata.combining(c))).strip("-")


_ALPHABET = {letter: number for number, letter in enumerate("aăâbcdđeêfghijklmnoôơpqrstuưvwxyz")}


@lru_cache(maxsize=4096)
def _title_key(value):
    # Vietnamese primary letters remain distinct; ignore tones/punctuation and
    # compare digit runs numerically, as the existing vi/numeric UI collator.
    text = unicodedata.normalize("NFD", str(value or "").casefold())[:800]
    text = text.replace("a\u0306", "ă").replace("a\u0302", "â").replace("e\u0302", "ê")
    text = text.replace("o\u0302", "ô").replace("o\u031b", "ơ").replace("u\u031b", "ư")
    text = "".join(c for c in text if not unicodedata.combining(c))
    return tuple((0, int(part)) if part.isdecimal() else
        (1, tuple(_ALPHABET.get(c, 100 + ord(c)) for c in part))
        for part in re.findall(r"\d+|[^\W\d_]+", text, re.UNICODE))


def _collate(left, right):
    a, b = _title_key(left), _title_key(right)
    return (a > b) - (a < b)


def _sort_title(value):
    # Persist the primary Vietnamese/numeric key once. SQLite then sorts native
    # strings instead of calling Python repeatedly for 25,000 public titles.
    return ''.join('0' + f'{len(str(part)):08d}' + str(part) + '!' if kind == 0 else
        '1' + ''.join(f'{weight:06x}' for weight in part) + '!' for kind, part in _title_key(value))


_ORDERS = {
    "latest": "c.updated DESC,c.sort_title,c.source,c.id",
    "popular": "coalesce(s.views,0) DESC,c.updated DESC,c.sort_title,c.source,c.id",
    "rating": "coalesce(s.average,0) DESC,coalesce(s.count,0) DESC,coalesce(s.views,0) DESC,c.updated DESC,c.sort_title,c.source,c.id",
    "alphabetical": "c.sort_title,c.updated DESC,c.source,c.id",
}
_INSERT_CARD = 'INSERT INTO cards(source,id,title,search,updated,status,year,mature,sort_title,payload) VALUES(?,?,?,?,?,?,?,?,?,?)'


class CatalogStore:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS cards(
                    card_key INTEGER PRIMARY KEY,source TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,
                    search TEXT NOT NULL,updated REAL NOT NULL,status TEXT NOT NULL,
                    year INTEGER NOT NULL,mature INTEGER NOT NULL,sort_title TEXT NOT NULL,payload TEXT NOT NULL,
                    UNIQUE(source,id));
                CREATE INDEX IF NOT EXISTS card_updated ON cards(updated DESC);
                CREATE TABLE IF NOT EXISTS tags(
                    card_key INTEGER NOT NULL,tag TEXT NOT NULL,
                    PRIMARY KEY(card_key,tag),
                    FOREIGN KEY(card_key) REFERENCES cards(card_key) ON DELETE CASCADE) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS tag_lookup ON tags(tag,card_key);
                CREATE TABLE IF NOT EXISTS statistics(
                    source TEXT NOT NULL,id TEXT NOT NULL,views INTEGER NOT NULL,
                    average REAL NOT NULL,count INTEGER NOT NULL,
                    PRIMARY KEY(source,id)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS selections(
                    token TEXT PRIMARY KEY,filter_key TEXT NOT NULL,created REAL NOT NULL,
                    expires REAL NOT NULL,total INTEGER NOT NULL,revision TEXT NOT NULL) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS selected(
                    token TEXT NOT NULL,position INTEGER NOT NULL,card_key INTEGER NOT NULL,
                    PRIMARY KEY(token,position),
                    FOREIGN KEY(token) REFERENCES selections(token) ON DELETE CASCADE) WITHOUT ROWID;
            """)
            if 'revision' not in {row[1] for row in db.execute('PRAGMA table_info(selections)')}:
                db.execute("ALTER TABLE selections ADD COLUMN revision TEXT NOT NULL DEFAULT ''")
            if 'sort_title' not in {row[1] for row in db.execute('PRAGMA table_info(cards)')}:
                db.execute("ALTER TABLE cards ADD COLUMN sort_title TEXT NOT NULL DEFAULT ''")
                db.executemany('UPDATE cards SET sort_title=? WHERE card_key=?',
                    [(_sort_title(row['title']), row['card_key']) for row in db.execute('SELECT card_key,title FROM cards')])
            db.execute('DROP INDEX IF EXISTS card_title')
            db.execute('CREATE INDEX IF NOT EXISTS card_natural_title ON cards(sort_title)')
            # Keep the small identity projection in sync with each card. Scanning
            # it avoids parsing every chapter/cover payload on a revision change.
            if not self.page_scope:
                db.execute("""CREATE INDEX IF NOT EXISTS card_identities
                    ON cards(source,id,json_extract(payload,'$.aliases'))""")
                # Selection building needs only these fields and the rowid.
                # The identity index alone caused a random payload-table read
                # for every title on a cold, memory-constrained VPS.
                db.execute("""CREATE INDEX IF NOT EXISTS card_browse
                    ON cards(source,id,updated,sort_title,status,year,mature,search)""")

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.path, timeout=2)
        db.row_factory = sqlite3.Row
        db.create_collation("MANGA_VI", _collate)
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=NORMAL")
        db.execute("PRAGMA cache_size=-2048")
        db.execute("PRAGMA mmap_size=0")
        db.execute("PRAGMA temp_store=FILE")
        db.execute("PRAGMA max_page_count=32768")
        db.execute("PRAGMA journal_size_limit=4194304")
        db.execute("PRAGMA wal_autocheckpoint=256")
        try:
            with db:
                yield db
        finally:
            db.close()

    sources = frozenset({"truyenqq", "mangadex"})
    page_scope = ""
    required_sources = sources
    page_rows = """SELECT c.payload,coalesce(s.views,0) AS views,
        coalesce(s.average,0) AS average,coalesce(s.count,0) AS count
        FROM selected p JOIN cards c ON c.card_key=p.card_key
        LEFT JOIN statistics s ON s.source=c.source AND s.id=c.id
        WHERE p.token=? AND p.position>=? AND p.position<? ORDER BY p.position"""

    @classmethod
    def _card(cls, source, item):
        if source not in cls.sources or not item.get("id") or not item.get("title"):
            raise ValueError("A catalog card needs a verified source, identity and title")
        return (source, item["id"], item["title"], slug(item["title"] + " " + " ".join(item.get("search_titles", []))),
            float(item.get("updated") or 0), item.get("status") or "ongoing",
            int(item.get("year") or 0), int(bool(item.get("mature"))), _sort_title(item['title']),
            json.dumps(item, ensure_ascii=False, separators=(",", ":")))

    def replace_source(self, source, items, version):
        """Atomically publish a complete source; never label a partial crawl ready."""
        with self.connection() as db:
            db.execute("DELETE FROM cards WHERE source=?", (source,))
            for item in items:
                row = self._card(source, item)
                card_key = db.execute(_INSERT_CARD, row).lastrowid
                db.executemany("INSERT OR IGNORE INTO tags VALUES(?,?)",
                    [(card_key, slug(tag)) for tag in item.get("tags", []) if slug(tag)])
            db.execute("INSERT OR REPLACE INTO metadata VALUES(?,?)", (source + ":version", str(version)))
            # A full replacement can remove identities. Retire their frozen
            # orders together, rather than returning short pages with dead IDs.
            db.execute("DELETE FROM selections")
            self._touch(db)

    @staticmethod
    def _touch(db):
        db.execute("INSERT INTO metadata VALUES('catalog:revision','1') ON CONFLICT(key) DO UPDATE SET value=cast(value AS INTEGER)+1")

    def cards(self, source, ids):
        with self.connection() as db:
            return {row['id']: json.loads(row['payload']) for row in db.execute(
                'SELECT id,payload FROM cards WHERE source=? AND id IN(SELECT value FROM json_each(?))', (source, json.dumps(list(ids))))}

    def version(self, source):
        with self.connection() as db:
            row = db.execute("SELECT value FROM metadata WHERE key=?", (source + ":version",)).fetchone()
            return row[0] if row else ""

    def revision(self):
        with self.connection() as db:
            row = db.execute("SELECT value FROM metadata WHERE key='catalog:revision'").fetchone()
            return row[0] if row else ''

    def observe(self, source, items, version=None, _db=None):
        """Update verified public cards without moving an existing selection."""
        if _db is None:
            with self.connection() as db:
                return self.observe(source, items, version, _db=db)
        db = _db
        changed = False
        for item in items:
            row = self._card(source, item)
            previous = db.execute("SELECT payload FROM cards WHERE source=? AND id=?", (source, item["id"])).fetchone()
            if previous and previous[0] == row[-1]:
                continue
            changed = True
            if previous:
                before = json.loads(previous[0])
                if any(before.get(key) != item.get(key) for key in ('mature', 'tags', 'status', 'year')):
                    db.execute('DELETE FROM selections')
            db.execute(_INSERT_CARD + " ON CONFLICT(source,id) DO UPDATE SET "
                "title=excluded.title,search=excluded.search,updated=excluded.updated,status=excluded.status,"
                "year=excluded.year,mature=excluded.mature,sort_title=excluded.sort_title,payload=excluded.payload", row)
            card_key = db.execute('SELECT card_key FROM cards WHERE source=? AND id=?', (source, item['id'])).fetchone()[0]
            db.execute("DELETE FROM tags WHERE card_key=?", (card_key,))
            db.executemany("INSERT OR IGNORE INTO tags VALUES(?,?)",
                [(card_key, slug(tag)) for tag in item.get("tags", []) if slug(tag)])
        if version is not None:
            db.execute("INSERT OR REPLACE INTO metadata VALUES(?,?)", (source + ":version", str(version)))
        if changed:
            self._touch(db)

    def observe_delta(self, source, items, expected, version):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT value FROM metadata WHERE key=?", (source + ":version",)).fetchone()
            if not current or current[0] != expected:
                return False
            self.observe(source, items, version, _db=db)
            return True

    def reconcile(self, source, items, version):
        items = list(items)
        # Source removals and the new version publish in one transaction.
        with self.connection() as db:
            ids = json.dumps([row['id'] for row in items])
            removed = db.execute('DELETE FROM cards WHERE source=? AND id NOT IN(SELECT value FROM json_each(?))',
                (source, ids)).rowcount
            if removed:
                db.execute('DELETE FROM selections')
                self._touch(db)
            self.observe(source, items, version, _db=db)

    def identities(self):
        with self.connection() as db:
            index = "" if self.page_scope else " INDEXED BY card_identities"
            return [(row["source"], row["id"], json.loads(row["aliases"] or "[]"))
                    for row in db.execute("SELECT source,id,json_extract(payload,'$.aliases') AS aliases FROM cards" + index)]

    def replace_statistics(self, rows, version):
        with self.connection() as db:
            previous = db.execute("SELECT value FROM metadata WHERE key='statistics:version'").fetchone()
            if previous and previous["value"] == str(version):
                return
            db.execute("DELETE FROM statistics")
            db.executemany("INSERT INTO statistics VALUES(?,?,?,?,?)",
                [(row["source"], row["id"], max(0, int(row.get("views") or 0)),
                  max(0, float(row.get("average") or 0)), max(0, int(row.get("count") or 0))) for row in rows])
            db.execute("INSERT OR REPLACE INTO metadata VALUES('statistics:version',?)", (str(version),))

    def page_connection(self):
        return self.connection()

    def page(self, *, page=1, limit=24, sort="popular", genres=(), status="", year=None,
             min_rating=0, mature=False, keyword="", hidden=(), snapshot=""):
        if sort not in _ORDERS:
            raise ValueError("Unsupported browse order")
        limit = max(1, min(24, int(limit)))
        groups = [sorted({slug(alias) for alias in group if slug(alias)}) for group in genres]
        options = [sort, groups, status, year, min_rating, mature, slug(keyword), sorted(set(hidden))]
        if self.page_scope:
            options.append(self.page_scope)
        key = hashlib.sha256(json.dumps(options, ensure_ascii=False).encode()).hexdigest()
        now = time.time()
        with self.page_connection() as db:
            # WAL readers can use a published selection during a catalog write.
            # On a miss, release the read snapshot and recheck under the writer
            # lock in case a concurrent request already built this selection.
            for begin in ("BEGIN", "BEGIN IMMEDIATE"):
                db.execute(begin)
                versions = dict(db.execute("SELECT key,value FROM metadata"))
                if not all(s + ":version" in versions for s in self.required_sources):
                    raise CatalogPreparing("Source catalogs must be prepared")
                revision = versions.get('catalog:revision', '')
                if sort in {'popular', 'rating'} or min_rating:
                    revision += ':' + versions.get('statistics:version', '')
                if snapshot:
                    selected = db.execute("SELECT * FROM selections WHERE token=? AND filter_key=? AND expires>?",
                        (snapshot, key, now)).fetchone()
                else:
                    selected = db.execute("SELECT * FROM selections WHERE filter_key=? AND revision=? AND expires>? ORDER BY created DESC LIMIT 1",
                        (key, revision, now)).fetchone()
                if selected is not None or begin == "BEGIN IMMEDIATE":
                    break
                db.rollback()
            if selected is None:
                db.execute("DELETE FROM selections WHERE expires<=?", (now,))
                conditions, args = [], []
                if not mature:
                    conditions.append("c.mature=0")
                if status:
                    conditions.append("c.status=?"); args.append(status)
                if year:
                    conditions.append("c.year=?"); args.append(int(year))
                if min_rating:
                    conditions.append("coalesce(s.average,0)>=?"); args.append(float(min_rating))
                for term in slug(keyword).split("-"):
                    if term:
                        conditions.append("c.search LIKE ?"); args.append("%" + term + "%")
                if hidden:
                    conditions.append("c.id NOT IN (SELECT value FROM json_each(?))")
                    args.append(json.dumps(sorted(set(hidden))))
                for group in groups:
                    conditions.append("EXISTS(SELECT 1 FROM tags g WHERE g.card_key=c.card_key AND g.tag IN (SELECT value FROM json_each(?)))")
                    args.append(json.dumps(group))
                where = " WHERE " + " AND ".join(conditions) if conditions else ""
                token = uuid4().hex
                db.execute("INSERT INTO selections(token,filter_key,created,expires,total,revision) VALUES(?,?,?,?,?,?)",
                    (token, key, now, now + 900, 0, revision))
                source = "cards c" + (" INDEXED BY card_browse" if not self.page_scope else "")
                total = db.execute("INSERT INTO selected SELECT ?,row_number() OVER (ORDER BY " + _ORDERS[sort] +
                    ")-1,c.card_key FROM " + source + " LEFT JOIN statistics s ON s.source=c.source AND s.id=c.id" + where,
                    [token, *args]).rowcount
                db.execute("UPDATE selections SET total=? WHERE token=?", (total, token))
                db.execute("DELETE FROM selections WHERE token NOT IN(SELECT token FROM selections ORDER BY created DESC LIMIT 8)")
                selected = {"token": token, "total": total}
            total, token = selected["total"], selected["token"]
            pages = max(1, math.ceil(total / limit))
            current = min(max(1, int(page)), pages)
            rows = db.execute(self.page_rows,
                (token, (current - 1) * limit, current * limit)).fetchall()
            items = [{**json.loads(row["payload"]), "views": row["views"],
                "rating_average": row["average"], "rating_count": row["count"]} for row in rows]
            return {"items": items, "snapshot": token, "total": total,
                "page": current, "pages": pages, "limit": limit}
