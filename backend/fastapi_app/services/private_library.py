"""Private, offline lab index. Never write cards or page selections to the public DB."""
from contextlib import closing, contextmanager
from datetime import datetime
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import sqlite3
from urllib.parse import urlsplit

from fastapi_app.services.mixed_catalog_store import CatalogStore, slug

SOURCE = "damconuong"
BOOK = re.compile(r"[\w!-]{1,300}")
TOKEN = re.compile(r"dcn-(?:ch|p)-[a-zA-Z0-9_-]{1,500}")
IMAGE_HOSTS = {"dcnvn2.mbpro.vip", "zs.wtcdn.xyz", "damconuong.cafe"}


def image_url(url):
    try:
        parsed = urlsplit(url or "")
        if parsed.scheme == "https" and parsed.netloc in IMAGE_HOSTS and "\\" not in url:
            return url
    except ValueError:
        pass
    return ""


def library_path():
    default = Path(__file__).resolve().parents[3] / "private-library" / "dcn.sqlite3"
    return Path(os.getenv("PRIVATE_LIBRARY_PATH") or default)


class Library(CatalogStore):
    sources = frozenset({SOURCE})

    def __init__(self, path, public_path=None):
        self.public_path = public_path
        self.page_scope = "combined" if public_path else "private"
        if not public_path:
            self.required_sources = self.sources
        else:
            # Resolve only the 24 selected keys. Joining the UNION view here
            # would scan both catalogs even on a warm page jump.
            self.page_rows = """
                SELECT coalesce(a.payload,b.payload) AS payload,coalesce(s.views,0) AS views,
                       coalesce(s.average,0) AS average,coalesce(s.count,0) AS count
                FROM selected p
                LEFT JOIN main.cards a ON a.card_key=-p.card_key
                LEFT JOIN shared.cards b ON b.card_key=p.card_key
                LEFT JOIN shared.statistics s ON s.source=b.source AND s.id=b.id
                WHERE p.token=? AND p.position>=? AND p.position<? ORDER BY p.position"""
        super().__init__(path)

    @contextmanager
    def page_connection(self):
        with self.connection() as db:
            if self.public_path:
                # Only this short-lived admin connection sees both catalogs.
                # Negative keys keep the namespaces disjoint. All writes (including
                # snapshot positions) still target the private main database.
                db.execute("ATTACH DATABASE ? AS shared", (str(self.public_path),))
                db.executescript("""
                    CREATE TEMP VIEW cards AS
                    SELECT -card_key AS card_key,source,id,title,search,updated,status,year,mature,sort_title
                    FROM main.cards UNION ALL
                    SELECT card_key,source,id,title,search,updated,status,year,mature,sort_title FROM shared.cards;
                    CREATE TEMP VIEW tags AS
                    SELECT -card_key AS card_key,tag FROM main.tags UNION ALL SELECT card_key,tag FROM shared.tags;
                    CREATE TEMP VIEW statistics AS SELECT * FROM shared.statistics;
                    CREATE TEMP VIEW metadata AS SELECT * FROM shared.metadata;
                """)
            yield db

    def preview(self, keyword):
        terms = slug(keyword).split("-") if keyword else []
        if keyword and not any(terms):
            return []
        where = " WHERE " + " AND ".join("search LIKE ?" for _ in terms) if terms else ""
        with self.connection() as db:
            rows = db.execute("SELECT payload FROM cards" + where + " ORDER BY updated DESC, sort_title LIMIT ?",
                              [*("%" + term + "%" for term in terms), 6 if keyword else 10])
            return [json.loads(r[0])["raw"] for r in rows]

    def detail(self, book):
        with self.connection() as db:
            row = db.execute("SELECT payload FROM cards WHERE source=? AND id=?", (SOURCE, "dcn-" + book)).fetchone()
            if not row:
                return None
            item = json.loads(row[0])["raw"]
            item["content"] = db.execute("SELECT description FROM details WHERE book=?", (book,)).fetchone()[0]
            item["chapters"] = [dict(r) for r in db.execute(
                "SELECT token,name,path,EXISTS(SELECT 1 FROM images i WHERE i.token=c.token) AS available "
                "FROM chapters c WHERE book=? ORDER BY position", (book,))]
            return item

    def pages(self, token):
        with self.connection() as db:
            row = db.execute("SELECT pages FROM images WHERE token=?", (token,)).fetchone()
            return json.loads(row[0]) if row else []


