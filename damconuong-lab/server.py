"""Optimized MangaHub-compatible FastAPI server: supports Zero-SQLite Direct Live mode AND SQLite modes."""
import argparse
from collections import OrderedDict
from contextlib import closing
from functools import lru_cache
from hashlib import sha1
import json
from pathlib import Path
import re
from threading import Lock, Thread
import time

from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import HTMLResponse
import httpx
import requests
from starlette.middleware.trustedhost import TrustedHostMiddleware

from export_mh import (
    decode_chapter_token,
    format_chapter_payload,
    format_detail_item,
    format_list_item,
    format_parsed_chapter,
    format_parsed_detail,
    format_parsed_listing_item,
    preview,
)
from extract import LATEST, ORIGIN, page_url, parse
from cipher_pages import patched_reader_source
from unscramble import decode_key, reassemble_bytes, valid_image_url
from lab import Client, FastSyncClient, ROOT, SourceUnavailable
from store import CatalogStore, fold_vi

TTL = {"listing": 60, "detail": 180, "chapter": 600, "genres": 1800, "sitemap": 21600}
LEGACY_TTL = {"listing": 45, "detail": 90, "chapter": 300}
_SITEMAP_PART_RE = re.compile(r"<loc>(https://damconuong\.cafe/sitemap_part[^<]*\.xml)</loc>")
_SITEMAP_URL_RE = re.compile(
    r"<url>\s*<loc>https://damconuong\.cafe/truyen/([a-zA-Z0-9_-]+)</loc>"
    r"(?:\s*<lastmod>([^<]+)</lastmod>)?",
    re.S,
)

# Cache only normalized source titles, never user queries or search results.
_fold_title = lru_cache(maxsize=8192)(fold_vi)


def _slug_to_display(slug):
    return " ".join(w.capitalize() for w in slug.replace("_", "-").split("-") if w)


def reader_session_ready(reader):
    """True when the source client holds both anonymous session cookies. Never exposes values."""
    owner = getattr(reader, "__self__", None)
    probe = getattr(owner, "has_session", None)
    if not callable(probe):
        return None
    try:
        return bool(probe())
    except Exception:
        return False


def warm_source_session(client):
    try:
        client.ensure_session()
    except (SourceUnavailable, ValueError, httpx.HTTPError, OSError):
        pass


