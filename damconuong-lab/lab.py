"""Independent MangaHub source lab & high-speed resumable crawler."""
import argparse
import asyncio
from collections import deque
from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import sys
from threading import Lock
import time
from urllib.parse import urlsplit
from urllib.robotparser import RobotFileParser

import httpx
import requests

from cipher_pages import ChapterReaderError, image_urls, inject_chapter_images
from csrf_session import COOKIE_NAMES, CSRF_HEADERS, CSRF_URL, HOME, HOME_HEADERS, PAGE_HEADERS
from export_mh import preview
from extract import ORIGIN, extract_genre_directory, page_url, parse
from store import CatalogStore

try:
    import h2  # noqa: F401
    HTTP2_AVAILABLE = True
except ImportError:
    HTTP2_AVAILABLE = False

ROOT = Path(__file__).resolve().parent
BOT = "MangaHubLab"
MAX_BYTES = 4 * 1024 * 1024
SESSION_TTL = 20 * 60
BOT_HEADERS = {
    "User-Agent": BOT + "/0.2",
    "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "vi-VN,vi;q=0.9,en;q=0.5",
}


class SourceUnavailable(RuntimeError):
    """A temporary failure can use the last good metadata."""


class Client:
    """Bounded synchronous HTTP reads for sources with explicit permission."""

    def __init__(self, session, interval=3, *, min_interval=3):
        self.session = session
        self.interval = max(min_interval, interval)
        self.last = None
        self.rules = None
        self.session.headers.update({"User-Agent": BOT + "/0.2"})
        self.session.trust_env = False

    def _read(self, url, mime):
        if self.last is not None:
            wait = self.interval - (time.monotonic() - self.last)
            if wait > 0:
                time.sleep(wait)
        self.session.cookies.clear()
        with self.session.get(url, timeout=(5, 15), allow_redirects=False, stream=True) as response:
            self.last = time.monotonic()
            if response.status_code >= 500 and response.headers.get("cf-mitigated") != "challenge":
                raise SourceUnavailable(f"HTTP {response.status_code}")
            if response.status_code == 429:
                raise SourceUnavailable("HTTP 429 rate limited")
            if response.status_code != 200 or response.headers.get("cf-mitigated") == "challenge":
                raise ValueError(f"Stopped on HTTP {response.status_code} or challenge")
            if response.headers.get("Content-Type", "").split(";")[0].strip().lower() != mime:
                raise ValueError("Unexpected content type")
            buf = bytearray()
            for block in response.iter_content(65536):
                buf.extend(block)
                if len(buf) > MAX_BYTES:
                    raise ValueError("Response too large")
            return buf.decode("utf-8-sig")

    def read(self, url):
        url = page_url(url)
        if not url:
            raise ValueError("Unsupported URL")
        if self.rules is None:
            rules = RobotFileParser()
            rules.parse(self._read(ORIGIN + "/robots.txt", "text/plain").splitlines())
            self.interval = max(self.interval, rules.crawl_delay(BOT) or 0)
            self.rules = rules
        if not self.rules.can_fetch(BOT, url):
            raise ValueError("Disallowed by robots.txt")
        return self._read(url, "text/html")