@lru_cache(maxsize=2)
def _open(path, public_path, identity):
    return Library(path, public_path)


def library(public_path=None):
    path = library_path()
    return _open(path, public_path, path.stat().st_ino)


def _chapter_path(book, url):
    prefix = "https://damconuong.cafe/truyen/" + book + "/"
    part = (url or "").removeprefix(prefix)
    return part if part not in (".", "..") and re.fullmatch(r"[a-zA-Z0-9_.-]+", part) else ""


def build_index(snapshot, destination):
    """Import a local lab export into a NEW file. Publish only after closing it."""
    if destination.exists():
        raise FileExistsError(destination)
    dest = Library(destination)
    with closing(sqlite3.connect(snapshot.resolve().as_uri() + "?mode=ro", uri=True)) as src:
        src.row_factory = sqlite3.Row
        src.execute("BEGIN")

        def cards():
            for row in src.execute("SELECT * FROM manga ORDER BY listing_score DESC"):
                book = row["slug"]
                if not BOOK.fullmatch(book):
                    continue
                tags = json.loads(row["genres_json"] or "[]")
                status = {"hoan-thanh": "completed", "tam-ngung": "hiatus"}.get(slug(row["status"]), "ongoing")
                try:
                    date = datetime.fromisoformat(row["updated_at"] or "")
                except ValueError:
                    date = None
                identifier = "dcn-" + book
                raw = dict(id=identifier, slug=identifier, source=SOURCE, is_mature=True, name=row["title"],
                           cover_url=image_url(row["cover_url"]), status=status, updatedAt=row["updated_at"],
                           category=[{"name": t} for t in tags], latest=row["latest_chapter_name"] or row["latest_chapter_num"])
                yield dict(id=identifier, source=SOURCE, title=row["title"], status=status, mature=True, tags=tags,
                           year=date.year if date else 0, updated=date.timestamp() if date else 0, raw=raw)

        dest.replace_source(SOURCE, cards(), "1")
        with dest.connection() as db:
            db.executescript("""
                CREATE INDEX preview_order ON cards(updated DESC,sort_title);
                CREATE TABLE details(book TEXT PRIMARY KEY,description TEXT);
                CREATE TABLE chapters(token TEXT PRIMARY KEY,book TEXT,name TEXT,path TEXT,position INTEGER);
                CREATE INDEX chapter_book ON chapters(book,position);
                CREATE TABLE images(token TEXT PRIMARY KEY,pages TEXT);
            """)
            db.executemany("INSERT INTO details VALUES(?,?)", src.execute("SELECT slug,description FROM manga"))
            for row in src.execute("SELECT token,slug,name,url,position FROM chapters"):
                path = _chapter_path(row["slug"], row["url"])
                if path and TOKEN.fullmatch(row["token"]):
                    db.execute("INSERT INTO chapters VALUES(?,?,?,?,?)",
                               (row["token"], row["slug"], row["name"], path, row["position"]))
            for r in src.execute("SELECT slug,latest_chapter_token,latest_chapter_name,latest_chapter_url FROM manga"):
                path = _chapter_path(r[0], r[3])
                if path and TOKEN.fullmatch(r[1] or ""):
                    db.execute("INSERT OR IGNORE INTO chapters VALUES(?,?,?,?,?)", (r[1], r[0], r[2], path, -1))
            for token, prefix, files in src.execute("SELECT token,cdn_prefix,files_json FROM chapter_pages"):
                pages = [image_url((prefix or "") + f) for f in json.loads(files)]
                if pages and all(pages):
                    db.execute("INSERT INTO images VALUES(?,?)", (token, json.dumps(pages)))
            return db.execute("SELECT count(*) FROM cards").fetchone()[0]


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Build private MangaHub library from a lab snapshot")
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    print(build_index(args.snapshot, args.destination))
