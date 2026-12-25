import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
import httpx
from fastapi import HTTPException
from fastapi_app.services import dcn_live as live, chapter_checker as checker, cache_service
from fastapi_app.routers.private_library import _preferences

BOOK = "11111111-1111-4111-8111-111111111111"


@pytest.mark.parametrize("move", ["robots", "page", "offline"])
def test_live_origin_change_keeps_canonical_paths_and_rechecks_rules(monkeypatch, move):
    base = live.parser().ORIGIN
    new = "https://damconuong.example"
    calls = []
    monkeypatch.setenv("DCN_SOURCE_ORIGINS", base + "," + new if move == "offline" else "")
    monkeypatch.setattr(live, "_active_origin", "")
    monkeypatch.setattr(live, "_rules_origin", "")
    monkeypatch.setattr(live, "_rules_until", 0)
    monkeypatch.setattr(live, "_rules", None)
    monkeypatch.setattr(live, "_next", 0)
    monkeypatch.setattr(live, "_check_origin", AsyncMock())
    monkeypatch.setattr(live, "_directory_until", float("inf"))
    path = "/danh-sach?sort=name&page=2"

    def handle(request):
        url = str(request.url)
        calls.append(url)
        if url.startswith(base):
            if move == "offline":
                raise httpx.ConnectError("offline", request=request)
            if move == "robots" or url == base + path:
                return httpx.Response(301, headers={"Location": url.replace(base, new)})
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /truyen/private")
        if request.url.path == "/sitemap.xml":
            return httpx.Response(200, headers={"content-type": "application/xml"},
                                  text=f"<urlset><loc>{new}/truyen/test</loc></urlset>")
        return httpx.Response(200, html=f'<main><a href="{new}/truyen/test"><img src="{new}/cover.jpg">Test</a>'
                              f'<a href="{new}/truyen/test/chap-1">Chap 1</a></main>')

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
            monkeypatch.setattr(live, "_client", client)
            row = (await live._fetch(path))["items"][0]
            assert row["slug"] == "test"
            assert live.token(row["latest_chapter"]["url"]) == live.token(base + "/truyen/test/chap-1")
            assert live._live_image(row["cover_url"]) == new + "/cover.jpg"
            assert live._active_origin == new
            assert calls[-2:] == [new + "/robots.txt", new + path]
            with pytest.raises(HTTPException) as blocked:
                await live._fetch("/truyen/private")
            assert blocked.value.status_code == 403
            assert calls[-1] == new + path
            assert [p async for p in live._xml_lines("/sitemap.xml")] == ["/truyen/test"]
            assert calls[-1] == new + "/sitemap.xml"
    asyncio.run(run())


@pytest.mark.parametrize("location", ["http://damconuong.example/", "https://other.example/",
    "https://damconuong.example/login", "https://damconuong.example/?x=1", "https://damconuong.example:8080/",
    "https://damconuong.example@evil.example/", "https://127.0.0.1/", "https://damconuong.example.evil.example/"])
def test_redirect_rejects_untrusted_destinations(location):
    request = httpx.Request("GET", live.parser().ORIGIN + "/")
    response = httpx.Response(302, request=request, headers={"Location": location})
    assert live._redirect_origin(response, ()) is None


def test_private_resolved_destination_is_rejected(monkeypatch):
    async def run():
        monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo",
                            AsyncMock(return_value=[(0, 0, 0, "", ("127.0.0.1", 443))]))
        with pytest.raises(ValueError):
            await live._check_origin("https://damconuong.example")
    asyncio.run(run())


def release(number, lang="vi"):
    return dict(id=f"release-{number}", relationships=[{"type":"manga", "id": BOOK}], attributes=dict(chapter=str(number), translatedLanguage=lang,
               readableAt=f"2026-12-{number:02d}T00:00:00+00:00"))


