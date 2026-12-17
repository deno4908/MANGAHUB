"""Normalized, indexed SQLite store with WAL, FTS5 search, and CDN prefix compression."""
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import time
import unicodedata

from export_mh import chapter_id
from extract import ORIGIN, prefer_chapter

_TOKEN_RE = re.compile(r"[0-9a-z]+")


def fold_vi(text):
    """Lowercase and strip Vietnamese diacritics for fast accent-insensitive search."""
    if not text:
        return ""
    s = text.replace("đ", "d").replace("Đ", "D")
    s = unicodedata.normalize("NFKD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return " ".join(s.casefold().split())


def compress_pages(pages):
    """Split a list of CDN image URLs into (common_dir_prefix, relative_filenames)."""
    if not pages:
        return "", []
    if len(pages) == 1:
        idx = pages[0].rfind("/")
        if idx >= 0:
            return pages[0][:idx + 1], [pages[0][idx + 1:]]
        return "", list(pages)
    cp = os.path.commonprefix(pages)
    idx = cp.rfind("/")
    prefix = cp[:idx + 1] if idx >= 0 else ""
    if not prefix:
        return "", list(pages)
    return prefix, [p[len(prefix):] for p in pages]


def expand_pages(prefix, files):
    if not prefix:
        return list(files)
    return [prefix + f for f in files]


def _fts_query(keyword):
    tokens = _TOKEN_RE.findall(fold_vi(keyword))
    if not tokens:
        return None
    return " ".join(f'"{t}"*' for t in tokens[:8])


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS pages (
    url TEXT PRIMARY KEY,
    kind TEXT,
    checked_at TEXT,
    payload TEXT
);
CREATE TABLE IF NOT EXISTS lookup (
    token TEXT PRIMARY KEY,
    url TEXT
);
CREATE TABLE IF NOT EXISTS fetched (
    url TEXT PRIMARY KEY,
    stamp REAL
);
CREATE TABLE IF NOT EXISTS manga (
    slug TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    title_norm TEXT NOT NULL,
    url TEXT NOT NULL,
    cover_url TEXT DEFAULT '',
    status TEXT DEFAULT '',
    description TEXT DEFAULT '',
    genres_json TEXT DEFAULT '[]',
    latest_chapter_name TEXT DEFAULT '',
    latest_chapter_num TEXT DEFAULT '',
    latest_chapter_url TEXT DEFAULT '',
    latest_chapter_token TEXT DEFAULT '',
    chapter_count INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT '',
    updated_label TEXT DEFAULT '',
    listing_score REAL DEFAULT 0,
    listing_page INTEGER DEFAULT 0,
    detail_latest_url TEXT DEFAULT '',
    detail_fetched_at REAL DEFAULT 0,
    updated_epoch REAL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_manga_score ON manga(listing_score DESC, slug);
CREATE INDEX IF NOT EXISTS idx_manga_title ON manga(title_norm);
CREATE INDEX IF NOT EXISTS idx_manga_chapters ON manga(chapter_count DESC, listing_score DESC);
CREATE INDEX IF NOT EXISTS idx_manga_detail_state ON manga(detail_fetched_at, listing_score DESC);

CREATE TABLE IF NOT EXISTS genres (
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    genre_norm TEXT NOT NULL,
    url TEXT NOT NULL,
    total_pages INTEGER DEFAULT 0,
    last_crawled_page INTEGER DEFAULT 0,
    completed INTEGER DEFAULT 0,
    updated_at REAL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_genres_norm ON genres(genre_norm);

CREATE TABLE IF NOT EXISTS manga_genres (
    slug TEXT NOT NULL,
    genre TEXT NOT NULL,
    genre_norm TEXT NOT NULL,
    PRIMARY KEY (slug, genre_norm)
);
CREATE INDEX IF NOT EXISTS idx_mg_genre ON manga_genres(genre_norm, slug);

CREATE TABLE IF NOT EXISTS chapters (
    token TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    number TEXT DEFAULT '',
    position INTEGER NOT NULL,
    updated_label TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_chapters_slug_pos ON chapters(slug, position);

CREATE TABLE IF NOT EXISTS chapter_pages (
    token TEXT PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL,
    title TEXT DEFAULT '',
    chapter_num TEXT DEFAULT '',
    cdn_prefix TEXT DEFAULT '',
    files_json TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    fetched_at REAL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cp_slug ON chapter_pages(slug);

CREATE TABLE IF NOT EXISTS crawl_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);
"""


class CatalogStore:
    """High-speed normalized SQLite repository with backward compatibility for legacy tables."""

    def __init__(self, db_path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.has_fts = False
        with closing(self.connect()) as con:
            con.executescript(SCHEMA_SQL)
            try:
                con.execute(
                    "CREATE VIRTUAL TABLE IF NOT EXISTS manga_fts "
                    "USING fts5(slug UNINDEXED, title, title_norm)"
                )
                self.has_fts = True
            except sqlite3.OperationalError:
                self.has_fts = False
            self._hydrate_legacy_if_needed(con)
            con.commit()

    def connect(self):
        con = sqlite3.connect(self.db_path, timeout=15.0)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA journal_mode = WAL")
        con.execute("PRAGMA synchronous = NORMAL")
        con.execute("PRAGMA cache_size = -16000")
        con.execute("PRAGMA temp_store = MEMORY")
        con.execute("PRAGMA busy_timeout = 5000")
        return con

    def _hydrate_legacy_if_needed(self, con):
        manga_count = con.execute("SELECT COUNT(*) FROM manga").fetchone()[0]
        if manga_count > 0:
            return
        legacy_rows = con.execute("SELECT payload FROM pages").fetchall()
        if not legacy_rows:
            return
        parsed = [json.loads(r[0]) for r in legacy_rows]
        self._ingest_rows_in_tx(con, parsed, base_score=time.time(), store_raw_pages=False)

    def _sync_fts(self, con, slug, title, title_norm):
        if not self.has_fts:
            return
        con.execute("DELETE FROM manga_fts WHERE slug = ?", (slug,))
        con.execute(
            "INSERT INTO manga_fts (slug, title, title_norm) VALUES (?, ?, ?)",
            (slug, title, title_norm),
        )

    def get_state(self, key, default=None):
        with closing(self.connect()) as con:
            row = con.execute("SELECT value FROM crawl_state WHERE key = ?", (key,)).fetchone()
        return row[0] if row else default

    def set_state(self, key, value, con=None):
        now = time.time()
        if con is not None:
            con.execute(
                "INSERT OR REPLACE INTO crawl_state (key, value, updated_at) VALUES (?, ?, ?)",
                (key, str(value), now),
            )
            return
        with closing(self.connect()) as conn, conn:
            conn.execute(
                "INSERT OR REPLACE INTO crawl_state (key, value, updated_at) VALUES (?, ?, ?)",
                (key, str(value), now),
            )

    def allocate_listing_base(self, *, resume=False):
        """Allocate a monotonic listing score base so newer runs sort above older runs."""
        prev = self.get_state("active_listing_base")
        prev_val = float(prev) if prev else 0.0
        if resume and prev_val > 0:
            return prev_val
        base = max(time.time(), prev_val + 1_000_000.0)
        self.set_state("active_listing_base", f"{base:.3f}")
        return base

    def upsert_listing(self, row, page_num=1, base_score=None, *, con=None, store_raw=False):
        """Upsert all manga cards from one parsed listing page.

        Returns (new_count, changed_count, changed_slugs).
        """
        if base_score is None:
            base_score = self.allocate_listing_base(resume=page_num > 1)
        if con is not None:
            return self._upsert_listing_tx(con, row, page_num, base_score, store_raw=store_raw)
        with closing(self.connect()) as conn, conn:
            return self._upsert_listing_tx(conn, row, page_num, base_score, store_raw=store_raw)

    def _upsert_listing_tx(self, con, row, page_num, base_score, *, store_raw=False):
        now = time.time()
        if store_raw:
            iso_now = datetime.now(timezone.utc).isoformat()
            con.execute(
                "INSERT OR REPLACE INTO pages VALUES (?, ?, ?, ?)",
                (row["url"], row["kind"], iso_now, json.dumps(row, ensure_ascii=False)),
            )
            con.execute("INSERT OR REPLACE INTO fetched VALUES (?, ?)", (row["url"], now))

        new_count = 0
        changed_count = 0
        changed_slugs = []
        lookup_pairs = []

        for idx, item in enumerate(row.get("items", [])):
            slug = item["slug"]
            title = item["title"]
            title_norm = fold_vi(title)
            url = item.get("url") or (ORIGIN + "/truyen/" + slug)
            cover = item.get("cover_url") or ""
            updated_label = item.get("updated_label") or ""
            ch = item.get("latest_chapter")
            ch_name = ch["name"] if ch else ""
            ch_num = (ch.get("number") or "") if ch else ""
            ch_url = ch["url"] if ch else ""
            ch_token = chapter_id(ch_url) if ch_url else ""
            if ch_url:
                lookup_pairs.append((ch_token, ch_url))

            score = base_score - ((page_num - 1) * 100 + idx)

            existing = con.execute(
                "SELECT title, cover_url, latest_chapter_name, latest_chapter_num, "
                "latest_chapter_url, latest_chapter_token, updated_label, listing_score "
                "FROM manga WHERE slug = ?",
                (slug,),
            ).fetchone()

            if existing is None:
                new_count += 1
                changed_count += 1
                changed_slugs.append(slug)
                con.execute(
                    """
                    INSERT INTO manga (
                        slug, title, title_norm, url, cover_url,
                        latest_chapter_name, latest_chapter_num, latest_chapter_url, latest_chapter_token,
                        updated_label, listing_score, listing_page, updated_epoch
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        slug, title, title_norm, url, cover,
                        ch_name, ch_num, ch_url, ch_token,
                        updated_label, score, page_num, now,
                    ),
                )
                self._sync_fts(con, slug, title, title_norm)
            else:
                old_ch = None
                if existing["latest_chapter_url"]:
                    old_ch = {
                        "name": existing["latest_chapter_name"],
                        "number": existing["latest_chapter_num"] or None,
                        "url": existing["latest_chapter_url"],
                    }
                best_ch = prefer_chapter(old_ch, ch) if ch else old_ch
                # If the listing shows a brand new chapter URL even when number is missing, prefer new
                if ch_url and ch_url != existing["latest_chapter_url"]:
                    if best_ch is ch or (not existing["latest_chapter_num"] and not ch_num):
                        best_ch = ch
                        changed_count += 1
                        changed_slugs.append(slug)

                final_ch_name = best_ch["name"] if best_ch else ""
                final_ch_num = (best_ch.get("number") or "") if best_ch else ""
                final_ch_url = best_ch["url"] if best_ch else ""
                final_ch_token = chapter_id(final_ch_url) if final_ch_url else ""
                final_cover = cover or existing["cover_url"] or ""
                final_label = updated_label or existing["updated_label"] or ""
                final_score = max(score, existing["listing_score"])

                con.execute(
                    """
                    UPDATE manga SET
                        title = ?, title_norm = ?, url = ?, cover_url = ?,
                        latest_chapter_name = ?, latest_chapter_num = ?,
                        latest_chapter_url = ?, latest_chapter_token = ?,
                        updated_label = ?, listing_score = ?, listing_page = ?,
                        updated_epoch = ?
                    WHERE slug = ?
                    """,
                    (
                        title, title_norm, url, final_cover,
                        final_ch_name, final_ch_num, final_ch_url, final_ch_token,
                        final_label, final_score, page_num, now, slug,
                    ),
                )
                if title != existing["title"]:
                    self._sync_fts(con, slug, title, title_norm)

        if lookup_pairs:
            con.executemany("INSERT OR REPLACE INTO lookup VALUES (?, ?)", lookup_pairs)

        if row.get("total_pages"):
            self.set_state("total_listing_pages", row["total_pages"], con=con)

        return new_count, changed_count, changed_slugs

    def upsert_detail(self, row, *, con=None, store_raw=False, fetched_at=None):
        if con is not None:
            self._upsert_detail_tx(con, row, store_raw=store_raw, fetched_at=fetched_at)
            return
        with closing(self.connect()) as conn, conn:
            self._upsert_detail_tx(conn, row, store_raw=store_raw, fetched_at=fetched_at)

    def _upsert_detail_tx(self, con, row, *, store_raw=False, fetched_at=None):
        now = time.time() if fetched_at is None else fetched_at
        if store_raw:
            iso_now = datetime.now(timezone.utc).isoformat()
            con.execute(
                "INSERT OR REPLACE INTO pages VALUES (?, ?, ?, ?)",
                (row["url"], row["kind"], iso_now, json.dumps(row, ensure_ascii=False)),
            )
            con.execute("INSERT OR REPLACE INTO fetched VALUES (?, ?)", (row["url"], now))

        slug = row["slug"]
        title = row["title"]
        title_norm = fold_vi(title)
        url = row.get("url") or (ORIGIN + "/truyen/" + slug)
        cover = row.get("cover_url") or ""
        status = row.get("status") or ""
        description = row.get("description") or ""
        genres = row.get("genres") or []
        updated_at = row.get("updated_at") or ""
        chapters = row.get("chapters") or []

        best_detail_ch = None
        for ch in chapters:
            best_detail_ch = prefer_chapter(best_detail_ch, ch)
        if not best_detail_ch and chapters:
            best_detail_ch = chapters[0]
        detail_latest_url = best_detail_ch["url"] if best_detail_ch else ""

        existing = con.execute(
            "SELECT cover_url, latest_chapter_name, latest_chapter_num, latest_chapter_url, "
            "listing_score, updated_label FROM manga WHERE slug = ?",
            (slug,),
        ).fetchone()

        old_ch = None
        if existing and existing["latest_chapter_url"]:
            old_ch = {
                "name": existing["latest_chapter_name"],
                "number": existing["latest_chapter_num"] or None,
                "url": existing["latest_chapter_url"],
            }
        merged_ch = prefer_chapter(old_ch, best_detail_ch) if (old_ch or best_detail_ch) else None

        final_ch_name = merged_ch["name"] if merged_ch else ""
        final_ch_num = (merged_ch.get("number") or "") if merged_ch else ""
        final_ch_url = merged_ch["url"] if merged_ch else ""
        final_ch_token = chapter_id(final_ch_url) if final_ch_url else ""
        final_cover = cover or (existing["cover_url"] if existing else "") or ""
        final_score = existing["listing_score"] if existing and existing["listing_score"] else now
        final_label = existing["updated_label"] if existing else ""

        con.execute(
            """
            INSERT INTO manga (
                slug, title, title_norm, url, cover_url, status, description, genres_json,
                latest_chapter_name, latest_chapter_num, latest_chapter_url, latest_chapter_token,
                chapter_count, updated_at, updated_label, listing_score,
                detail_latest_url, detail_fetched_at, updated_epoch
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(slug) DO UPDATE SET
                title = excluded.title,
                title_norm = excluded.title_norm,
                url = excluded.url,
                cover_url = excluded.cover_url,
                status = excluded.status,
                description = excluded.description,
                genres_json = excluded.genres_json,
                latest_chapter_name = excluded.latest_chapter_name,
                latest_chapter_num = excluded.latest_chapter_num,
                latest_chapter_url = excluded.latest_chapter_url,
                latest_chapter_token = excluded.latest_chapter_token,
                chapter_count = excluded.chapter_count,
                updated_at = excluded.updated_at,
                detail_latest_url = excluded.detail_latest_url,
                detail_fetched_at = excluded.detail_fetched_at,
                updated_epoch = excluded.updated_epoch
            """,
            (
                slug, title, title_norm, url, final_cover, status, description,
                json.dumps(genres, ensure_ascii=False, separators=(",", ":")),
                final_ch_name, final_ch_num, final_ch_url, final_ch_token,
                len(chapters), updated_at, final_label, final_score,
                detail_latest_url, now, now,
            ),
        )
        self._sync_fts(con, slug, title, title_norm)

        con.execute("DELETE FROM manga_genres WHERE slug = ?", (slug,))
        if genres:
            con.executemany(
                "INSERT OR IGNORE INTO manga_genres (slug, genre, genre_norm) VALUES (?, ?, ?)",
                [(slug, g, fold_vi(g)) for g in genres],
            )

        con.execute("DELETE FROM chapters WHERE slug = ?", (slug,))
        chap_rows = []
        lookup_pairs = []
        for pos, ch in enumerate(chapters):
            tok = chapter_id(ch["url"])
            chap_rows.append((
                tok, slug, ch["url"], ch["name"], ch.get("number") or "", pos, ch.get("updated_label") or ""
            ))
            lookup_pairs.append((tok, ch["url"]))
        if final_ch_url:
            lookup_pairs.append((final_ch_token, final_ch_url))
        if chap_rows:
            con.executemany(
                "INSERT OR REPLACE INTO chapters (token, slug, url, name, number, position, updated_label) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                chap_rows,
            )
        if lookup_pairs:
            con.executemany("INSERT OR REPLACE INTO lookup VALUES (?, ?)", lookup_pairs)

    def upsert_chapter(self, row, *, con=None, store_raw=False, fetched_at=None):
        if con is not None:
            self._upsert_chapter_tx(con, row, store_raw=store_raw, fetched_at=fetched_at)
            return
        with closing(self.connect()) as conn, conn:
            self._upsert_chapter_tx(conn, row, store_raw=store_raw, fetched_at=fetched_at)

    def _upsert_chapter_tx(self, con, row, *, store_raw=False, fetched_at=None):
        now = time.time() if fetched_at is None else fetched_at
        if store_raw:
            iso_now = datetime.now(timezone.utc).isoformat()
            con.execute(
                "INSERT OR REPLACE INTO pages VALUES (?, ?, ?, ?)",
                (row["url"], row["kind"], iso_now, json.dumps(row, ensure_ascii=False)),
            )
            con.execute("INSERT OR REPLACE INTO fetched VALUES (?, ?)", (row["url"], now))

        url = row["url"]
        tok = chapter_id(url)
        pages = row.get("pages") or []
        prefix, rel_files = compress_pages(pages)
        con.execute(
            """
            INSERT OR REPLACE INTO chapter_pages
                (token, url, slug, title, chapter_num, cdn_prefix, files_json, page_count, fetched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                tok, url, row.get("slug") or "", row.get("title") or "",
                row.get("chapter") or "", prefix,
                json.dumps(rel_files, ensure_ascii=False, separators=(",", ":")),
                len(pages), now,
            ),
        )
        con.execute("INSERT OR REPLACE INTO lookup VALUES (?, ?)", (tok, url))

    def ingest_rows(self, rows, *, store_raw_pages=True):
        """Ingest a batch of parsed rows (from demo/batch/parse/collect)."""
        base = self.allocate_listing_base(resume=False)
        with closing(self.connect()) as con, con:
            self._ingest_rows_in_tx(con, rows, base_score=base, store_raw_pages=store_raw_pages)

    def _ingest_rows_in_tx(self, con, rows, *, base_score, store_raw_pages):
        listing_idx = 0
        for row in rows:
            kind = row.get("kind")
            if kind == "listing":
                listing_idx += 1
                self._upsert_listing_tx(con, row, listing_idx, base_score, store_raw=store_raw_pages)
            elif kind == "detail":
                self._upsert_detail_tx(con, row, store_raw=store_raw_pages)
            elif kind == "chapter":
                self._upsert_chapter_tx(con, row, store_raw=store_raw_pages)

    def pending_detail_slugs(self, limit=None, *, slugs=None):
        """Return slugs whose detail was never fetched or whose listing shows a newer chapter."""
        with closing(self.connect()) as con:
            if slugs is not None:
                if not slugs:
                    return []
                placeholders = ",".join("?" for _ in slugs)
                sql = (
                    f"SELECT slug FROM manga WHERE slug IN ({placeholders}) "
                    "AND (detail_fetched_at = 0 OR (latest_chapter_url != '' AND latest_chapter_url != detail_latest_url)) "
                    "ORDER BY listing_score DESC"
                )
                params = list(slugs)
            else:
                sql = (
                    "SELECT slug FROM manga "
                    "WHERE detail_fetched_at = 0 "
                    "   OR (latest_chapter_url != '' AND latest_chapter_url != detail_latest_url) "
                    "ORDER BY listing_score DESC"
                )
                params = []
            if limit is not None:
                sql += " LIMIT ?"
                params.append(limit)
            return [r[0] for r in con.execute(sql, params).fetchall()]

    def upsert_genre_directory(self, genre_entries, *, con=None):
        """Register all discovered /the-loai/<slug> genres without losing crawl progress."""
        now = time.time()
        sql = """
            INSERT INTO genres (slug, name, genre_norm, url, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(slug) DO UPDATE SET
                name = excluded.name,
                genre_norm = excluded.genre_norm,
                url = excluded.url,
                updated_at = excluded.updated_at
        """
        rows = [(g["slug"], g["name"], fold_vi(g["name"]), g["url"], now) for g in genre_entries]
        if con is not None:
            con.executemany(sql, rows)
            return len(rows)
        with closing(self.connect()) as conn, conn:
            conn.executemany(sql, rows)
        return len(rows)

    def upsert_genre_page(self, row, genre_slug, genre_name, page_num, *, con=None):
        """Assign all manga on one /the-loai/<slug>?page=N page to that genre and upsert missing manga."""
        if con is not None:
            return self._upsert_genre_page_tx(con, row, genre_slug, genre_name, page_num)
        with closing(self.connect()) as conn, conn:
            return self._upsert_genre_page_tx(conn, row, genre_slug, genre_name, page_num)

    def _upsert_genre_page_tx(self, con, row, genre_slug, genre_name, page_num):
        now = time.time()
        g_norm = fold_vi(genre_name)
        new_manga = 0
        linked = 0
        lookup_pairs = []

        for item in row.get("items", []):
            slug = item["slug"]
            title = item["title"]
            title_norm = fold_vi(title)
            url = item.get("url") or (ORIGIN + "/truyen/" + slug)
            cover = item.get("cover_url") or ""
            updated_label = item.get("updated_label") or ""
            ch = item.get("latest_chapter")
            ch_name = ch["name"] if ch else ""
            ch_num = (ch.get("number") or "") if ch else ""
            ch_url = ch["url"] if ch else ""
            ch_token = chapter_id(ch_url) if ch_url else ""
            if ch_url:
                lookup_pairs.append((ch_token, ch_url))

            existing = con.execute(
                "SELECT genres_json, cover_url FROM manga WHERE slug = ?",
                (slug,),
            ).fetchone()
            if existing is None:
                new_manga += 1
                genres_list = [genre_name]
                con.execute(
                    """
                    INSERT INTO manga (
                        slug, title, title_norm, url, cover_url, genres_json,
                        latest_chapter_name, latest_chapter_num, latest_chapter_url, latest_chapter_token,
                        updated_label, listing_score, listing_page, updated_epoch
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        slug, title, title_norm, url, cover,
                        json.dumps(genres_list, ensure_ascii=False, separators=(",", ":")),
                        ch_name, ch_num, ch_url, ch_token,
                        updated_label, 0.0, 0, now,
                    ),
                )
                self._sync_fts(con, slug, title, title_norm)
            else:
                genres_list = json.loads(existing["genres_json"] or "[]")
                if not any(fold_vi(g) == g_norm for g in genres_list):
                    genres_list.append(genre_name)
                    con.execute(
                        "UPDATE manga SET genres_json = ?, cover_url = CASE WHEN cover_url = '' THEN ? ELSE cover_url END WHERE slug = ?",
                        (json.dumps(genres_list, ensure_ascii=False, separators=(",", ":")), cover, slug),
                    )
                elif cover and not existing["cover_url"]:
                    con.execute("UPDATE manga SET cover_url = ? WHERE slug = ?", (cover, slug))

            cur = con.execute(
                "INSERT OR IGNORE INTO manga_genres (slug, genre, genre_norm) VALUES (?, ?, ?)",
                (slug, genre_name, g_norm),
            )
            if cur.rowcount:
                linked += 1

        if lookup_pairs:
            con.executemany("INSERT OR REPLACE INTO lookup VALUES (?, ?)", lookup_pairs)

        total_pages = int(row.get("total_pages") or 1)
        if not row.get("next_page") and page_num >= total_pages:
            total_pages = page_num
        is_done = 1 if (not row.get("next_page") or page_num >= total_pages) else 0
        con.execute(
            """
            UPDATE genres SET
                total_pages = MAX(total_pages, ?),
                last_crawled_page = MAX(last_crawled_page, ?),
                completed = CASE WHEN completed = 1 OR ? = 1 THEN 1 ELSE 0 END,
                updated_at = ?
            WHERE slug = ?
            """,
            (total_pages, page_num, is_done, now, genre_slug),
        )
        return new_manga, linked, total_pages

    def pending_genres(self, *, only_unseeded=False):
        """Return genres not yet completed. If only_unseeded=True, only those with last_crawled_page=0."""
        with closing(self.connect()) as con:
            if only_unseeded:
                rows = con.execute(
                    "SELECT * FROM genres WHERE last_crawled_page = 0 ORDER BY slug ASC"
                ).fetchall()
            else:
                rows = con.execute(
                    "SELECT * FROM genres WHERE completed = 0 "
                    "ORDER BY CASE WHEN total_pages = 0 THEN 999999 ELSE total_pages END ASC, slug ASC"
                ).fetchall()
        return [dict(r) for r in rows]

    def chapter_url(self, token):
        with closing(self.connect()) as con:
            row = con.execute("SELECT url FROM lookup WHERE token = ?", (token,)).fetchone()
            if row:
                return row[0]
            row = con.execute("SELECT url FROM chapters WHERE token = ?", (token,)).fetchone()
            if row:
                return row[0]
            row = con.execute("SELECT url FROM chapter_pages WHERE token = ?", (token,)).fetchone()
            return row[0] if row else None

    def query_catalog(self, *, page=1, limit=24, keyword="", genre="", status="", sort="latest"):
        """Fast indexed SQL pagination + FTS5 search + genre/status filter."""
        where = []
        params = []
        joins = []

        kw = keyword.strip()
        if kw:
            ftsq = _fts_query(kw)
            if self.has_fts and ftsq:
                joins.append("JOIN manga_fts ON manga_fts.slug = m.slug")
                where.append("manga_fts MATCH ?")
                params.append(ftsq)
            else:
                where.append("m.title_norm LIKE ?")
                params.append(f"%{fold_vi(kw)}%")

        g = genre.strip()
        if g:
            g_fold = fold_vi(g)
            # Support filtering by either genre display name ("Ảnh động") OR genre slug ("anh-dong")
            with closing(self.connect()) as _c:
                g_row = _c.execute(
                    "SELECT genre_norm FROM genres WHERE slug = ? OR genre_norm = ? LIMIT 1",
                    (g.lower(), g_fold),
                ).fetchone()
            target_norm = g_row["genre_norm"] if g_row else g_fold
            joins.append("JOIN manga_genres mg ON mg.slug = m.slug")
            where.append("mg.genre_norm = ?")
            params.append(target_norm)

        st = status.strip()
        if st:
            where.append("LOWER(m.status) = LOWER(?)")
            params.append(st)

        join_sql = " ".join(joins)
        where_sql = ("WHERE " + " AND ".join(where)) if where else ""

        if sort == "az":
            order_sql = "ORDER BY m.title_norm ASC, m.slug ASC"
        elif sort == "chapters":
            order_sql = "ORDER BY m.chapter_count DESC, m.listing_score DESC"
        else:
            order_sql = "ORDER BY m.listing_score DESC, m.slug ASC"

        offset = (page - 1) * limit
        with closing(self.connect()) as con:
            total = con.execute(
                f"SELECT COUNT(*) FROM manga m {join_sql} {where_sql}",
                params,
            ).fetchone()[0]
            rows = con.execute(
                f"""
                SELECT m.slug, m.title, m.url, m.cover_url, m.status, m.genres_json,
                       m.latest_chapter_name, m.latest_chapter_num, m.latest_chapter_url,
                       m.latest_chapter_token, m.chapter_count, m.updated_at, m.updated_label,
                       m.detail_fetched_at
                FROM manga m {join_sql} {where_sql}
                {order_sql}
                LIMIT ? OFFSET ?
                """,
                params + [limit, offset],
            ).fetchall()

        return [dict(r) for r in rows], total

    def get_genres(self):
        with closing(self.connect()) as con:
            counts = {
                r["genre_norm"]: (r["genre"], r["cnt"])
                for r in con.execute(
                    "SELECT genre, genre_norm, COUNT(*) AS cnt FROM manga_genres GROUP BY genre_norm"
                ).fetchall()
            }
            cat_rows = con.execute(
                "SELECT slug, name, genre_norm, total_pages, last_crawled_page, completed FROM genres ORDER BY name ASC"
            ).fetchall()

        merged = {}
        for r in cat_rows:
            gn = r["genre_norm"]
            cnt = counts.get(gn, (r["name"], 0))[1]
            merged[gn] = {
                "slug": r["slug"],
                "name": r["name"],
                "count": cnt,
                "total_pages": r["total_pages"],
                "last_crawled_page": r["last_crawled_page"],
                "completed": bool(r["completed"]),
            }
        for gn, (name, cnt) in counts.items():
            if gn not in merged:
                merged[gn] = {
                    "slug": gn.replace(" ", "-"),
                    "name": name,
                    "count": cnt,
                    "total_pages": 0,
                    "last_crawled_page": 0,
                    "completed": False,
                }
        return sorted(merged.values(), key=lambda x: (-x["count"], x["name"].casefold()))

    def get_manga(self, slug):
        with closing(self.connect()) as con:
            row = con.execute("SELECT * FROM manga WHERE slug = ?", (slug,)).fetchone()
        return dict(row) if row else None

    def get_detail_bundle(self, slug, *, chapter_limit=None, chapter_offset=0):
        """Return (manga_dict, chapters_list, total_chapters, needs_listing_prepend)."""
        with closing(self.connect()) as con:
            manga = con.execute("SELECT * FROM manga WHERE slug = ?", (slug,)).fetchone()
            if not manga:
                return None, [], 0, False
            total_chapters = con.execute("SELECT COUNT(*) FROM chapters WHERE slug = ?", (slug,)).fetchone()[0]
            if chapter_limit is not None:
                ch_rows = con.execute(
                    "SELECT token, url, name, number, updated_label FROM chapters "
                    "WHERE slug = ? ORDER BY position ASC LIMIT ? OFFSET ?",
                    (slug, chapter_limit, chapter_offset),
                ).fetchall()
            else:
                ch_rows = con.execute(
                    "SELECT token, url, name, number, updated_label FROM chapters "
                    "WHERE slug = ? ORDER BY position ASC",
                    (slug,),
                ).fetchall()
            # Check if listing observed a newer chapter URL not yet in chapters table
            needs_prepend = False
            latest_url = manga["latest_chapter_url"]
            if latest_url and manga["detail_fetched_at"] > 0:
                exists = con.execute(
                    "SELECT 1 FROM chapters WHERE slug = ? AND url = ?",
                    (slug, latest_url),
                ).fetchone()
                needs_prepend = exists is None
        return dict(manga), [dict(r) for r in ch_rows], total_chapters, needs_prepend

    def get_chapter_pages(self, token):
        with closing(self.connect()) as con:
            row = con.execute("SELECT * FROM chapter_pages WHERE token = ?", (token,)).fetchone()
        if not row:
            return None
        d = dict(row)
        files = json.loads(d["files_json"])
        d["files"] = files
        d["pages"] = expand_pages(d["cdn_prefix"], files)
        return d

    def get_stats(self):
        with closing(self.connect()) as con:
            total_manga = con.execute("SELECT COUNT(*) FROM manga").fetchone()[0]
            detailed = con.execute("SELECT COUNT(*) FROM manga WHERE detail_fetched_at > 0").fetchone()[0]
            total_chapters = con.execute("SELECT COUNT(*) FROM chapters").fetchone()[0]
            cached_chapters = con.execute("SELECT COUNT(*) FROM chapter_pages").fetchone()[0]
            total_genres = con.execute("SELECT COUNT(DISTINCT genre_norm) FROM manga_genres").fetchone()[0]
            genres_catalog = con.execute("SELECT COUNT(*) FROM genres").fetchone()[0]
            genres_completed = con.execute("SELECT COUNT(*) FROM genres WHERE completed = 1").fetchone()[0]
            genre_links = con.execute("SELECT COUNT(*) FROM manga_genres").fetchone()[0]
            states = {r["key"]: r["value"] for r in con.execute("SELECT key, value FROM crawl_state").fetchall()}
        db_bytes = self.db_path.stat().st_size if self.db_path.is_file() else 0
        return {
            "total_manga": total_manga,
            "detailed_manga": detailed,
            "total_chapters_indexed": total_chapters,
            "cached_chapter_pages": cached_chapters,
            "total_genres": max(total_genres, genres_catalog),
            "genres_catalog_total": genres_catalog,
            "genres_completed": genres_completed,
            "genre_links_total": genre_links,
            "db_size_mb": round(db_bytes / (1024 * 1024), 2),
            "crawl_state": states,
        }

    def export_compact_index(self, target_path):
        """Write a lightweight, minified catalog JSON (no chapter lists or image arrays)."""
        with closing(self.connect()) as con:
            rows = con.execute(
                """
                SELECT slug, title, cover_url, status, genres_json,
                       latest_chapter_name, latest_chapter_num, latest_chapter_token,
                       chapter_count, updated_at, updated_label
                FROM manga
                ORDER BY listing_score DESC, slug ASC
                """
            ).fetchall()
        items = []
        for r in rows:
            item = {
                "slug": "dcn-" + r["slug"],
                "name": r["title"],
                "cover_url": r["cover_url"],
                "is_mature": True,
            }
            genres = json.loads(r["genres_json"] or "[]")
            if genres:
                item["category"] = genres
            if r["status"]:
                item["status"] = r["status"]
            if r["latest_chapter_token"]:
                item["latest"] = {
                    "chapter_name": r["latest_chapter_num"] or r["latest_chapter_name"],
                    "chapter_api_data": "/api/manga/chapter/" + r["latest_chapter_token"],
                }
            if r["chapter_count"]:
                item["chapter_count"] = r["chapter_count"]
            if r["updated_at"]:
                item["updatedAt"] = r["updated_at"]
            elif r["updated_label"]:
                item["updatedLabel"] = r["updated_label"]
            items.append(item)

        target = Path(target_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".tmp")
        tmp.write_text(
            json.dumps({"source": "damconuong", "total": len(items), "items": items}, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        tmp.replace(target)
        return target