class FastSyncClient:
    """Thread-safe HTTP/2 pooled synchronous client for low-latency on-demand server fallback.

    HTML reads reuse one anonymous browser session: XSRF-TOKEN + dam_co_nuong_session.
    Cookie values stay in this process and are never returned to the reader UI.
    """

    def __init__(self, *, min_interval=0.25):
        self.interval = max(0.05, min_interval)
        self._rules_lock = Lock()
        self._rate_lock = Lock()
        self._session_lock = Lock()
        self._next_slot = 0.0
        self._session_at = 0.0
        self.rules = None
        self.client = httpx.Client(
            http2=HTTP2_AVAILABLE,
            follow_redirects=False,
            timeout=httpx.Timeout(15.0, connect=6.0),
            limits=httpx.Limits(max_connections=8, max_keepalive_connections=8, keepalive_expiry=30),
            headers=BOT_HEADERS,
            trust_env=False,
        )

    def close(self):
        self.client.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()

    def _wait_slot(self):
        with self._rate_lock:
            now = time.monotonic()
            if now < self._next_slot:
                wait = self._next_slot - now
                self._next_slot += self.interval
            else:
                wait = 0.0
                self._next_slot = now + self.interval
        if wait > 0:
            time.sleep(wait)

    def has_session(self):
        return all(self.client.cookies.get(name) for name in COOKIE_NAMES)

    def ensure_session(self, force=False):
        """GET / then GET /csrf-token so later HTML reads send both cookies."""
        fresh = self.has_session() and (time.monotonic() - self._session_at) < SESSION_TTL
        if fresh and not force:
            return
        with self._session_lock:
            fresh = self.has_session() and (time.monotonic() - self._session_at) < SESSION_TTL
            if fresh and not force:
                return
            for name in COOKIE_NAMES:
                self.client.cookies.delete(name)
            self._wait_slot()
            home = self.client.get(HOME, headers=HOME_HEADERS, follow_redirects=True)
            self._check_bootstrap(home, "session home")
            if urlsplit(str(home.url)).netloc.lower() != urlsplit(ORIGIN).netloc:
                raise ValueError("Session bootstrap left the source host")
            self._wait_slot()
            csrf = self.client.get(CSRF_URL, headers=CSRF_HEADERS, follow_redirects=False)
            self._check_bootstrap(csrf, "csrf-token")
            if not self.has_session():
                raise SourceUnavailable("missing XSRF-TOKEN or dam_co_nuong_session")
            self._session_at = time.monotonic()

    def _check_bootstrap(self, response, label):
        status = response.status_code
        if response.headers.get("cf-mitigated") == "challenge" or status in (401, 403):
            raise ValueError(f"Stopped on HTTP {status} or challenge during {label}")
        if len(response.content) > MAX_BYTES:
            raise ValueError(f"Response too large during {label}")
        if status == 429 or status >= 500 or status != 200:
            raise SourceUnavailable(f"HTTP {status} during {label}")

    def _read(self, url, mime, headers=None):
        self._wait_slot()
        response = self.client.get(url, headers=headers)
        status = response.status_code
        cf = response.headers.get("cf-mitigated")
        if cf == "challenge" or status in (401, 403):
            raise ValueError(f"Stopped on HTTP {status} or challenge")
        if status == 429 or status >= 500:
            raise SourceUnavailable(f"HTTP {status}")
        if status != 200:
            raise ValueError(f"Stopped on HTTP {status}")
        if response.headers.get("Content-Type", "").split(";")[0].strip().lower() != mime:
            raise ValueError("Unexpected content type")
        raw = response.content
        if len(raw) > MAX_BYTES:
            raise ValueError("Response too large")
        return raw.decode("utf-8-sig", errors="replace")

    def read(self, url):
        checked = page_url(url)
        if not checked:
            raise ValueError("Unsupported URL")
        if self.rules is None:
            with self._rules_lock:
                if self.rules is None:
                    rules = RobotFileParser()
                    rules.parse(self._read(ORIGIN + "/robots.txt", "text/plain", BOT_HEADERS).splitlines())
                    cd = rules.crawl_delay(BOT) or rules.crawl_delay("*")
                    if cd:
                        self.interval = max(self.interval, float(cd))
                    self.rules = rules
        if not self.rules.can_fetch(BOT, checked):
            raise ValueError("Disallowed by robots.txt")
        self.ensure_session()
        headers = self._page_headers(checked)
        try:
            html = self._read(checked, "text/html", headers)
        except ValueError as exc:
            if "HTTP 419" not in str(exc):
                raise
            self.ensure_session(force=True)
            html = self._read(checked, "text/html", headers)
        return self._unlock_chapter(checked, html)

    def _page_headers(self, url):
        headers = dict(PAGE_HEADERS)
        parts = [part for part in urlsplit(url).path.split("/") if part]
        if len(parts) >= 3 and parts[0] == "truyen":
            headers["referer"] = ORIGIN + "/truyen/" + parts[1]
        return headers

    def _unlock_chapter(self, url, html):
        if "data-cipher-path" not in html:
            return html
        try:
            urls = image_urls(self.client, url, html)
        except ChapterReaderError:
            raise
        except (httpx.HTTPError, OSError) as exc:
            raise ChapterReaderError("Chapter reader: could not load pages") from exc
        if not urls:
            return html
        return inject_chapter_images(html, urls)

    def read_sitemap_xml(self, url):
        """Read public sitemap XML files advertised by robots.txt (same origin, bounded size)."""
        parts = urlsplit(url)
        if parts.scheme != "https" or parts.netloc.lower() != urlsplit(ORIGIN).netloc:
            raise ValueError("Unsupported sitemap host")
        if not parts.path.startswith("/sitemap") or not parts.path.endswith(".xml") or parts.query:
            raise ValueError("Unsupported sitemap path")
        self._wait_slot()
        response = self.client.get(url, headers=BOT_HEADERS)
        status = response.status_code
        if response.headers.get("cf-mitigated") == "challenge" or status in (401, 403):
            raise ValueError(f"Stopped on HTTP {status} or challenge")
        if status != 200:
            raise SourceUnavailable(f"HTTP {status} on sitemap")
        ct = response.headers.get("Content-Type", "").split(";")[0].strip().lower()
        if ct not in ("text/xml", "application/xml"):
            raise ValueError(f"Unexpected sitemap content type: {ct}")
        raw = response.content
        if len(raw) > 20 * 1024 * 1024:
            raise ValueError("Sitemap too large")
        return raw.decode("utf-8-sig", errors="replace")