@pytest.mark.parametrize("prefix", ["", "mdx-", "mangadex-"])
def test_mangadex_poll_uses_vi_and_scopes_notifications(monkeypatch, prefix):
    db = MagicMock()
    cache = {}
    monkeypatch.setattr(cache_service, "cache", SimpleNamespace(get=cache.get, add=lambda *_: True,
                        set=lambda k, v, ttl: cache.__setitem__(k, v)))
    monkeypatch.setattr(checker, "time", SimpleNamespace(time=lambda: 1796169600))
    request = AsyncMock(side_effect=[dict(data=[release(1)]), dict(data=[release(4,"en"), release(3), release(2), release(1)]),
                                   dict(data=[release(3), release(2)])])
    monkeypatch.setattr(checker.mangadex_service, "_request_json", request)
    monkeypatch.setattr(checker.truyenqq_service, "get_manga_detail", AsyncMock(side_effect=AssertionError))
    tables = {name: MagicMock() for name in ["notifications", "user_settings", "follows"]}
    db.table.side_effect = tables.get
    tables["follows"].select.return_value.eq.return_value.execute.return_value.data = [
        {"user_id": "yes"}, {"user_id": "no"}, {"user_id": "late", "created_at": "2026-12-07T12:00:00Z"}]
    tables["user_settings"].select.return_value.in_.return_value.execute.return_value.data = [
        {"user_id": "no", "notify_new_chapter": False}]
    tables["notifications"].select.return_value.eq.return_value.in_.return_value.execute.return_value.data = []
    def run():
        asyncio.run(checker._check_single_manga(db, prefix + BOOK, "sample"))
    run()
    tables["notifications"].insert.assert_not_called()
    monkeypatch.setattr(checker, "time", SimpleNamespace(time=lambda: 1796500000))
    run()
    run()
    assert request.await_args.args[1]["translatedLanguage[]"] == "vi"
    insert = tables["notifications"].insert
    assert insert.call_count == 1
    assert [(n["user_id"],n["chapter_id"]) for n in insert.call_args.args[0]] == [("yes","release-2"), ("yes","release-3")]


@pytest.mark.parametrize("size,genre", [(30, "art"), (36, "")])
def test_source_pages_not_truncated(size, genre, monkeypatch):
    monkeypatch.setattr(live, "get_genres", AsyncMock())
    monkeypatch.setattr(live, "_directory", {"art":"Art"})
    monkeypatch.setattr(live, "_cache", {})
    async def load(path):
        i = int(path.split("=")[-1]) if "=" in path else 1
        return {"total_pages": 4, "observed": 1700000000,
                "items": [dict(slug=str(k),title=str(k)) for k in range((i-1)*size, min(i*size,3*size+1))]}
    monkeypatch.setattr(live, "load", load)
    ids = []
    for i in range(1,6):
        page = asyncio.run(live.browse(dict(page=i,limit=24,genres=[genre] if genre else [],status="",year=None,
                                          keyword="",min_rating=0,sort="latest")))
        ids.extend(row["id"] for row in page["data"]["items"])
    assert ids == ["dcn-"+str(k) for k in range(3*size+1)]


def test_private_preferences_isolated_by_user_and_action(tmp_path, monkeypatch):
    monkeypatch.setenv("PRIVATE_LIBRARY_PATH", str(tmp_path / "not-created.db"))
    choice = {"kind":"follow", "book":"test", "title":"Sample", "cover":"https://example.org/1", "active":True}
    assert _preferences("one",choice)["follow"][0]["cover"] == ""
    assert _preferences("two")["follow"] == []
    assert _preferences("one",dict(choice,kind="bookmark"))["bookmark"]
    assert not _preferences("one",dict(choice,active=False))["follow"]
    assert _preferences("one")["bookmark"]
    assert not (tmp_path / "not-created.db").exists()


def test_chapter_link_is_validated_before_fetch(monkeypatch):
    monkeypatch.setattr(live, "load", AsyncMock())
    with pytest.raises(HTTPException):
        asyncio.run(live.chapter("dcn-p-__invalid__"))
    live.load.assert_not_awaited()

def test_large_detail_uses_only_the_book_and_preserves_tags_dates_and_metadata(monkeypatch):
    parser = live.parser()
    url = parser.ORIGIN + "/truyen/test"
    html = """<html><head><meta property="og:image" content="https://zs.wtcdn.xyz/test.webp">
    <script type="application/ld+json">{"@type":"Book","dateModified":"2026-12-20","description":"Book description"}</script>
    </head><body><aside>""" + "abc" * 30_000 + """</aside><main><h1>Sample</h1>
    <dl><dt>Tác giả</dt><dd><a>Author</a></dd><dd><a href="/tag/art">Art</a></dd></dl>
    <a href="/the-loai/sample">Sample</a><nav><a href="/the-loai/excluded">Navigation</a></nav>
    <div id="md-chapter-list"><a class="md-ch" href="/truyen/test/one">
    <span class="md-ch-title">Oneshot</span><span class="md-ch-meta"><span>2 giờ trước</span></span>
    </a></div></main></body></html>"""
    if parser.native_html:
        assert len(parser._detail_fragment(html)) < 2048
    actual = parser.parse(html, url)
    assert actual["genres"] == ["Sample"] and actual["card_tags"] == ["Art"]
    restricted = html.replace("<main>", '<main id="challenge-form">')
    assert parser._detail_fragment(restricted) == restricted
    monkeypatch.setattr(parser, "_detail_fragment", lambda original: original)
    assert parser.parse(html, url) == actual