class DirectSource:
    """Zero-SQLite, RAM-only LRU + TTL real-time live proxy with singleflight & sitemap RAM search."""

    is_direct = True

    def __init__(self, reader, clock=time.time, *, max_entries=600, xml_reader=None, preload_sitemap=False):
        self.reader = reader
        self.xml_reader = xml_reader
        self.clock = clock
        self.max_entries = max(32, max_entries)
        self._lock = Lock()
        self._url_locks = {}
        self._cache = OrderedDict()  # url -> (parsed_row, fetched_ts)
        self._rich_meta = OrderedDict()  # raw_slug -> compact book dict (title, cover_url, latest_chapter...)
        self._retry = {}
        self._genres = []            # list of {slug, name, url}
        self._genres_by_key = {}     # slug or fold_vi(name) -> {slug, name, url}
        self._genres_ts = 0.0
        self._sitemap_books = []     # list of (slug, search_text, lastmod) — ~56k books in ~6MB RAM
        self._sitemap_ts = 0.0
        self._sitemap_loading = False
        self._total_listing_pages = 0
        self._hits = 0
        self._misses = 0
        if preload_sitemap and self.xml_reader is not None:
            self.start_sitemap_warmup()

    def start_sitemap_warmup(self):
        if not self.xml_reader:
            return
        with self._lock:
            if self._sitemap_loading:
                return
            self._sitemap_loading = True
        Thread(target=self._refresh_sitemap_sync, daemon=True).start()

    def _refresh_sitemap_sync(self):
        try:
            idx_xml = self.xml_reader(ORIGIN + "/sitemap.xml")
            parts = _SITEMAP_PART_RE.findall(idx_xml)
            seen = {}
            for part_url in parts:
                part_xml = self.xml_reader(part_url)
                found_here = 0
                for slug, lastmod in _SITEMAP_URL_RE.findall(part_xml):
                    found_here += 1
                    if slug not in seen:
                        seen[slug] = (slug, slug.replace("-", " ").replace("_", " ").lower(), lastmod or "")
                # Manga slugs are grouped in the first sitemap parts; stop once a part has chapter URLs only
                if found_here == 0 and seen:
                    break
            entries = sorted(seen.values(), key=lambda x: x[2], reverse=True)
            with self._lock:
                self._sitemap_books = entries
                self._sitemap_ts = self.clock()
        except Exception:
            pass
        finally:
            with self._lock:
                self._sitemap_loading = False

    def _remember_rich(self, slug, info):
        with self._lock:
            prev = self._rich_meta.get(slug) or {}
            merged = {
                "slug": slug,
                "title": info.get("title") or prev.get("title") or _slug_to_display(slug),
                "url": info.get("url") or prev.get("url") or (ORIGIN + "/truyen/" + slug),
                "cover_url": info.get("cover_url") or prev.get("cover_url") or "",
                "latest_chapter": info.get("latest_chapter") or prev.get("latest_chapter"),
                "updated_label": info.get("updated_label") or prev.get("updated_label") or "",
                "updated_at": info.get("updated_at") or prev.get("updated_at") or "",
            }
            self._rich_meta[slug] = merged
            self._rich_meta.move_to_end(slug)
            while len(self._rich_meta) > 10000:
                self._rich_meta.popitem(last=False)

    def _lock_for(self, url):
        with self._lock:
            lk = self._url_locks.get(url)
            if lk is None:
                if len(self._url_locks) > 512:
                    self._url_locks.clear()
                lk = Lock()
                self._url_locks[url] = lk
            return lk

    def _cache_get(self, url):
        with self._lock:
            entry = self._cache.get(url)
            if entry is not None:
                self._cache.move_to_end(url)
            return entry

    def _cache_put(self, url, value, stamp):
        with self._lock:
            self._cache[url] = (value, stamp)
            self._cache.move_to_end(url)
            while len(self._cache) > self.max_entries:
                self._cache.popitem(last=False)

    def _update_genres(self, dirs, now):
        if dirs:
            by_key = {}
            for g in dirs:
                by_key[g["slug"].lower()] = g
                by_key[fold_vi(g["name"])] = g
            with self._lock:
                self._genres = dirs
                self._genres_by_key = by_key
                self._genres_ts = now

    def fetch_page(self, url, *, kind_hint="listing"):
        checked = page_url(url)
        if not checked:
            raise HTTPException(400, "Unsupported source path")

        cached = self._cache_get(checked)
        now = self.clock()
        if cached:
            row, stamp = cached
            if now - stamp < TTL.get(row["kind"], TTL[kind_hint]):
                self._hits += 1
                return row, "HIT"

        with self._lock_for(checked):
            cached = self._cache_get(checked)
            now = self.clock()
            if cached:
                row, stamp = cached
                if now - stamp < TTL.get(row["kind"], TTL[kind_hint]):
                    self._hits += 1
                    return row, "HIT"
            try:
                if self._retry.get(checked, 0) > now:
                    raise SourceUnavailable("Backoff")
                html = self.reader(checked)
                need_genres = not self._genres or now - self._genres_ts >= TTL["genres"]
                directory = [] if need_genres else None
                value = parse(html, checked, latest=False, genre_directory=directory)
                if value["kind"] == "listing":
                    self._update_genres(directory, now)
                    if value.get("total_pages") and checked.startswith(ORIGIN + "/danh-sach"):
                        self._total_listing_pages = max(self._total_listing_pages, int(value["total_pages"]))
                    for b in value.get("items", []):
                        self._remember_rich(b["slug"], b)
                elif value["kind"] == "detail":
                    chs = value.get("chapters") or []
                    self._remember_rich(value["slug"], {
                        "title": value.get("title"),
                        "url": value.get("url"),
                        "cover_url": value.get("cover_url"),
                        "latest_chapter": chs[0] if chs else None,
                        "updated_at": value.get("updated_at"),
                    })
            except (SourceUnavailable, requests.Timeout, requests.ConnectionError, httpx.TimeoutException, httpx.NetworkError):
                now = self.clock()
                self._retry = {k: t for k, t in self._retry.items() if t > now}
                self._retry[checked] = now + 20
                if cached and (now - cached[1] <= 900):
                    return cached[0], "STALE"
                raise HTTPException(503, "Source temporarily unavailable")
            except (ValueError, requests.RequestException, httpx.HTTPError) as exc:
                if str(exc).startswith("Chapter reader:"):
                    raise HTTPException(502, str(exc))
                raise HTTPException(502, "Source rejected request or markup changed")

            now = self.clock()
            self._cache_put(checked, value, now)
            self._misses += 1
            return value, "MISS"

    def get_genres(self):
        now = self.clock()
        if self._genres and (now - self._genres_ts < TTL["genres"]):
            return list(self._genres), "HIT"
        # Piggyback on /danh-sach page 1 so listing cache warms up at the exact same time
        _, state = self.fetch_page(ORIGIN + "/danh-sach", kind_hint="listing")
        return list(self._genres), state

    def resolve_genre(self, genre_query):
        q = genre_query.strip()
        if not q:
            return None
        if not self._genres:
            self.get_genres()
        with self._lock:
            entry = self._genres_by_key.get(q.lower()) or self._genres_by_key.get(fold_vi(q))
        if entry:
            return entry
        # Fallback: accept valid direct slug directly if user typed a slug like "anh-dong"
        cand_url = page_url(f"/the-loai/{q.lower()}")
        if cand_url:
            return {"slug": q.lower(), "name": q, "url": cand_url}
        raise HTTPException(404, f"Unknown genre: {q}")

    def search_cached_items(self, keyword):
        """Search across ALL ~56k sitemap manga + rich RAM cache (accent-insensitive, 0 SQLite)."""
        raw_kw = keyword.strip()
        if not raw_kw:
            return []
        url_slug_m = re.search(r"/truyen/([a-zA-Z0-9_-]+)", raw_kw)
        if url_slug_m:
            raw_kw = url_slug_m[1].replace("-", " ")

        needle = fold_vi(raw_kw)
        tokens = [t for t in re.findall(r"[0-9a-z]+", needle) if t]
        if not tokens:
            return []

        now = self.clock()
        if self.xml_reader and (not self._sitemap_books or (now - self._sitemap_ts > TTL["sitemap"])):
            if not self._sitemap_books:
                self._refresh_sitemap_sync()
            else:
                self.start_sitemap_warmup()

        with self._lock:
            rich_snap = dict(self._rich_meta)
            sitemap_snap = list(self._sitemap_books)

        matched = {}

        for slug, book in rich_snap.items():
            hay = _fold_title(book["title"]) + " " + slug.replace("-", " ").lower()
            if all(tok in hay for tok in tokens):
                score = 3 if needle in hay else 2
                matched[slug] = (score, book.get("updated_at") or "", book)

        for slug, slug_text, lastmod in sitemap_snap:
            if slug in matched:
                continue
            if all(tok in slug_text for tok in tokens):
                score = 2 if needle in slug_text else 1
                matched[slug] = (score, lastmod, {
                    "slug": slug,
                    "title": _slug_to_display(slug),
                    "url": ORIGIN + "/truyen/" + slug,
                    "cover_url": "",
                    "latest_chapter": None,
                    "updated_at": lastmod,
                    "needs_hydrate": True,
                })

        ranked = sorted(matched.values(), key=lambda x: (x[0], x[1]), reverse=True)
        return [item for _, _, item in ranked]

    def get_stats(self):
        with self._lock:
            entries = len(self._cache)
            g_count = len(self._genres)
            sm_count = len(self._sitemap_books)
            sm_loading = self._sitemap_loading
        return {
            "mode": "direct",
            "sqlite": False,
            "total_listing_pages": self._total_listing_pages or 1576,
            "estimated_total_manga": sm_count or ((self._total_listing_pages or 1576) * 36),
            "sitemap_indexed": sm_count,
            "sitemap_loading": sm_loading,
            "total_genres": g_count,
            "ram_cache_entries": entries,
            "ram_cache_max": self.max_entries,
            "cache_hits": self._hits,
            "cache_misses": self._misses,
            "session_ready": reader_session_ready(self.reader),
        }