class AsyncCrawler:
    """High-throughput robots-compliant async HTTP/2 crawler with rate-limiting and backoff."""

    def __init__(self, *, concurrency=4, delay=0.2, retries=3):
        self.concurrency = max(1, min(8, concurrency))
        self.delay = max(0.05, delay)
        self.retries = max(0, retries)
        self.rules = None
        self._sem = asyncio.Semaphore(self.concurrency)
        self._rate_lock = asyncio.Lock()
        self._next_slot = 0.0
        self.client = None
        self.stopped_reason = None

    async def __aenter__(self):
        limits = httpx.Limits(
            max_connections=self.concurrency + 2,
            max_keepalive_connections=self.concurrency + 2,
        )
        self.client = httpx.AsyncClient(
            http2=HTTP2_AVAILABLE,
            follow_redirects=False,
            timeout=httpx.Timeout(15.0, connect=6.0),
            limits=limits,
            headers={
                "User-Agent": BOT + "/0.2",
                "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "vi-VN,vi;q=0.9,en;q=0.5",
            },
            trust_env=False,
        )
        await self._load_robots()
        return self

    async def __aexit__(self, exc_type, exc, tb):
        if self.client is not None:
            await self.client.aclose()

    async def _acquire_slot(self):
        async with self._rate_lock:
            now = time.monotonic()
            if now < self._next_slot:
                wait = self._next_slot - now
                self._next_slot += self.delay
            else:
                wait = 0.0
                self._next_slot = now + self.delay
        if wait > 0:
            await asyncio.sleep(wait)

    async def _raw_get(self, url, expected_mime):
        async with self._sem:
            for attempt in range(self.retries + 1):
                if self.stopped_reason:
                    raise ValueError(self.stopped_reason)
                await self._acquire_slot()
                try:
                    response = await self.client.get(url)
                except (httpx.TimeoutException, httpx.NetworkError) as err:
                    if attempt < self.retries:
                        await asyncio.sleep(min(8.0, 0.8 * (2 ** attempt)))
                        continue
                    raise SourceUnavailable(f"Network error on {url}: {err}") from err

                status = response.status_code
                cf = response.headers.get("cf-mitigated")
                if cf == "challenge" or status in (401, 403):
                    self.stopped_reason = f"Stopped on HTTP {status} or challenge"
                    raise ValueError(self.stopped_reason)
                if status == 429 or status >= 500:
                    if attempt < self.retries:
                        retry_after = response.headers.get("Retry-After")
                        backoff = float(retry_after) if (retry_after and retry_after.isdigit()) else min(10.0, 1.0 * (2 ** attempt))
                        await asyncio.sleep(backoff)
                        continue
                    raise SourceUnavailable(f"HTTP {status} on {url}")
                if status != 200:
                    raise ValueError(f"HTTP {status} on {url}")
                ct = response.headers.get("Content-Type", "").split(";")[0].strip().lower()
                if ct != expected_mime:
                    raise ValueError(f"Unexpected content type {ct} on {url}")
                raw = response.content
                if len(raw) > MAX_BYTES:
                    raise ValueError(f"Response too large on {url}")
                return raw.decode("utf-8-sig", errors="replace")
        raise SourceUnavailable(f"Retries exhausted on {url}")

    async def _load_robots(self):
        text = await self._raw_get(ORIGIN + "/robots.txt", "text/plain")
        rules = RobotFileParser()
        rules.parse(text.splitlines())
        crawl_delay = rules.crawl_delay(BOT) or rules.crawl_delay("*")
        if crawl_delay:
            self.delay = max(self.delay, float(crawl_delay))
        self.rules = rules

    async def fetch_html(self, url):
        checked = page_url(url)
        if not checked:
            raise ValueError(f"Unsupported URL: {url}")
        if not self.rules or not self.rules.can_fetch(BOT, checked):
            raise ValueError(f"Disallowed by robots.txt: {checked}")
        return await self._raw_get(checked, "text/html")