def test_overlapping_chapter_requests_share_only_the_inflight_result(monkeypatch):
    from fastapi_app.routers.private_library import _live_chapter

    async def check():
        read = AsyncMock(return_value={"pages": ["sample"]})
        monkeypatch.setattr(live, "chapter", read)
        first, second = await asyncio.gather(_live_chapter("test"), _live_chapter("test"))
        assert first == second and first is not second
        read.assert_awaited_once_with("test")
        await _live_chapter("test")
        assert read.await_count == 2
    asyncio.run(check())


def test_tag_warmup_is_bounded_and_defers_to_inflight_books(monkeypatch):
    from fastapi_app.routers.private_library import _TagQueue
    import time

    async def check():
        queue = _TagQueue()
        monkeypatch.setattr(live, "_tasks", {"foreground": True})
        monkeypatch.setattr(live, "_summaries", {"known": (time.monotonic() + 300, {})})
        started = asyncio.Event()
        async def fill(book, compact):
            assert compact and book == "first"
            started.set()
            await asyncio.Event().wait()
        load = AsyncMock(side_effect=fill)
        monkeypatch.setattr(live, "detail", load)
        queue.offer(["known", "first", "first", "bad/path", "second"])
        assert list(queue.pending) == ["first", "second"]
        queue.offer(str(i) for i in range(90))
        queue.offer(["overflow"])
        assert len(queue.pending) == 32
        queue.offer(["first", "current", "known", "second", "current"], first=True)
        assert list(queue.pending)[:3] == ["first", "current", "second"]
        assert len(queue.pending) == 32
        worker = asyncio.create_task(queue.run())
        try:
            await asyncio.sleep(0)
            load.assert_not_awaited()
            live._tasks.clear()
            await asyncio.wait_for(started.wait(), 2)
            queue.offer(["first"])
            assert "first" not in queue.pending
            load.assert_awaited_once_with("first", compact=True)
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
    asyncio.run(check())


def test_live_credits_dates_and_oneshot(monkeypatch):
    parser = live.parser()
    url = parser.ORIGIN + "/truyen/test"
    html = """<main><h1>Sample</h1>
      <dl><dt>Tác giả</dt><dd><a>Real author</a></dd></dl>
      <a class="md-uploader"><strong>Team</strong><span class="md-role-translator">Translator</span></a>
      <a href="/the-loai/sample">Sample</a>
      <div id="md-chapter-list"><a class="md-ch" href="/truyen/test/one">
      <span class="md-ch-title">Oneshot</span><span class="md-ch-meta"><span>2 giờ trước</span></span>
      </a></div></main>"""
    row = parser.parse(html, url)
    assert row["authors"] == ["Real author"]
    assert row["uploader"] == "Team" and row["translator"]
    row["observed"] = 1700000000
    monkeypatch.setattr(live, "load", AsyncMock(return_value=row))
    monkeypatch.setattr(live, "_summaries", live.OrderedDict())
    detail = asyncio.run(live.detail("test"))
    assert detail["author"] == ["Real author"] and detail["latest"] == "Oneshot"
    assert detail["category"][0]["name"] == "Sample"
    assert detail["chapters"][0]["uploadDate"] == live.timestamp("2 giờ trước", row["observed"])
    assert detail["chapters"][0]["uploadDate"]
    batch = asyncio.run(live.metadata(["test"]))
    assert batch[0]["category"] == detail["category"] and "chapters" not in batch[0]
    assert live.load.await_count == 1