class Source:
    """SQLite-backed source (supports offline fixtures, pure live TTL, and live-fallback)."""

    is_direct = False

    def __init__(self, db, reader=None, clock=time.time, *, live_fallback=False):
        self.db = Path(db)
        self.reader = reader
        self.clock = clock
        self.live_fallback = live_fallback
        self.store = CatalogStore(self.db)
        self.lock = Lock()
        self._url_locks = {}
        self.retry = {}

    def _lock_for(self, url):
        with self.lock:
            lock = self._url_locks.get(url)
            if lock is None:
                if len(self._url_locks) > 512:
                    self._url_locks.clear()
                lock = Lock()
                self._url_locks[url] = lock
            return lock

    def connect(self):
        return self.store.connect()

    def chapter_url(self, token):
        direct = decode_chapter_token(token)
        if direct:
            return direct
        url = self.store.chapter_url(token)
        if not url:
            raise HTTPException(404, "Chapter ID not in catalog")
        return url

    def read(self, url):
        with closing(self.connect()) as con:
            row = con.execute(
                "SELECT payload, stamp FROM pages LEFT JOIN fetched USING(url) WHERE url=?",
                (url,),
            ).fetchone()
        return (json.loads(row[0]), row[1] or 0) if row else (None, 0)

    def _persist_parsed(self, url, value, now, *, store_raw=True):
        with closing(self.connect()) as con, con:
            kind = value["kind"]
            if kind == "listing":
                base = self.store.allocate_listing_base(resume=False)
                self.store.upsert_listing(value, page_num=1, base_score=base, con=con, store_raw=store_raw)
            elif kind == "detail":
                self.store.upsert_detail(value, con=con, store_raw=store_raw, fetched_at=now)
            elif kind == "chapter":
                self.store.upsert_chapter(value, con=con, store_raw=store_raw, fetched_at=now)
            if store_raw:
                con.execute("INSERT OR REPLACE INTO fetched VALUES (?, ?)", (url, now))

    def get(self, url):
        """Legacy TTL-managed page fetch (preserves full compatibility with existing tests)."""
        row, stamp = self.read(url)
        if not self.reader:
            if row is None:
                raise HTTPException(404, "HTML missing in offline dataset")
            return row, "OFFLINE"
        if not page_url(url):
            raise HTTPException(400, "Unsupported source path")
        if row and self.clock() - stamp < LEGACY_TTL[row["kind"]]:
            return row, "HIT"
        url_lock = self._lock_for(url)
        with url_lock:
            row, stamp = self.read(url)
            if row and self.clock() - stamp < LEGACY_TTL[row["kind"]]:
                return row, "HIT"
            try:
                if self.retry.get(url, 0) > self.clock():
                    raise SourceUnavailable("Backoff")
                value = parse(self.reader(url), url, latest=url == ORIGIN + "/")
            except (SourceUnavailable, requests.Timeout, requests.ConnectionError, httpx.TimeoutException, httpx.NetworkError):
                now = self.clock()
                self.retry = {k: t for k, t in self.retry.items() if t > now}
                self.retry[url] = now + 30
                if row and now - stamp <= 900:
                    return row, "STALE"
                raise HTTPException(503, "Source temporarily unavailable")
            except (ValueError, requests.RequestException, httpx.HTTPError) as exc:
                if str(exc).startswith("Chapter reader:"):
                    raise HTTPException(502, str(exc))
                raise HTTPException(502, "Source rejected request or markup changed")
            now = self.clock()
            self._persist_parsed(url, value, now, store_raw=True)
            return value, "MISS"

    def fetch_and_store(self, url):
        """Fetch one detail or chapter URL on-demand and save into normalized SQLite."""
        if not self.reader:
            raise HTTPException(404, "Data missing in offline dataset")
        checked = page_url(url)
        if not checked:
            raise HTTPException(400, "Unsupported source path")
        url_lock = self._lock_for(checked)
        with url_lock:
            try:
                if self.retry.get(checked, 0) > self.clock():
                    raise SourceUnavailable("Backoff")
                value = parse(self.reader(checked), checked, latest=False)
            except (SourceUnavailable, requests.Timeout, requests.ConnectionError, httpx.TimeoutException, httpx.NetworkError):
                now = self.clock()
                self.retry = {k: t for k, t in self.retry.items() if t > now}
                self.retry[checked] = now + 30
                raise HTTPException(503, "Source temporarily unavailable")
            except (ValueError, requests.RequestException, httpx.HTTPError) as exc:
                if str(exc).startswith("Chapter reader:"):
                    raise HTTPException(502, str(exc))
                raise HTTPException(502, "Source rejected request or markup changed")
            now = self.clock()
            self._persist_parsed(checked, value, now, store_raw=False)
            return value

    def has_indexed_catalog(self):
        with closing(self.connect()) as con:
            return con.execute("SELECT 1 FROM manga LIMIT 1").fetchone() is not None