def collect(start, read, limit, depth):
    url = page_url(start)
    if not url:
        raise ValueError("Start with /, /danh-sach or /truyen/<slug>[/<chapter>]")
    queue = deque([(url, 0)])
    seen = {url}
    records = []
    while queue and len(records) < limit:
        url, level = queue.popleft()
        row = parse(read(url), url)
        records.append(row)
        if level >= depth:
            continue
        links = [item["url"] for item in row.get("items", row.get("chapters", []))]
        if row.get("next_page"):
            links.append(row["next_page"])
        for link in links:
            if link not in seen:
                queue.append((link, level + 1))
                seen.add(link)
    return records


def import_batch(manifest):
    """Read authorized local HTML in manifest order, with no network fallback."""
    sources = json.loads(manifest.read_text(encoding="utf-8-sig"))
    if not isinstance(sources, list) or not sources:
        raise ValueError("Manifest must be a non-empty JSON array")
    root = manifest.resolve().parent
    imported = {}
    for entry in sources:
        if not isinstance(entry, dict) or not all(isinstance(entry.get(k), str) for k in ("file", "path")):
            raise ValueError("Each manifest entry needs a file and path")
        file = (root / entry["file"]).resolve()
        if not file.is_relative_to(root) or file.suffix.lower() not in (".htm", ".html"):
            raise ValueError("Expected an HTML file under the manifest directory")
        if file.stat().st_size > MAX_BYTES:
            raise ValueError("Input file too large")
        row = parse(file.read_text(encoding="utf-8-sig"), entry["path"], latest=entry.get("latest") is True)
        imported[row["url"]] = row
    return list(imported.values())