def test_index_includes_unvisited_titles_without_reading_all_chapters(monkeypatch):
    async def xml(path):
        for value in {"/sitemap.xml": ["/sitemap_part.xml","/sitemap_part_2.xml","/sitemap_part_3.xml","/api/private"],
                      "/sitemap_part.xml":["/truyen/other"],
                      "/sitemap_part_2.xml":["/truyen/em-bo-hut-thuoc-chua-v2","/truyen/other/chapter-1"]}[path]:
            yield value
    monkeypatch.setattr(live, "_xml_lines", xml)
    monkeypatch.setattr(live, "_cache", {})
    monkeypatch.setattr(live, "_index", ())
    monkeypatch.setattr(live, "_index_until", 0)
    asyncio.run(live._refresh_index())
    assert len(live._index) == 2
    assert asyncio.run(live.search_keys("Em bỏ hút thuốc chưa")) == ["em-bo-hut-thuoc-chua-v2"]


def test_private_alerts_baseline_dedup_read_delete(tmp_path, monkeypatch):
    monkeypatch.setenv("PRIVATE_LIBRARY_PATH", str(tmp_path / "no.db"))
    _preferences("a", {"book":"test", "kind":"follow", "title":"Sample", "active":True})
    def update(prev, num, when):
        chapters = [dict(token="dcn-p-"+str(i), name="Chap "+str(i)) for i in range(num,0,-1)]
        return _preferences("a", results={"test":(prev,chapters,when)})["alerts"]
    assert not update(None,1,1)
    first = update("dcn-p-1",3,2)
    assert len(first) == 2 and first[0]["chapterId"] == "dcn--test.dcn-p-3"
    assert update("dcn-p-1",3,2) == first
    assert update("dcn-p-3",3,3) == first
    assert _preferences("a",alert={"id":first[0]["id"],"op":"read"})["alerts"][0]["read"]
    assert not _preferences("a",alert={"id":"*","op":"delete"})["alerts"]
    assert not update("dcn-p-3",3,4)
    assert "alerts" not in _preferences("b")
    assert not (tmp_path / "no.db").exists()

def test_listing_returns_card_tags_without_detail_request(monkeypatch):
    parser = live.parser()
    monkeypatch.setattr(live, "_cache", {})
    monkeypatch.setattr(live, "_summaries", {})
    listing = parser.parse("""
        <main><a href="/the-loai/unrelated">Menu</a>
        <div class="manga-vertical"><a href="/truyen/first">First</a>
        <a href="/the-loai/action">Action</a><a href="/the-loai/action">Action</a>
        <a href="/tag/studio">Studio</a></div>
        <div class="manga-vertical"><a href="/truyen/second">Second</a></div></main>
    """, parser.ORIGIN + "/danh-sach")
    a, b = (live.card(row, 0) for row in listing["items"])
    assert [x["name"] for x in a["category"]] == ["Action"]
    assert a["cardTags"] == ["Studio"]
    assert not b["category"] and not b["cardTags"]
    assert not a["tagsResolved"]  # A listing may omit other detail tags.


def test_metadata_reuses_free_slots_while_keeping_order(monkeypatch):
    async def run():
        release = asyncio.Event()
        active = 0

        async def lookup(book):
            nonlocal active
            active += 1
            assert active <= 4
            if book == 0:
                await release.wait()
            if book == 5:
                release.set()
            active -= 1
            return {"id": book}

        monkeypatch.setattr(live, "_summary", lookup)
        rows = await asyncio.wait_for(live.metadata(list(range(6))), timeout=1)
        assert [row["id"] for row in rows] == list(range(6))
    asyncio.run(run())


def test_keyword_preview_avoids_reloading_home_with_ready_index(monkeypatch):
    monkeypatch.setattr(live, "_index", ("title",))
    monkeypatch.setattr(live, "_index_until", float("inf"))
    monkeypatch.setattr(live, "_cache", {})
    monkeypatch.setattr(live, "load", AsyncMock(side_effect=AssertionError("Unexpected Home lookup")))
    monkeypatch.setattr(live, "_summary", AsyncMock(return_value={"id": "title"}))
    assert asyncio.run(live.preview("title")) == [{"id": "title"}]