def respond(data, state, *, request=None, cache_control="private, no-store", enable_etag=False, direct=False):
    body = {
        "status": "success",
        **data,
        "meta": {
            "source": "damconuong",
            "adult": True,
            "preview_only": True,
            "direct": direct,
            "cache": state,
            "stale": state == "STALE",
        },
    }
    headers = {"Cache-Control": cache_control, "X-Lab-Cache": state}
    if enable_etag and state != "STALE":
        data_raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        etag = 'W/"' + sha1(data_raw).hexdigest()[:16] + '"'
        headers["ETag"] = etag
        if request is not None and request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        # Reuse the exact JSON used for the validator. Cache state belongs
        # only to this response, so the ETag stays stable across MISS/HIT.
        if data and "status" not in data and "meta" not in data:
            meta = json.dumps(body["meta"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            raw = b''.join((b'{"status":"success",', memoryview(data_raw)[1:-1], b',"meta":', meta, b'}'))
            return Response(content=raw, media_type="application/json; charset=utf-8", headers=headers)
    raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return Response(content=raw, media_type="application/json; charset=utf-8", headers=headers)


def create_app(source, *, cors_origins=None, allowed_hosts=None):
    app = FastAPI(title="DCN source lab", docs_url=None, redoc_url=None)
    hosts = list(allowed_hosts) if allowed_hosts else ["127.0.0.1", "localhost", "testserver"]
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=hosts)
    app.add_middleware(GZipMiddleware, minimum_size=500)
    if cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=cors_origins,
            allow_credentials=False,
            allow_methods=["GET", "OPTIONS"],
            allow_headers=["*"],
        )

    static_index = ROOT / "static" / "index.html"
    is_direct = getattr(source, "is_direct", False)

    @app.get("/", response_class=HTMLResponse)
    def reader_ui():
        if not static_index.is_file():
            return HTMLResponse("<h1>DCN Lab API</h1><p>Use /health or /api/manga/damconuong-filtered</p>")
        return HTMLResponse(
            static_index.read_text(encoding="utf-8"),
            headers={"Cache-Control": "no-cache"},
        )

    _fixed_images = OrderedDict()
    _fixed_lock = Lock()

    def _cdn_image(src):
        with httpx.Client(follow_redirects=False, timeout=httpx.Timeout(20.0, connect=6.0), trust_env=False) as client:
            response = client.get(src, headers={"Accept": "image/webp,image/*,*/*", "User-Agent": "MangaHubLab/0.2"})
        if response.status_code != 200 or not response.headers.get("content-type", "").lower().startswith("image/"):
            raise HTTPException(502, "Image unavailable")
        if len(response.content) > 12 * 1024 * 1024:
            raise HTTPException(502, "Image too large")
        return response.content

    @app.get("/api/manga/unscramble")
    def unscramble_image(
        src: str = Query(..., max_length=500),
        key: str = Query(..., min_length=8, max_length=80),
        mod: str = Query("", max_length=32, pattern="^[A-Za-z0-9]*$"),
    ):
        if not valid_image_url(src) or not re.fullmatch(r"[A-Za-z0-9._-]{8,80}", key):
            raise HTTPException(400, "Unsupported image")
        if not mod and decode_key(key) is None:
            raise HTTPException(400, "Unsupported image")
        cache_id = src + "\n" + key + "\n" + mod
        with _fixed_lock:
            hit = _fixed_images.get(cache_id)
            if hit is not None:
                _fixed_images.move_to_end(cache_id)
                body, media = hit
                return Response(body, media_type=media, headers={"Cache-Control": "public, max-age=86400"})
        try:
            body, media = reassemble_bytes(_cdn_image(src), key, mod)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(502, "Could not reassemble image")
        with _fixed_lock:
            _fixed_images[cache_id] = (body, media)
            _fixed_images.move_to_end(cache_id)
            while len(_fixed_images) > 48:
                _fixed_images.popitem(last=False)
        return Response(body, media_type=media, headers={"Cache-Control": "public, max-age=86400"})

    @app.get("/reader-paint.mjs")
    def reader_paint():
        body = patched_reader_source()
        if not body:
            raise HTTPException(503, "Chapter reader module is not ready")
        return Response(
            body,
            media_type="text/javascript",
            headers={"Cache-Control": "no-cache"},
        )

    @app.get("/health")
    def health():
        if is_direct:
            return {"status": "ok", "mode": "direct", "sqlite": False}
        mode = "live-fallback" if (source.reader and source.live_fallback) else ("authorized" if source.reader else "offline")
        return {"status": "ok", "mode": mode, "sqlite": True}

    @app.get("/api/manga/stats")
    def stats(request: Request):
        if is_direct:
            return respond(
                {"data": source.get_stats()}, "HIT",
                request=request, cache_control="no-cache", enable_etag=False, direct=True,
            )
        data = source.store.get_stats()
        ready = reader_session_ready(source.reader)
        if ready is not None:
            data = {**data, "session_ready": ready}
        return respond(
            {"data": data}, "OFFLINE" if not source.reader else "HIT",
            request=request, cache_control="public, max-age=15", enable_etag=True,
        )

    @app.get("/api/manga/genres")
    def genres(request: Request):
        if is_direct:
            items, state = source.get_genres()
            return respond(
                {"data": {"items": items}}, state,
                request=request, cache_control="public, max-age=1800", enable_etag=True, direct=True,
            )
        return respond(
            {"data": {"items": source.store.get_genres()}}, "OFFLINE" if not source.reader else "HIT",
            request=request, cache_control="public, max-age=300", enable_etag=True,
        )

    def listing():
        if not source.reader and source.read(LATEST)[0]:
            return source.get(LATEST)
        return source.get(ORIGIN + "/")

    @app.get("/api/manga/damconuong-filtered")
    def browse(
        request: Request,
        page: int = Query(1, ge=1, le=5000),
        limit: int = Query(36, ge=1, le=48),
        keyword: str = Query("", max_length=120),
        genre: str = Query("", max_length=80),
        status: str = Query("", max_length=40),
        sort: str = Query("latest", pattern="^(latest|az|chapters)$"),
        include_source_url: bool = Query(False),
    ):
        # Mode 1: Zero-SQLite Direct Real-Time Live Proxy (RAM LRU + TTL)
        if is_direct:
            kw = keyword.strip()
            g_entry = source.resolve_genre(genre) if genre.strip() else None

            if kw and not g_entry:
                matched = source.search_cached_items(kw)
                if sort == "az":
                    matched.sort(key=lambda b: b["title"].casefold())
                offset = (page - 1) * limit
                total = len(matched)
                items = []
                for b in matched[offset:offset + limit]:
                    card = format_parsed_listing_item(b, stateless=True, include_source_url=include_source_url)
                    if b.get("updated_at"):
                        card["updatedAt"] = b["updated_at"]
                    if b.get("needs_hydrate"):
                        card["needs_hydrate"] = True
                    items.append(card)
                scope = "sitemap_ram" if source._sitemap_books else "ram_cache"
                return respond(
                    {"data": {
                        "items": items,
                        "feed": "search",
                        "params": {"pagination": {
                            "currentPage": page,
                            "totalItemsPerPage": limit,
                            "totalItems": total,
                            "totalPages": (total + limit - 1) // limit if total else 0,
                            "search_scope": scope,
                        }},
                    }},
                    "HIT",
                    request=request,
                    cache_control="private, max-age=30",
                    enable_etag=True,
                    direct=True,
                )

            if g_entry:
                target_url = g_entry["url"] if page == 1 else f"{g_entry['url']}?page={page}"
                extra_genre = g_entry["name"]
            else:
                target_url = ORIGIN + "/danh-sach" if page == 1 else f"{ORIGIN}/danh-sach?page={page}"
                extra_genre = None

            row, state = source.fetch_page(target_url, kind_hint="listing")
            books = row.get("items", [])
            if kw:
                needle = fold_vi(kw)
                books = [b for b in books if needle in _fold_title(b["title"])]
            if sort == "az":
                books = sorted(books, key=lambda b: b["title"].casefold())
            items = [
                format_parsed_listing_item(
                    b, stateless=True, include_source_url=include_source_url, extra_genre=extra_genre
                )
                for b in books[:limit]
            ]

            per_page = len(row.get("items", [])) or limit
            total_pages = int(row.get("total_pages") or (page + 1 if row.get("next_page") else page))
            total_items = total_pages * per_page if not kw else len(items)
            return respond(
                {"data": {
                    "items": items,
                    "feed": row.get("feed", "catalog"),
                    "genre": g_entry["name"] if g_entry else None,
                    "params": {"pagination": {
                        "currentPage": page,
                        "totalItemsPerPage": len(items) or limit,
                        "totalItems": total_items,
                        "totalPages": total_pages if not kw else 1,
                        "hasNext": bool(row.get("next_page")),
                    }},
                }},
                state,
                request=request,
                cache_control="public, max-age=60, stale-while-revalidate=300",
                enable_etag=True,
                direct=True,
            )

        # Mode 2: Pure live-TTL SQLite mode (legacy authorized)
        if source.reader and not source.live_fallback:
            row, state = listing()
            items = preview([row])["catalog"]["data"]["items"]
            if keyword.strip():
                kw = keyword.strip().casefold()
                items = [x for x in items if kw in x["name"].casefold()]
            if sort == "az":
                items.sort(key=lambda x: x["name"].casefold())
            offset = (page - 1) * limit
            return respond(
                {"data": {
                    "items": items[offset:offset + limit],
                    "feed": row["feed"],
                    "params": {"pagination": {
                        "currentPage": page,
                        "totalItemsPerPage": limit,
                        "totalItems": len(items),
                        "source_limited": True,
                    }},
                }},
                state,
                request=request,
            )

        # Mode 3: Indexed SQLite catalog mode (offline or --live-fallback)
        if not source.has_indexed_catalog():
            raise HTTPException(404, "Catalog empty; run lab.py crawl or lab.py demo first")
        rows, total = source.store.query_catalog(
            page=page, limit=limit, keyword=keyword, genre=genre, status=status, sort=sort
        )
        items = [format_list_item(r, include_source_url=include_source_url) for r in rows]
        state = "HIT" if source.reader else "OFFLINE"
        cc = "public, max-age=60, stale-while-revalidate=300" if source.live_fallback else "private, no-store"
        return respond(
            {"data": {
                "items": items,
                "feed": "catalog",
                "params": {"pagination": {
                    "currentPage": page,
                    "totalItemsPerPage": limit,
                    "totalItems": total,
                    "totalPages": (total + limit - 1) // limit if total else 0,
                }},
            }},
            state,
            request=request,
            cache_control=cc,
            enable_etag=True,
        )

    @app.get("/api/manga/detail/{slug}")
    def detail(
        request: Request,
        slug: str,
        chapter_limit: int = Query(None, ge=1, le=500),
        chapter_offset: int = Query(0, ge=0),
        include_source_url: bool = Query(False),
    ):
        if not slug.startswith("dcn-"):
            raise HTTPException(404)
        raw_slug = slug[4:]
        url = page_url("/truyen/" + raw_slug)
        if not url or url != ORIGIN + "/truyen/" + raw_slug or "?" in slug:
            raise HTTPException(404)

        if is_direct:
            row, state = source.fetch_page(url, kind_hint="detail")
            payload = format_parsed_detail(
                row,
                stateless=True,
                include_source_url=include_source_url,
                chapter_limit=chapter_limit,
                chapter_offset=chapter_offset,
            )
            return respond(
                payload, state,
                request=request,
                cache_control="public, max-age=180, stale-while-revalidate=600",
                enable_etag=True,
                direct=True,
            )

        if source.reader and not source.live_fallback:
            row, state = source.get(url)
            home, stamp = source.read(ORIGIN + "/")
            if source.clock() - stamp > LEGACY_TTL["listing"]:
                home = None
            payload = preview([home, row] if home else [row])
            det = payload["details"][slug]
            if slug in payload["needs_detail_refresh"]:
                item = det["data"]["item"]
                item["chapters"][0]["server_data"][:0] = item["chaptersLatest"]
                det["listing_update"] = True
            return respond(det, state, request=request)

        manga, chapters, total_ch, needs_prepend = source.store.get_detail_bundle(
            raw_slug, chapter_limit=chapter_limit, chapter_offset=chapter_offset
        )
        state = "HIT" if source.reader else "OFFLINE"

        if manga is None or manga["detail_fetched_at"] == 0 or (source.live_fallback and needs_prepend):
            if source.live_fallback and source.reader:
                source.fetch_and_store(url)
                manga, chapters, total_ch, needs_prepend = source.store.get_detail_bundle(
                    raw_slug, chapter_limit=chapter_limit, chapter_offset=chapter_offset
                )
                state = "MISS"
            elif manga is None or manga["detail_fetched_at"] == 0:
                raise HTTPException(404, "Detail HTML missing in offline dataset")

        payload = format_detail_item(
            manga,
            chapters,
            needs_prepend=needs_prepend,
            include_source_url=include_source_url,
            total_chapters=total_ch,
        )
        cc = "public, max-age=300, stale-while-revalidate=600" if source.live_fallback else "private, no-store"
        return respond(payload, state, request=request, cache_control=cc, enable_etag=True)

    @app.get("/api/manga/chapter/{token}")
    def chapter(request: Request, token: str):
        if is_direct:
            ch_url = decode_chapter_token(token)
            if not ch_url:
                raise HTTPException(404, "Invalid chapter token")
            row, state = source.fetch_page(ch_url, kind_hint="chapter")
            payload = format_parsed_chapter(row)
            return respond(
                payload, state,
                request=request,
                cache_control="no-store",
                enable_etag=True,
                direct=True,
            )

        if source.reader and not source.live_fallback:
            row, state = source.get(source.chapter_url(token))
            return respond(preview([row])["chapters"][token], state, request=request)

        cached = source.store.get_chapter_pages(token)
        state = "HIT" if source.reader else "OFFLINE"
        if cached is None:
            if source.live_fallback and source.reader:
                url = source.chapter_url(token)
                source.fetch_and_store(url)
                cached = source.store.get_chapter_pages(token)
                state = "MISS"
            if cached is None:
                raise HTTPException(404, "Chapter HTML missing in offline dataset")

        payload = format_chapter_payload(cached)
        cc = "public, max-age=86400" if source.live_fallback else "private, no-store"
        return respond(payload, state, request=request, cache_control=cc, enable_etag=True)

    return app


