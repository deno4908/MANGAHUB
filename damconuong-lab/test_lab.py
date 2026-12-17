import json
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from extract import ORIGIN, LATEST, extract_genre_directory, page_url, parse
from csrf_session import CSRF_URL, PAGE_HEADERS
from lab import ROOT, Client, FastSyncClient, SourceUnavailable, import_batch, save
from server import DirectSource, Source, create_app
from export_mh import chapter_id, decode_chapter_token, encode_chapter_token, preview
from store import CatalogStore, compress_pages, expand_pages, fold_vi

FIX = ROOT / "fixtures"
HOME = ORIGIN + "/"


class Lab(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = Path(folder.name)
        self.db = self.output / "catalog.sqlite3"
        self.rows = import_batch(FIX / "manifest.json")
        self.html = (FIX / "latest.html").read_text(encoding="utf-8")

    def test_latest_excludes_featured_and_picks_newest_number(self):
        old = self.html.replace("chuong-1", "chuong-99").replace("Chương 1", "Chương 99")
        row = parse(old, HOME, latest=True)
        self.assertEqual(len(row["items"]), 1)
        self.assertEqual(row["items"][0]["latest_chapter"]["number"], "3")
        self.assertEqual(preview(self.rows)["needs_detail_refresh"], ["dcn-demo-1"])
        with self.assertRaises(ValueError):
            parse((FIX / "index.html").read_text(), HOME, latest=True)

    def test_reader_paint_module_drops_host_guard(self):
        from cipher_pages import patched_reader_source
        body = patched_reader_source()
        if body is None:
            self.skipTest("reader module is not cached")
        self.assertIn("function _0x1578d2(){return;}", body)
        self.assertNotIn("function _0x1578d2(_0x3d75b7)", body)
        self.assertIn("export default", body)

    def test_slice_plan_matches_reader_order(self):
        from unscramble import slice_plan
        self.assertEqual(
            slice_plan(bytes([7]) * 32, 1400),
            (19, 64, [0, 15, 8, 18, 1, 7, 10, 6, 9, 2, 5, 4, 16, 13, 17, 11, 3, 14, 12]),
        )

    def test_chapter_scramble_key_is_kept(self):
        html = """<main><h1>Chương 1</h1><div id="chapter-content">
          <img class="chapter-img" data-index="0" data-scramble="x1.abcdefghijklmnopqrstuvwxyz0123456789-_ABCDE"
               src="https://static.example.org/a.webp">
          <img class="chapter-img" data-index="1" src="https://static.example.org/b.webp">
        </div></main>"""
        row = parse(html, ORIGIN + "/truyen/demo/chap-1")
        self.assertEqual(row["scrambles"], ["x1.abcdefghijklmnopqrstuvwxyz0123456789-_ABCDE", ""])
        from export_mh import format_parsed_chapter
        payload = format_parsed_chapter(row)["data"]["item"]["chapter_image"]
        self.assertTrue(payload[0]["image_file"].startswith("/api/manga/unscramble?"))
        self.assertNotIn("scramble", payload[0])
        self.assertEqual(payload[1]["image_file"], "https://static.example.org/b.webp")
        other = dict(row, reader_id="abc123", pages=["https://cdn.example/other.webp", row["pages"][1]], scrambles=row["scrambles"])
        other_url = format_parsed_chapter(other)["data"]["item"]["chapter_image"][0]["image_file"]
        self.assertIn("src=https%3A%2F%2Fcdn.example%2Fother.webp", other_url)
        self.assertIn("mod=abc123", other_url)

    def test_duplicate_detail_links_and_ads(self):
        self.assertEqual([r["number"] for r in self.rows[1]["chapters"]], ["2", "1"])
        self.assertEqual(len(self.rows[2]["pages"]), 2)

    def test_no_private_or_external_fetch(self):
        for url in (LATEST, "/livewire/a", "/login", "//elsewhere.test/truyen/x",
                    "/truyen/x?secret=1", "/api/x", "https://user@damconuong.cafe/truyen/x"):
            self.assertIsNone(page_url(url))
        client = Client(Mock())
        with self.assertRaises(ValueError):
            client.read(LATEST)
        client.session.get.assert_not_called()

    def test_fast_client_sends_session_cookies_on_html(self):
        client = FastSyncClient(min_interval=0.05)
        self.addCleanup(client.close)
        client.rules = Mock()
        client.rules.can_fetch.return_value = True
        calls = []

        class Resp:
            def __init__(self, status, content, content_type, url):
                self.status_code = status
                self.content = content
                self.headers = {"Content-Type": content_type}
                self.url = url

        def fake_get(url, headers=None, follow_redirects=False):
            calls.append((url, headers, follow_redirects))
            if url == CSRF_URL:
                client.client.cookies.set("XSRF-TOKEN", "tok", domain="damconuong.cafe")
                client.client.cookies.set("dam_co_nuong_session", "ses", domain="damconuong.cafe")
                return Resp(200, b"{}", "application/json", url)
            if url == HOME:
                return Resp(200, b"<html>home</html>", "text/html", url)
            return Resp(200, b"<html>book</html>", "text/html", url)

        client.client.get = fake_get
        self.assertEqual(client.read(ORIGIN + "/truyen/demo"), "<html>book</html>")
        self.assertTrue(client.has_session())
        page_calls = [item for item in calls if item[0] == ORIGIN + "/truyen/demo"]
        self.assertEqual(len(page_calls), 1)
        self.assertEqual(page_calls[0][1]["referer"], PAGE_HEADERS["referer"])
        calls.clear()
        client.read(ORIGIN + "/truyen/demo-2")
        self.assertFalse(any(url == CSRF_URL for url, _, _ in calls))

    def test_robots_deny(self):
        client = Client(Mock())
        client._read = Mock(return_value="User-agent: *\nDisallow: /truyen/")
        with self.assertRaises(ValueError):
            client.read("/truyen/x")
        client._read.assert_called_once_with(ORIGIN + "/robots.txt", "text/plain")

    def test_batch_rejects_path_escape(self):
        file = self.output / "manifest.json"
        file.write_text(json.dumps([{"path": "/", "file": "../outside.html"}]))
        with self.assertRaises(ValueError):
            import_batch(file)

    def test_offline_api_chain(self):
        for _ in range(2):
            save(self.rows, self.output)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("select count(*) from pages").fetchone()[0], 3)
        with patch("requests.Session.get", side_effect=AssertionError("unexpected HTTP")), \
             TestClient(create_app(Source(self.db)), base_url="http://127.0.0.1") as api:
            items = api.get("/api/manga/damconuong-filtered").json()["data"]["items"]
            detail = api.get("/api/manga/detail/" + items[0]["slug"]).json()
            refs = detail["data"]["item"]["chapters"][0]["server_data"]
            self.assertEqual(detail["meta"]["cache"], "OFFLINE")
            self.assertTrue(detail["listing_update"])
            self.assertEqual(refs[0]["chapter_name"], "3")
            chapter = api.get(refs[1]["chapter_api_data"]).json()
            self.assertEqual(len(chapter["data"]["item"]["chapter_image"]), 2)
            self.assertEqual(api.get(refs[0]["chapter_api_data"]).status_code, 404)
            self.assertEqual(api.get("/api/manga/detail/not-qq").status_code, 404)
            self.assertEqual(api.get("/api/manga/damconuong-filtered?limit=500").status_code, 422)

    def test_concurrent_requests_and_expiration(self):
        fetch = Mock(return_value=self.html)
        t = [10000]
        source = Source(self.db, fetch, lambda: t[0])
        with ThreadPoolExecutor(max_workers=6) as pool:
            rows = list(pool.map(source.get, [HOME] * 6))
        self.assertEqual(sum(state == "MISS" for row, state in rows), 1)
        fetch.assert_called_once()
        t[0] += 46
        fetch.return_value = self.html.replace("Chương 3", "Chương 4")
        self.assertEqual(source.get(HOME)[0]["items"][0]["latest_chapter"]["number"], "4")
        t[0] += 46
        fetch.side_effect = SourceUnavailable("HTTP 503")
        for _ in range(2):
            self.assertEqual(source.get(HOME)[1], "STALE")
        self.assertEqual(fetch.call_count, 3)
        t[0] += 1000
        with TestClient(create_app(source), base_url="http://localhost") as api:
            self.assertEqual(api.get("/api/manga/damconuong-filtered").status_code, 503)

    def test_permission_failure_never_returns_old_content(self):
        fetch = Mock(side_effect=[self.html, ValueError("HTTP 403")])
        t = [100]
        source = Source(self.db, fetch, lambda: t[0])
        source.get(HOME)
        t[0] += 46
        with TestClient(create_app(source), base_url="http://localhost") as api:
            self.assertEqual(api.get("/api/manga/damconuong-filtered").status_code, 502)

    def test_real_dom_pagination_detail_and_chapter(self):
        list_html = """<!doctype html><html><body><main>
        <div class="manga-vertical">
          <a href="https://damconuong.cafe/truyen/tuong-quan-toi-day">
            <img class="cover" alt="Tướng Quân Tới Đây" src="https://zs.wtcdn.xyz/aprtw/images/covers/a.webp">
          </a>
          <div class="p-3">
            <h3><a href="https://damconuong.cafe/truyen/tuong-quan-toi-day">Tướng Quân Tới Đây</a></h3>
            <h4><a href="https://damconuong.cafe/truyen/tuong-quan-toi-day/chapter-29">Chapter 29</a></h4>
            <div class="text-gray-400"><span class="whitespace-nowrap">20 phút trước</span></div>
          </div>
        </div>
        <nav aria-label="Pagination">
          <a href="https://damconuong.cafe/danh-sach?page=2">2</a>
          <a href="https://damconuong.cafe/danh-sach?page=1576">1576</a>
          <a href="https://damconuong.cafe/danh-sach?page=2"><svg></svg></a>
        </nav>
        </main></body></html>"""
        parsed_list = parse(list_html, ORIGIN + "/danh-sach")
        self.assertEqual(parsed_list["next_page"], ORIGIN + "/danh-sach?page=2")
        self.assertEqual(parsed_list["total_pages"], 1576)
        self.assertEqual(parsed_list["items"][0]["updated_label"], "20 phút trước")

        detail_html = """<!doctype html><html><head>
        <meta property="og:image" content="https://zs.wtcdn.xyz/aprtw/images/covers/a.webp">
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Book","name":"Tướng Quân Tới Đây",
           "dateModified":"2026-12-15T00:16:44+07:00","description":"Mô tả thử nghiệm đủ dài."}
        </script>
        </head><body><main>
        <section class="md-hero">
          <h1>Tướng Quân Tới Đây</h1>
          <span>Đang tiến hành</span>
          <a href="/truyen/tuong-quan-toi-day/chapter-29">Chapter 29 · 1 ngày trước</a>
          <a href="/truyen/tuong-quan-toi-day/chapter-1">Đọc từ đầu</a>
          <a href="/the-loai/manhwa">Manhwa</a>
          <a href="/the-loai/adult">Adult</a>
        </section>
        <section id="md-chapters"><ul id="md-chapter-list">
          <li><a class="md-ch" href="/truyen/tuong-quan-toi-day/chapter-29">
            <span class="md-ch-name"><span class="md-ch-title">Chapter 29</span></span>
            <span class="md-ch-meta"><span>1 ngày trước</span><span class="md-ch-views">934</span></span>
          </a></li>
          <li><a class="md-ch" href="/truyen/tuong-quan-toi-day/chapter-1">
            <span class="md-ch-name"><span class="md-ch-title">Chapter 1</span></span>
            <span class="md-ch-meta"><span>1 năm trước</span><span class="md-ch-views">5K</span></span>
          </a></li>
        </ul></section>
        </main></body></html>"""
        parsed_det = parse(detail_html, ORIGIN + "/truyen/tuong-quan-toi-day")
        self.assertEqual([c["name"] for c in parsed_det["chapters"]], ["Chapter 29", "Chapter 1"])
        self.assertEqual(parsed_det["chapters"][0]["updated_label"], "1 ngày trước")
        self.assertEqual(parsed_det["status"], "Đang tiến hành")
        self.assertEqual(parsed_det["updated_at"], "2026-12-15T00:16:44+07:00")
        self.assertEqual(parsed_det["genres"], ["Manhwa", "Adult"])

        ch_html = """<!doctype html><html><head>
        <meta property="og:title" content="Tướng Quân Tới Đây Chương 29 - Dâm Cô Nương">
        </head><body><main>
        <div class="rd-hero"><span class="rd-hero-ch">Chapter 29<small>29 chương</small></span></div>
        <div class="ads-grid"><img class="chapter-img" src="https://zs.wtcdn.xyz/ads/ad.gif"></div>
        <img class="chapter-img lazy" data-index="1" src="data:image/svg+xml,%3Csvg/%3E" data-src="https://zs.wtcdn.xyz/aprtw/images/data/u1/u2/p2.webp">
        <img class="chapter-img" data-index="0" src="https://zs.wtcdn.xyz/aprtw/images/data/u1/u2/p1.webp">
        </main></body></html>"""
        parsed_ch = parse(ch_html, ORIGIN + "/truyen/tuong-quan-toi-day/chapter-29")
        self.assertEqual(parsed_ch["title"], "Chapter 29")
        self.assertEqual(parsed_ch["chapter"], "29")
        self.assertEqual(parsed_ch["pages"], [
            "https://zs.wtcdn.xyz/aprtw/images/data/u1/u2/p1.webp",
            "https://zs.wtcdn.xyz/aprtw/images/data/u1/u2/p2.webp",
        ])

    def test_store_fts_genres_compression_and_incremental(self):
        urls = [f"https://zs.wtcdn.xyz/aprtw/images/data/152ad9ae/e99895b8/img_{i:03d}.webp" for i in range(50)]
        prefix, rels = compress_pages(urls)
        self.assertTrue(prefix.endswith("/e99895b8/"))
        self.assertEqual(expand_pages(prefix, rels), urls)
        self.assertLess(len(json.dumps(rels)), len(json.dumps(urls)) * 0.35)
        self.assertEqual(fold_vi("Tướng Quân Tới Đây"), "tuong quan toi day")

        store = CatalogStore(self.db)
        listing1 = {
            "kind": "listing", "url": ORIGIN + "/danh-sach", "feed": "catalog",
            "items": [
                {"slug": "tuong-quan", "title": "Tướng Quân Tới Đây", "url": ORIGIN + "/truyen/tuong-quan",
                 "cover_url": "https://zs.wtcdn.xyz/c1.webp",
                 "latest_chapter": {"name": "Chapter 29", "number": "29", "url": ORIGIN + "/truyen/tuong-quan/chapter-29"}},
                {"slug": "khac", "title": "Bộ Truyện Khác", "url": ORIGIN + "/truyen/khac",
                 "cover_url": "https://zs.wtcdn.xyz/c2.webp",
                 "latest_chapter": {"name": "Chapter 1", "number": "1", "url": ORIGIN + "/truyen/khac/chapter-1"}},
            ],
        }
        n_new, n_chg, slugs = store.upsert_listing(listing1, page_num=1)
        self.assertEqual((n_new, n_chg), (2, 2))
        self.assertEqual(store.pending_detail_slugs(), ["tuong-quan", "khac"])

        # Upsert detail for tuong-quan -> no longer pending
        store.upsert_detail({
            "kind": "detail", "url": ORIGIN + "/truyen/tuong-quan", "slug": "tuong-quan",
            "title": "Tướng Quân Tới Đây", "cover_url": "https://zs.wtcdn.xyz/c1.webp",
            "status": "Đang tiến hành", "genres": ["Manhwa", "Adult"],
            "chapters": [{"name": "Chapter 29", "number": "29", "url": ORIGIN + "/truyen/tuong-quan/chapter-29"}],
        })
        self.assertEqual(store.pending_detail_slugs(), ["khac"])

        # Re-ingesting identical listing yields 0 changes
        n_new2, n_chg2, _ = store.upsert_listing(listing1, page_num=1)
        self.assertEqual((n_new2, n_chg2), (0, 0))

        # New chapter appears on listing -> detected as changed and re-queued for detail refresh
        listing2 = json.loads(json.dumps(listing1))
        listing2["items"][0]["latest_chapter"] = {
            "name": "Chapter 30", "number": "30", "url": ORIGIN + "/truyen/tuong-quan/chapter-30"
        }
        _, n_chg3, chg_slugs = store.upsert_listing(listing2, page_num=1)
        self.assertEqual(n_chg3, 1)
        self.assertEqual(chg_slugs, ["tuong-quan"])
        self.assertIn("tuong-quan", store.pending_detail_slugs())

        # Accent-insensitive FTS5 search & genre filter
        found, total = store.query_catalog(keyword="tuong quan", genre="Manhwa")
        self.assertEqual(total, 1)
        self.assertEqual(found[0]["slug"], "tuong-quan")

    def test_server_live_fallback_etag_and_reader_ui(self):
        store = CatalogStore(self.db)
        store.upsert_listing({
            "kind": "listing", "url": ORIGIN + "/danh-sach", "feed": "catalog",
            "items": [{
                "slug": "demo-1", "title": "Truyện mẫu", "url": ORIGIN + "/truyen/demo-1",
                "cover_url": "https://static.example.org/demo.jpg",
                "latest_chapter": {"name": "Chương 2", "number": "2", "url": ORIGIN + "/truyen/demo-1/chuong-2"},
            }],
        }, page_num=1)

        detail_html = (FIX / "detail.html").read_text(encoding="utf-8")
        chapter_html = (FIX / "chapter.html").read_text(encoding="utf-8")
        calls = []

        def fake_reader(url):
            calls.append(url)
            if url.endswith("/chuong-2"):
                return chapter_html
            return detail_html

        source = Source(self.db, fake_reader, live_fallback=True)
        with TestClient(create_app(source, cors_origins=["*"]), base_url="http://127.0.0.1") as api:
            # Test reader UI route
            ui = api.get("/")
            self.assertEqual(ui.status_code, 200)
            self.assertIn("DCN Lab", ui.text)

            # ETag & 304 on catalog
            r1 = api.get("/api/manga/damconuong-filtered?page=1&limit=24")
            self.assertEqual(r1.status_code, 200)
            etag = r1.headers.get("etag")
            self.assertTrue(etag)
            r2 = api.get("/api/manga/damconuong-filtered?page=1&limit=24", headers={"If-None-Match": etag})
            self.assertEqual(r2.status_code, 304)

            # Lazy detail fetch: first call MISS, second call HIT with no extra fetch
            d1 = api.get("/api/manga/detail/dcn-demo-1")
            self.assertEqual(d1.status_code, 200)
            self.assertEqual(d1.json()["meta"]["cache"], "MISS")
            d2 = api.get("/api/manga/detail/dcn-demo-1")
            self.assertEqual(d2.json()["meta"]["cache"], "HIT")
            self.assertEqual(calls, [ORIGIN + "/truyen/demo-1"])

            # Genres endpoint populated after detail fetch
            genres = api.get("/api/manga/genres").json()["data"]["items"]
            self.assertEqual(genres[0]["name"], "Phiêu lưu")

            # Lazy chapter fetch: first call MISS, second call HIT from compressed SQLite
            tok = chapter_id(ORIGIN + "/truyen/demo-1/chuong-2")
            c1 = api.get(f"/api/manga/chapter/{tok}")
            self.assertEqual(c1.status_code, 200)
            self.assertEqual(c1.json()["meta"]["cache"], "MISS")
            self.assertEqual(len(c1.json()["data"]["item"]["chapter_image"]), 2)
            c2 = api.get(f"/api/manga/chapter/{tok}")
            self.assertEqual(c2.json()["meta"]["cache"], "HIT")
            self.assertEqual(len(calls), 2)

    def test_genre_directory_and_categorization(self):
        nav_html = """<!doctype html><html><body>
        <nav>
          <a href="https://damconuong.cafe/the-loai/manhwa">Manhwa</a>
          <a href="https://damconuong.cafe/the-loai/anh-dong">Ảnh động</a>
          <a href="https://damconuong.cafe/the-loai/manhwa?page=2">ignored</a>
        </nav></body></html>"""
        dirs = extract_genre_directory(nav_html)
        self.assertEqual([d["slug"] for d in dirs], ["manhwa", "anh-dong"])
        self.assertEqual(page_url("/the-loai/anh-dong?page=3"), ORIGIN + "/the-loai/anh-dong?page=3")
        self.assertIsNone(page_url("/tim-kiem?sort=-updated_at&page=2"))

        genre_page_html = """<!doctype html><html><body><main>
        <div class="manga-vertical">
          <a href="https://damconuong.cafe/truyen/truyen-dong-1">
            <img class="cover" alt="Truyện Động 1" src="https://zs.wtcdn.xyz/c.webp">
          </a>
          <div class="p-3">
            <h3><a href="https://damconuong.cafe/truyen/truyen-dong-1">Truyện Động 1</a></h3>
            <h4><a href="https://damconuong.cafe/truyen/truyen-dong-1/chap-5">Chap 5</a></h4>
          </div>
        </div>
        <nav aria-label="Pagination"><a href="https://damconuong.cafe/the-loai/anh-dong?page=2">2</a></nav>
        </main></body></html>"""
        parsed = parse(genre_page_html, ORIGIN + "/the-loai/anh-dong")
        self.assertEqual(parsed["feed"], "genre")
        self.assertEqual(parsed["genre_slug"], "anh-dong")
        self.assertEqual(parsed["next_page"], ORIGIN + "/the-loai/anh-dong?page=2")

        store = CatalogStore(self.db)
        store.upsert_genre_directory(dirs)
        n_new, n_lnk, tp = store.upsert_genre_page(parsed, "anh-dong", "Ảnh động", 1)
        self.assertEqual((n_new, n_lnk, tp), (1, 1, 2))
        # Filterable by both display name and slug
        rows_name, tot1 = store.query_catalog(genre="Ảnh động")
        rows_slug, tot2 = store.query_catalog(genre="anh-dong")
        self.assertEqual((tot1, tot2), (1, 1))
        self.assertEqual(json.loads(rows_name[0]["genres_json"]), ["Ảnh động"])
        self.assertEqual(rows_slug[0]["slug"], "truyen-dong-1")

    def test_direct_zero_sqlite_mode_and_stateless_tokens(self):
        ch_url = ORIGIN + "/truyen/demo-1/chuong-2"
        tok = encode_chapter_token(ch_url)
        self.assertTrue(tok.startswith("dcn-p-"))
        self.assertEqual(decode_chapter_token(tok), ch_url)
        # Reject invalid / SSRF / traversal tokens
        for bad in ("dcn-p-notbase64!!!", "dcn-p-", "dcn-p-Li4vZXRjL3Bhc3N3ZA", "dcn-ch-0000"):
            self.assertIsNone(decode_chapter_token(bad))

        list_html = """<!doctype html><html><body>
        <nav><a href="https://damconuong.cafe/the-loai/anh-dong">Ảnh động</a>
             <a href="https://damconuong.cafe/the-loai/manhwa">Manhwa</a></nav>
        <main>
        <div class="manga-vertical">
          <a href="https://damconuong.cafe/truyen/demo-1"><img class="cover" alt="Truyện mẫu" src="https://static.example.org/demo.jpg"></a>
          <div class="p-3"><h3><a href="https://damconuong.cafe/truyen/demo-1">Truyện mẫu</a></h3>
          <h4><a href="https://damconuong.cafe/truyen/demo-1/chuong-2">Chương 2</a></h4></div>
        </div>
        <nav aria-label="Pagination"><a href="https://damconuong.cafe/danh-sach?page=2">2</a>
        <a href="https://damconuong.cafe/danh-sach?page=1576">1576</a></nav>
        </main></body></html>"""
        genre_html = list_html.replace("/danh-sach?page=", "/the-loai/anh-dong?page=").replace("1576", "25")
        detail_html = (FIX / "detail.html").read_text(encoding="utf-8")
        chapter_html = (FIX / "chapter.html").read_text(encoding="utf-8")

        fetched_urls = []
        def fake_live(url):
            fetched_urls.append(url)
            if "/the-loai/" in url:
                return genre_html
            if url.endswith("/chuong-2"):
                return chapter_html
            if "/truyen/" in url:
                return detail_html
            return list_html

        t = [5000.0]
        src = DirectSource(fake_live, lambda: t[0])
        with TestClient(create_app(src, cors_origins=["*"]), base_url="http://127.0.0.1") as api:
            self.assertEqual(api.get("/health").json(), {"status": "ok", "mode": "direct", "sqlite": False})

            # Page 1 listing -> MISS then HIT from RAM
            r1 = api.get("/api/manga/damconuong-filtered?page=1&limit=36")
            self.assertEqual(r1.status_code, 200)
            self.assertEqual(r1.json()["meta"]["cache"], "MISS")
            self.assertEqual(r1.json()["data"]["params"]["pagination"]["totalPages"], 1576)
            r2 = api.get("/api/manga/damconuong-filtered?page=1&limit=36")
            self.assertEqual(r2.json()["meta"]["cache"], "HIT")

            # Genres populated in RAM automatically from /danh-sach (0 extra fetches!)
            g = api.get("/api/manga/genres").json()
            self.assertEqual(g["meta"]["cache"], "HIT")
            self.assertEqual([x["slug"] for x in g["data"]["items"]], ["anh-dong", "manhwa"])

            # Direct genre browse (/the-loai/anh-dong)
            rg = api.get("/api/manga/damconuong-filtered?genre=anh-dong&page=1")
            self.assertEqual(rg.status_code, 200)
            self.assertEqual(rg.json()["data"]["genre"], "Ảnh động")
            self.assertEqual(rg.json()["data"]["params"]["pagination"]["totalPages"], 25)

            # Direct detail & stateless chapter read (0 SQLite!)
            d1 = api.get("/api/manga/detail/dcn-demo-1").json()
            self.assertEqual(d1["meta"]["cache"], "MISS")
            ch_api = d1["data"]["item"]["chapters"][0]["server_data"][0]["chapter_api_data"]
            self.assertIn("/dcn-p-", ch_api)
            c1 = api.get(ch_api).json()
            self.assertEqual(c1["meta"]["cache"], "MISS")
            self.assertEqual(len(c1["data"]["item"]["chapter_image"]), 2)
            c2 = api.get(ch_api).json()
            self.assertEqual(c2["meta"]["cache"], "HIT")
            # Confirm zero SQLite files created in self.output
            self.assertFalse(self.db.exists())

    def test_direct_sitemap_full_search(self):
        idx_xml = """<sitemapindex>
          <sitemap><loc>https://damconuong.cafe/sitemap_part.xml</loc></sitemap>
          <sitemap><loc>https://damconuong.cafe/sitemap_part_2.xml</loc></sitemap>
        </sitemapindex>"""
        part1 = """<urlset>
          <url><loc>https://damconuong.cafe/truyen/toi-da-chich-voi-tat-ca-ban-cung-lop-sau-khi-tot-nghiep-2</loc>
               <lastmod>2026-12-15T07:24:39+07:00</lastmod></url>
        </urlset>"""
        part2 = """<urlset>
          <url><loc>https://damconuong.cafe/truyen/toi-da-chich-voi-tat-ca-ban-cung-lop-sau-khi-tot-nghiep-2/chap-1</loc></url>
        </urlset>"""
        xml_map = {
            ORIGIN + "/sitemap.xml": idx_xml,
            ORIGIN + "/sitemap_part.xml": part1,
            ORIGIN + "/sitemap_part_2.xml": part2,
        }
        src = DirectSource(lambda u: "", xml_reader=lambda u: xml_map[u], preload_sitemap=False)
        with TestClient(create_app(src, cors_origins=["*"]), base_url="http://127.0.0.1") as api:
            # Search with Vietnamese accents
            r = api.get("/api/manga/damconuong-filtered?keyword=T%C3%B4i%20%C4%90%C3%A3%20Ch%E1%BB%8Bch")
            self.assertEqual(r.status_code, 200)
            j = r.json()
            self.assertEqual(j["data"]["params"]["pagination"]["search_scope"], "sitemap_ram")
            self.assertEqual(j["data"]["items"][0]["slug"], "dcn-toi-da-chich-voi-tat-ca-ban-cung-lop-sau-khi-tot-nghiep-2")
            self.assertTrue(j["data"]["items"][0]["needs_hydrate"])