def test_three_home_feeds_dedup_by_book_not_title():
    parser = live.parser()
    def section(title, books):
        return "<section><h2>"+title+"</h2>"+"".join(
            f'<div class="manga-vertical"><a href="/truyen/{b}">Same title</a></div>'
            for b in books)+"</section>"
    data = parser.parse("<main>"+section("Truyện Nhà Làm", ["a", "a-v2"])+
        section("Truyện Hot Ngày", ["hot","a"])+section("Mới cập nhật", ["a","b"])+"</main>",
        parser.ORIGIN + "/", latest=True)
    assert [b["slug"] for b in data["items"]] == ["a", "b"]
    assert data["items"][0]["groups"] == ["hot", "house", "latest"]
    assert [b["slug"] for b in data["extras"]] == ["a-v2", "hot"]
    assert parser.page_url("/truyen/%2e%2e") is None
    assert parser.page_url("/truyen/a%2Fb") is None
    assert parser.page_url("/truyen/%C3%AA") == parser.ORIGIN + "/truyen/ê"
    assert live._matches("i-m-not-yours", [], ["im-not-yours"]) == ["im-not-yours"]


@pytest.mark.parametrize("sort", ["popular", "rating"])
def test_ranked_window_does_not_wait_for_directory_or_tags(monkeypatch, sort):
    options = dict(page=1, limit=24, sort=sort, keyword="", genres=[], min_rating=0, year=None, status="")
    rows = [dict(id=str(n), views=int(sort == "popular"), rating_count=int(sort == "rating"),
                 rating_average=0) for n in range(24)]
    store = MagicMock()
    store.page.return_value = dict(items=rows, page=1, total=140, pages=6, limit=24, snapshot="current")
    load = AsyncMock(side_effect=AssertionError("no HTTP on ranked pages"))
    monkeypatch.setattr(live, "load", load)
    monkeypatch.setattr(live, "_count", (0, 0))
    combined = live.Combined(options, defer=True)
    result = asyncio.run(combined.mixed_page(store, options))
    assert combined.pending == 140 and result["items"] == rows
    monkeypatch.setattr(live, "_count", (float("inf"), 99))
    hot = live.Combined(options, defer=True)
    result = asyncio.run(hot.mixed_page(store, options))
    assert hot.pending is None and result["total"] == 239 and result["pages"] == 10
    load.assert_not_awaited()


def test_admin_first_page_uses_recent_rows_and_defers_count(monkeypatch):
    rows = [dict(slug=str(i), title=str(i)) for i in range(36)]
    load = AsyncMock(return_value=dict(items=rows, observed=1))
    monkeypatch.setattr(live, "load", load)
    monkeypatch.setattr(live, "_cache", {})
    monkeypatch.setattr(live, "_count", (0, 0))
    opts = dict(page=1,limit=24,sort="latest",keyword="",genres=[],min_rating=0,year=None,status="")
    data = asyncio.run(live.browse(opts, defer=True))["data"]
    assert data["public_count"] == 0
    assert [r["slug"] for r in data["items"]] == ["dcn-"+str(i) for i in range(24)]
    load.assert_awaited_once_with("/")


@pytest.mark.parametrize("genre,size", [("", 36), ("16", 30)])
def test_alphabetical_uses_source_order_before_slicing_including_deep_pages(monkeypatch, genre, size):
    monkeypatch.setattr(live, "_count", (0, 0))
    monkeypatch.setattr(live, "_cache", {})
    monkeypatch.setattr(live, "_directory", {"16": "Art"})
    monkeypatch.setattr(live, "get_genres", AsyncMock())
    path = ("/the-loai/16" if genre else "/danh-sach") + "?sort=name"
    rows = [dict(slug=str(n), title=f"Book {n}") for n in range(2 * size + 11)]
    paths = [path, path + "&page=2", path + "&page=3"]

    async def load(link):
        index = paths.index(link)
        return dict(items=rows[index*size:(index+1)*size], total_pages=3, observed=1)

    monkeypatch.setattr(live, "load", load)
    for number in (3, 1, 2, 4):
        opts = dict(page=number, limit=24, sort="alphabetical", genres=[genre] if genre else [],
                    status="", keyword="", year=None, min_rating=0)
        data = asyncio.run(live.browse(opts, defer=True))["data"]
        expected = rows[(number-1)*24:number*24]
        assert [r["name"] for r in data["items"]] == [r["title"] for r in expected]