def save(rows, folder):
    folder.mkdir(parents=True, exist_ok=True)
    store = CatalogStore(folder / "catalog.sqlite3")
    store.ingest_rows(rows, store_raw_pages=True)
    target = folder / "result.json"
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(target)
    tmp.write_text(json.dumps(preview(rows), indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(folder / "mangahub.json")
    return target


async def run_live_crawl(
    store,
    *,
    start_page=1,
    pages=10,
    resume=False,
    incremental=False,
    details=False,
    max_details=None,
    chapters=0,
    concurrency=4,
    delay=0.2,
    verbose=True,
):
    """Run a high-speed, resumable, incremental crawl into normalized SQLite."""
    t0 = time.monotonic()
    total_pages_crawled = 0
    total_new_books = 0
    total_changed_books = 0
    total_details_ok = 0
    total_details_err = 0
    total_chapters_ok = 0
    changed_slugs = []
    seen_changed = set()

    if incremental:
        eff_start = 1
        base_score = store.allocate_listing_base(resume=False)
    elif resume:
        last_done = int(store.get_state("last_listing_page", "0"))
        eff_start = max(1, last_done + 1)
        base_score = store.allocate_listing_base(resume=True)
    else:
        eff_start = max(1, start_page)
        base_score = store.allocate_listing_base(resume=eff_start > 1)

    max_known_pages = int(store.get_state("total_listing_pages", "0") or 0)

    async with AsyncCrawler(concurrency=concurrency, delay=delay) as crawler:
        # Phase 1: Listings (/danh-sach?page=N — 36 manga per HTTP request)
        if pages > 0:
            batch_size = max(1, concurrency * 2) if not incremental else min(2, concurrency)
            cur = eff_start
            end_page = eff_start + pages - 1
            stopped_early = False

            while cur <= end_page and not stopped_early:
                if max_known_pages and cur > max_known_pages:
                    break
                batch_pages = list(range(cur, min(end_page, cur + batch_size - 1) + 1))
                if max_known_pages:
                    batch_pages = [p for p in batch_pages if p <= max_known_pages]
                if not batch_pages:
                    break

                async def _fetch_listing(pnum):
                    u = f"{ORIGIN}/danh-sach" if pnum == 1 else f"{ORIGIN}/danh-sach?page={pnum}"
                    html = await crawler.fetch_html(u)
                    return pnum, parse(html, u)

                results = await asyncio.gather(*[_fetch_listing(p) for p in batch_pages], return_exceptions=True)

                with closing(store.connect()) as con, con:
                    for pnum, res in zip(batch_pages, results):
                        if isinstance(res, Exception):
                            if crawler.stopped_reason:
                                raise res
                            if verbose:
                                print(f"  [warn] listing page {pnum}: {res}", flush=True)
                            continue
                        _, parsed = res
                        if parsed.get("total_pages"):
                            max_known_pages = max(max_known_pages, int(parsed["total_pages"]))
                        n_new, n_chg, slugs = store.upsert_listing(
                            parsed, page_num=pnum, base_score=base_score, con=con, store_raw=False
                        )
                        total_pages_crawled += 1
                        total_new_books += n_new
                        total_changed_books += n_chg
                        for s in slugs:
                            if s not in seen_changed:
                                seen_changed.add(s)
                                changed_slugs.append(s)
                        if not incremental:
                            prev_done = int(store.get_state("last_listing_page", "0") or 0)
                            if pnum > prev_done:
                                store.set_state("last_listing_page", pnum, con=con)
                        if incremental and n_chg == 0:
                            stopped_early = True
                            break

                cur = batch_pages[-1] + 1
                if verbose:
                    elapsed = max(0.01, time.monotonic() - t0)
                    print(
                        f"  [listings] pages={total_pages_crawled} (up to p.{batch_pages[-1]}) "
                        f"new={total_new_books} changed={total_changed_books} "
                        f"rate={total_pages_crawled / elapsed:.1f} pg/s",
                        flush=True,
                    )

            if incremental:
                store.set_state("last_incremental_run", datetime.now(timezone.utc).isoformat())

        # Phase 2: Detail pages (incremental & resumable — skips up-to-date manga automatically)
        if details:
            target_slugs = store.pending_detail_slugs(
                limit=max_details,
                slugs=changed_slugs if incremental else None,
            )
            if verbose:
                print(f"  [details] queued={len(target_slugs)} pending/updated manga", flush=True)

            d_t0 = time.monotonic()
            detail_batch_size = max(10, concurrency * 5)
            newly_detailed_chapters = []

            for i in range(0, len(target_slugs), detail_batch_size):
                chunk = target_slugs[i:i + detail_batch_size]

                async def _fetch_detail(slug):
                    u = f"{ORIGIN}/truyen/{slug}"
                    html = await crawler.fetch_html(u)
                    return slug, parse(html, u)

                results = await asyncio.gather(*[_fetch_detail(s) for s in chunk], return_exceptions=True)

                with closing(store.connect()) as con, con:
                    for slug, res in zip(chunk, results):
                        if isinstance(res, Exception):
                            if crawler.stopped_reason:
                                raise res
                            total_details_err += 1
                            continue
                        _, parsed = res
                        store.upsert_detail(parsed, con=con, store_raw=False)
                        total_details_ok += 1
                        if chapters > 0:
                            for ch in parsed.get("chapters", [])[:chapters]:
                                newly_detailed_chapters.append(ch["url"])

                if verbose:
                    elapsed = max(0.01, time.monotonic() - d_t0)
                    done = total_details_ok + total_details_err
                    print(
                        f"  [details] {done}/{len(target_slugs)} ok={total_details_ok} "
                        f"err={total_details_err} rate={done / elapsed:.1f} req/s",
                        flush=True,
                    )

            # Phase 3 (Optional): Pre-crawl newest K chapters per freshly detailed manga
            if chapters > 0 and newly_detailed_chapters:
                # Filter out chapters already cached
                to_fetch = []
                for ch_url in newly_detailed_chapters:
                    from export_mh import chapter_id as _cid
                    if not store.get_chapter_pages(_cid(ch_url)):
                        to_fetch.append(ch_url)
                if verbose:
                    print(f"  [chapters] fetching {len(to_fetch)} chapter image lists...", flush=True)
                ch_batch = max(8, concurrency * 4)
                for i in range(0, len(to_fetch), ch_batch):
                    chunk = to_fetch[i:i + ch_batch]

                    async def _fetch_ch(u):
                        html = await crawler.fetch_html(u)
                        return u, parse(html, u)

                    results = await asyncio.gather(*[_fetch_ch(u) for u in chunk], return_exceptions=True)
                    with closing(store.connect()) as con, con:
                        for u, res in zip(chunk, results):
                            if isinstance(res, Exception):
                                if crawler.stopped_reason:
                                    raise res
                                continue
                            _, parsed = res
                            store.upsert_chapter(parsed, con=con, store_raw=False)
                            total_chapters_ok += 1

    elapsed = time.monotonic() - t0
    stats = store.get_stats()
    return {
        "elapsed_sec": round(elapsed, 2),
        "pages_crawled": total_pages_crawled,
        "new_books": total_new_books,
        "changed_books": total_changed_books,
        "details_ok": total_details_ok,
        "details_err": total_details_err,
        "chapters_ok": total_chapters_ok,
        "stats": stats,
    }


async def run_genre_crawl(
    store,
    *,
    max_pages_per_genre=0,
    concurrency=2,
    delay=0.55,
    verbose=True,
):
    """Discover all public /the-loai/<slug> genres and categorize manga across all pages (2-pass resumable)."""
    t0 = time.monotonic()
    total_pages = 0
    total_new_manga = 0
    total_links = 0

    async with AsyncCrawler(concurrency=concurrency, delay=delay) as crawler:
        # Step 1: Discover all genres from /danh-sach navigation
        if verbose:
            print("  [genres] discovering full genre directory from /danh-sach...", flush=True)
        home_html = await crawler.fetch_html(ORIGIN + "/danh-sach")
        directory = extract_genre_directory(home_html, ORIGIN + "/danh-sach")
        reg_count = store.upsert_genre_directory(directory)
        if verbose:
            print(f"  [genres] registered {reg_count} genres in SQLite", flush=True)

        batch_size = max(1, concurrency * 2)

        # Step 2 (Pass 1): Seed page 1 of every unseeded genre so ALL genres have real manga & total_pages fast
        unseeded = store.pending_genres(only_unseeded=True)
        if verbose and unseeded:
            print(f"  [genres:pass1] seeding page 1 for {len(unseeded)} genres...", flush=True)
        for i in range(0, len(unseeded), batch_size):
            chunk = unseeded[i:i + batch_size]

            async def _fetch_g1(g):
                html = await crawler.fetch_html(g["url"])
                return g, parse(html, g["url"])

            results = await asyncio.gather(*[_fetch_g1(g) for g in chunk], return_exceptions=True)
            with closing(store.connect()) as con, con:
                for g, res in zip(chunk, results):
                    if isinstance(res, Exception):
                        if crawler.stopped_reason:
                            raise res
                        if "No valid books" in str(res) or "HTTP 404" in str(res):
                            con.execute(
                                "UPDATE genres SET completed = 1, last_crawled_page = 1, total_pages = 1 WHERE slug = ?",
                                (g["slug"],),
                            )
                        elif verbose:
                            print(f"  [warn] genre {g['slug']} p.1: {res}", flush=True)
                        continue
                    _, parsed = res
                    n_new, n_lnk, _ = store.upsert_genre_page(parsed, g["slug"], g["name"], 1, con=con)
                    total_pages += 1
                    total_new_manga += n_new
                    total_links += n_lnk
            if verbose:
                elapsed = max(0.01, time.monotonic() - t0)
                print(
                    f"  [genres:pass1] {min(i + batch_size, len(unseeded))}/{len(unseeded)} genres "
                    f"links={total_links} new_manga={total_new_manga} rate={total_pages / elapsed:.1f} pg/s",
                    flush=True,
                )

        # Step 3 (Pass 2): Crawl all remaining pages for every incomplete genre (smallest -> largest, resumable)
        if max_pages_per_genre == 1:
            return {
                "elapsed_sec": round(time.monotonic() - t0, 2),
                "genre_pages_crawled": total_pages,
                "new_manga_from_genres": total_new_manga,
                "genre_links_added": total_links,
                "stats": store.get_stats(),
            }

        pending = store.pending_genres(only_unseeded=False)
        if verbose:
            est_pages = sum(
                max(0, (min(g["total_pages"], max_pages_per_genre) if max_pages_per_genre > 0 else g["total_pages"]) - g["last_crawled_page"])
                for g in pending
            )
            print(f"  [genres:pass2] {len(pending)} incomplete genres (~{est_pages} remaining pages)...", flush=True)

        for idx, g in enumerate(pending, 1):
            start_p = max(2, int(g["last_crawled_page"]) + 1)
            known_total = max(int(g["total_pages"] or 1), start_p)
            cap = min(known_total, max_pages_per_genre) if max_pages_per_genre > 0 else known_total
            cur = start_p
            done_genre = False

            while cur <= cap and not done_genre:
                batch_pages = list(range(cur, min(cap, cur + batch_size - 1) + 1))

                async def _fetch_gp(pnum, g_url=g["url"]):
                    u = g_url if pnum == 1 else f"{g_url}?page={pnum}"
                    html = await crawler.fetch_html(u)
                    return pnum, parse(html, u)

                results = await asyncio.gather(*[_fetch_gp(p) for p in batch_pages], return_exceptions=True)
                with closing(store.connect()) as con, con:
                    for pnum, res in zip(batch_pages, results):
                        if isinstance(res, Exception):
                            if crawler.stopped_reason:
                                raise res
                            if "No valid books" in str(res) or "HTTP 404" in str(res):
                                con.execute("UPDATE genres SET completed = 1 WHERE slug = ?", (g["slug"],))
                                done_genre = True
                                break
                            if verbose:
                                print(f"  [warn] genre {g['slug']} p.{pnum}: {res}", flush=True)
                            continue
                        _, parsed = res
                        n_new, n_lnk, tp = store.upsert_genre_page(parsed, g["slug"], g["name"], pnum, con=con)
                        total_pages += 1
                        total_new_manga += n_new
                        total_links += n_lnk
                        if tp > known_total:
                            known_total = tp
                            cap = min(known_total, max_pages_per_genre) if max_pages_per_genre > 0 else known_total
                        if not parsed.get("next_page"):
                            done_genre = True
                            break
                cur = batch_pages[-1] + 1

            if verbose:
                elapsed = max(0.01, time.monotonic() - t0)
                print(
                    f"  [genres:pass2] [{idx}/{len(pending)}] {g['name']} (p.{min(cur - 1, cap)}/{known_total}) "
                    f"total_pg={total_pages} links={total_links} new={total_new_manga} rate={total_pages / elapsed:.1f} pg/s",
                    flush=True,
                )

    return {
        "elapsed_sec": round(time.monotonic() - t0, 2),
        "genre_pages_crawled": total_pages,
        "new_manga_from_genres": total_new_manga,
        "genre_links_added": total_links,
        "stats": store.get_stats(),
    }


def main():
    ap = argparse.ArgumentParser(description="Standalone HTML parser and high-speed opt-in collector")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("demo", help="Offline sample, no HTTP")

    local = sub.add_parser("parse", help="Parse one authorized local HTML file")
    local.add_argument("file", type=Path)
    local.add_argument("--path", required=True)
    local.add_argument("--latest", action="store_true")

    batch = sub.add_parser("batch", help="Import authorized HTML from a local manifest")
    batch.add_argument("manifest", type=Path)

    live = sub.add_parser("crawl", help="High-speed resumable crawler (requires --authorized)")
    live.add_argument("--authorized", action="store_true", required=True,
                      help="Confirm you have permission to automate collection")
    live.add_argument("--dataset", default="live", help="Output dataset folder under output/ (default: live)")
    live.add_argument("--pages", type=int, default=10, help="Number of /danh-sach pages to crawl (36 manga/page)")
    live.add_argument("--start-page", type=int, default=1, help="First /danh-sach page number")
    live.add_argument("--resume", action="store_true", help="Resume listing & pending details from checkpoint")
    live.add_argument("--incremental", action="store_true", help="Scan from page 1 and stop once up-to-date")
    live.add_argument("--details", action="store_true", help="Also crawl detail pages (skips up-to-date manga)")
    live.add_argument("--max-details", type=int, default=None, help="Max detail pages to crawl in this run")
    live.add_argument("--chapters", type=int, default=0, help="Newest K chapters to pre-crawl per detail (default 0 = lazy)")
    live.add_argument("--concurrency", type=int, default=4, help="Concurrent HTTP requests (1-8, default 4)")
    live.add_argument("--delay", type=float, default=0.2, help="Min seconds between dispatched requests (default 0.2)")
    live.add_argument("--genres", action="store_true", help="Crawl all /the-loai/<slug> genres and categorize manga")
    live.add_argument("--max-genre-pages", type=int, default=0,
                      help="Optional page cap per genre (0 = crawl ALL pages of every genre)")
    live.add_argument("--export-index", action="store_true", help="Also export minified catalog-index.min.json")
    # Legacy single-path crawl flags kept for backward compatibility
    live.add_argument("--path", default=None, help="Optional single start path (legacy BFS mode)")
    live.add_argument("--limit", type=int, default=1)
    live.add_argument("--depth", type=int, default=0, choices=range(3))

    args = ap.parse_args()
    mode = args.cmd or "demo"

    if mode == "demo":
        def fixture(url):
            path = urlsplit(url).path
            name = {"/": "index", "/truyen/demo-1": "detail", "/truyen/demo-1/chuong-2": "chapter"}[path]
            return (ROOT / "fixtures" / (name + ".html")).read_text(encoding="utf-8")
        rows = collect("/", fixture, 3, 2)
        target = save(rows, ROOT / "output" / mode)
        print(f"{mode}: {len(rows)} pages, {sum(len(r.get('items', [])) for r in rows)} cards, "
              f"{sum(len(r.get('chapters', [])) for r in rows)} chapters, "
              f"{sum(len(r.get('pages', [])) for r in rows)} image links")
        print(target)
    elif mode == "batch":
        rows = import_batch(args.manifest)
        target = save(rows, ROOT / "output" / mode)
        print(f"{mode}: {len(rows)} pages -> {target}")
    elif mode == "parse":
        rows = [parse(args.file.read_text(encoding="utf-8-sig"), args.path, latest=args.latest)]
        target = save(rows, ROOT / "output" / mode)
        print(f"{mode}: {len(rows)} pages -> {target}")
    else:
        folder = ROOT / "output" / args.dataset
        if args.path is not None:
            with requests.Session() as session:
                rows = collect(args.path, Client(session).read, args.limit, args.depth)
            target = save(rows, folder)
            print(f"crawl(path): {len(rows)} pages -> {target}")
            return
        store = CatalogStore(folder / "catalog.sqlite3")
        try:
            summary = {}
            if args.pages > 0 or args.details or args.incremental:
                summary["catalog"] = asyncio.run(run_live_crawl(
                    store,
                    start_page=args.start_page,
                    pages=args.pages,
                    resume=args.resume,
                    incremental=args.incremental,
                    details=args.details,
                    max_details=args.max_details,
                    chapters=args.chapters,
                    concurrency=args.concurrency,
                    delay=args.delay,
                ))
            if args.genres:
                summary["genres"] = asyncio.run(run_genre_crawl(
                    store,
                    max_pages_per_genre=args.max_genre_pages,
                    concurrency=args.concurrency,
                    delay=args.delay,
                ))
        except KeyboardInterrupt:
            print("\nInterrupted cleanly — progress checkpointed in SQLite:", store.get_stats())
            return
        if args.export_index:
            idx_path = store.export_compact_index(folder / "catalog-index.min.json")
            print(f"Exported compact index: {idx_path} ({idx_path.stat().st_size / 1024:.1f} KB)")
        print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, sqlite3.Error, requests.RequestException, httpx.HTTPError, SourceUnavailable) as error:
        sys.exit(f"Stopped: {error}")