def main():
    import uvicorn
    ap = argparse.ArgumentParser(description="Optimized DCN Lab API & Test Reader Server")
    ap.add_argument("--direct", action="store_true",
                    help="Zero-SQLite real-time direct mode (RAM LRU+TTL cache only; requires --authorized)")
    ap.add_argument("--dataset", choices=["demo", "batch", "parse", "live"], default=None,
                    help="SQLite dataset under output/ (ignored when --direct is set)")
    ap.add_argument("--authorized", action="store_true", help="Requires explicit source permission for live HTTP")
    ap.add_argument("--live-fallback", action="store_true",
                    help="Serve pre-crawled SQLite and fetch missing details/chapters on-demand (requires --authorized)")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8791)
    ap.add_argument("--cors-origins", default="*", help="Comma-separated CORS origins or * (default: *)")
    args = ap.parse_args()

    if (args.direct or args.live_fallback) and not args.authorized:
        ap.error("--direct and --live-fallback require --authorized")

    cors = [o.strip() for o in args.cors_origins.split(",") if o.strip()] if args.cors_origins else None
    allowed_hosts = ["127.0.0.1", "localhost"]
    if args.host not in allowed_hosts and args.host != "0.0.0.0":
        allowed_hosts.append(args.host)
    if args.host == "0.0.0.0":
        allowed_hosts = ["*"]

    if args.direct:
        with FastSyncClient(min_interval=0.15) as fast_client:
            warm_source_session(fast_client)
            source = DirectSource(
                fast_client.read,
                xml_reader=fast_client.read_sitemap_xml,
                preload_sitemap=True,
            )
            uvicorn.run(
                create_app(source, cors_origins=cors, allowed_hosts=allowed_hosts),
                host=args.host,
                port=args.port,
                access_log=False,
            )
        return

    live_db = ROOT / "output" / "live" / "catalog.sqlite3"
    if args.dataset:
        dataset = args.dataset
    elif args.authorized and not args.live_fallback:
        dataset = "authorized"
    elif live_db.is_file():
        dataset = "live"
    else:
        dataset = "demo"

    db = ROOT / "output" / dataset / "catalog.sqlite3"
    if not args.authorized and not db.is_file():
        ap.error(f"Dataset '{dataset}' not found at {db}. Run lab.py first.")

    if args.authorized and args.live_fallback:
        with FastSyncClient(min_interval=0.25) as fast_client:
            warm_source_session(fast_client)
            source = Source(db, fast_client.read, live_fallback=True)
            uvicorn.run(
                create_app(source, cors_origins=cors, allowed_hosts=allowed_hosts),
                host=args.host,
                port=args.port,
                access_log=False,
            )
    else:
        with requests.Session() as client:
            reader = Client(client).read if args.authorized else None
            source = Source(db, reader, live_fallback=False)
            uvicorn.run(
                create_app(source, cors_origins=cors, allowed_hosts=allowed_hosts),
                host=args.host,
                port=args.port,
                access_log=False,
            )


if __name__ == "__main__":
    main()