def test_directory_pagination_keeps_sort_and_rejects_unrelated_queries():
    parser = live.parser()
    path = "/danh-sach?sort=name"
    html = ('<main><a href="/truyen/sample">A</a></main><nav aria-label="pagination">'
            '<a href="/danh-sach?page=2&amp;sort=name">2</a>'
            '<a href="/danh-sach?sort=name&amp;page=1576">1576</a>'
            '<a href="/danh-sach?page=9999">Other</a></nav>')
    result = parser.parse(html, parser.ORIGIN + path)
    assert result["next_page"] == parser.ORIGIN + path + "&page=2"
    assert result["total_pages"] == 1576
    for invalid in (path + "&sort=name", path + "&page=0", path + "&extra=1",
                    "/?sort=name", "/truyen/test?sort=name", "/tim-kiem?sort=name", "/danh-sach?sort=other"):
        assert parser.page_url(invalid) is None


def test_directory_reads_validated_total_without_waiting_for_tail(monkeypatch):
    parser = live.parser()
    url = parser.ORIGIN + "/danh-sach?sort=name"
    rows = "".join(f'<a href="/truyen/book-{n}">Book {n}</a>' for n in range(36))
    html = ('<main><p>Tìm thấy 56.724 truyện</p>' + rows +
            '<a href="/danh-sach?sort=name&amp;page=1576">1576</a></main>')
    first = parser.parse(html, url)
    assert first["total_items"] == 56724
    assert "total_items" not in parser.parse(html.replace("56.724", "1.234"), url)
    monkeypatch.setattr(live, "_count", (0, 0))
    load = AsyncMock(return_value=first)
    monkeypatch.setattr(live, "load", load)
    assert asyncio.run(live.catalog_count()) == 56724
    assert live.known_count() == 56724
    load.assert_awaited_once_with("/danh-sach")


def test_native_home_preserves_groups_chapters_and_directory(monkeypatch):
    parser = live.parser()
    html = """<nav><a href="/the-loai/action">Action</a></nav>
      <main><section><h2>Truyện Hot Ngày</h2><div class="manga-vertical">
      <a href="/truyen/shared">Shared</a><a href="/truyen/extra">Extra</a></div></section>
      <section><h2>Mới cập nhật</h2><article class="manga-vertical">
      <a href="/truyen/shared"><img alt="Cover" data-src="https://example.org/a.jpg"></a>
      <h3><a href="/truyen/shared">Shared</a></h3><a href="/tag/team">Team</a>
      <a href="/truyen/shared/chap-2">Chap 2</a><a href="/truyen/shared/chap-1">Chap 1</a>
      <div class="p-3"><span class="whitespace-nowrap">5 phút trước</span></div>
      </article></section><aside><a href="/truyen/ignore">Ignore</a></aside></main>"""
    def parse():
        directory = []
        return parser.parse(html, parser.ORIGIN + "/", latest=True, genre_directory=directory), directory
    result, genres = parse()
    assert result["items"][0]["latest_chapter"]["number"] == "2"
    assert result["items"][0]["updated_label"] == "5 phút trước"
    assert result["items"][0]["card_tags"] == ["Team"]
    assert genres[0]["slug"] == "action"
    monkeypatch.setattr(parser, "native_html", None)
    assert parse() == (result, genres)


@pytest.mark.parametrize("body", ["", '<form id="challenge-form"><a href="/truyen/test">Test</a></form>',
                                  '<main><h2>Truyện Hot Ngày</h2><a href="/truyen/test">Test</a></main>'])
def test_bad_home_never_becomes_a_latest_feed(body):
    parser = live.parser()
    with pytest.raises(ValueError):
        parser.parse(body, parser.ORIGIN + "/", latest=True)


def test_mixed_latest_starts_once_before_public_preparation_finishes(monkeypatch):
    async def run():
        started, ready = asyncio.Event(), asyncio.Event()
        async def load(path):
            started.set()
            await ready.wait()
            return {"items": [{"slug": "one", "title": "One"}], "observed": 1}
        read = AsyncMock(side_effect=load)
        monkeypatch.setattr(live, "load", read)
        monkeypatch.setattr(live, "_cache", {})
        opts = dict(page=1, limit=1, sort="latest", keyword="", genres=[], min_rating=0, year=None, status="")
        store = MagicMock()
        store.page.return_value = dict(page=1, items=[], total=0, snapshot="current")
        async with live.Combined(opts, defer=True) as combined:
            await asyncio.wait_for(started.wait(), 1)
            store.page.assert_not_called()
            ready.set()
            result = await combined.mixed_page(store, opts)
            assert result["items"][0]["id"] == "dcn-one"
            read.assert_awaited_once_with("/")
    asyncio.run(run())


def test_concurrent_listing_requests_reuse_recent_data_and_refresh_once(monkeypatch):
    import time
    from collections import OrderedDict
    async def run():
        start, finish = asyncio.Event(), asyncio.Event()
        old, fresh = {"kind": "listing", "observed": 1}, {"kind": "listing"}
        async def refresh(path):
            start.set()
            await finish.wait()
            return fresh
        fetch = AsyncMock(side_effect=refresh)
        path = "/danh-sach?sort=name"
        monkeypatch.setattr(live, "_tasks", {})
        monkeypatch.setattr(live, "_cache", OrderedDict({path: (time.monotonic() - 1, old)}))
        monkeypatch.setattr(live, "_fetch", fetch)
        assert await asyncio.wait_for(live.load(path), 1) is old
        await asyncio.wait_for(start.wait(), 1)
        assert await live.load(path) is old
        finish.set()
        await live._tasks[path]
        assert await live.load(path) is fresh
        fetch.assert_awaited_once_with(path)
    asyncio.run(run())


def test_stream_reports_cached_and_completed_tags_before_slow_book(monkeypatch):
    async def run():
        release = asyncio.Event()
        async def lookup(book, **kwargs):
            if book == "slow":
                await release.wait()
            return {"id": book}
        monkeypatch.setattr(live, "_summary", lookup)
        monkeypatch.setattr(live, "_summaries", {"cached": (float("inf"), {"id": "cached"})})
        stream = live.card_updates(["slow", "fast", "cached"])
        assert (await anext(stream))["id"] == "cached"
        assert (await asyncio.wait_for(anext(stream), 1))["id"] == "fast"
        release.set()
        assert [row async for row in stream] == [{"id": "slow"}]
    asyncio.run(run())


@pytest.mark.parametrize("book", ["first", "second"])
def test_private_chapter_source_reader_and_public_links_are_distinct(monkeypatch, book):
    parser = live.parser()
    url = parser.ORIGIN + "/truyen/" + book + "/chap-23"
    token = live.token(url)
    protected = parser.parse('<div data-cipher-path="x" data-cipher-decoder="y"></div>', url)
    monkeypatch.setattr(live, "_active_origin", "")
    monkeypatch.setattr(live, "load", AsyncMock(return_value=protected))
    assert asyncio.run(live.chapter(token)) == {
        "availability": "source_reader", "pages": [], "source_url": url,
        "reader": "py2", "reason": "missing cipher path",
    }
    page = "https://zs.wtcdn.xyz/one.jpg"
    direct = parser.parse(f'<div id="reader"><img src="{page}"></div>', url)
    monkeypatch.setattr(live, "load", AsyncMock(return_value=direct))
    assert asyncio.run(live.chapter(token)) == {"pages":[page]}
    with pytest.raises(ValueError):
        parser.parse('<div id="reader"></div>', url)


@pytest.mark.parametrize("position", [0, 1, 2])
def test_mixed_reader_does_not_return_partial_pages(monkeypatch, position):
    parser = live.parser()
    url = parser.ORIGIN + "/truyen/test/chap-1"
    images = ['<img src="https://zs.wtcdn.xyz/a.jpg">', '<img src="https://zs.wtcdn.xyz/b.jpg">']
    images.insert(position, '<img data-scramble="private-page" src="https://zs.wtcdn.xyz/c.jpg">')
    result = parser.parse('<div id="reader">' + ''.join(images) + '</div>', url)
    monkeypatch.setattr(live, "_active_origin", "")
    monkeypatch.setattr(live, "load", AsyncMock(return_value=result))
    assert asyncio.run(live.chapter(live.token(url))) == {
        "availability": "source_reader", "pages": [], "source_url": url,
        "reader": "py2", "reason": "missing cipher path",
    }


def test_public_pages_keep_order_even_with_unrelated_reader_markup():
    parser = live.parser()
    url = parser.ORIGIN + "/truyen/test/chap-1"
    result = parser.parse("""
        <div id="chapter-content">
            <div class="ads"><img data-scramble="advertisement" src="https://zs.wtcdn.xyz/ad.jpg"></div>
            <img data-index="2" data-scramble="" src="https://zs.wtcdn.xyz/b.jpg">
            <img data-index="1" src="https://zs.wtcdn.xyz/a.jpg">
        </div>
    """, url)
    assert result["pages"] == ["https://zs.wtcdn.xyz/a.jpg", "https://zs.wtcdn.xyz/b.jpg"]
