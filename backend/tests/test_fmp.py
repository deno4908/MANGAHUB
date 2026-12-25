import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fastapi_app import dependencies
from fastapi_app.routers import fmp as api, manga, images
from fastapi_app.services import fmp_catalog as fmp, fmp_source as source
from fastapi_app.services.mixed_catalog_store import CatalogStore


@pytest.fixture
def ctx(tmp_path, monkeypatch):
    monkeypatch.setenv("FMP_STORAGE", str(tmp_path))
    fmp._catalog.cache_clear()
    user = {"id": "viewer", "role": "admin", "username": "test"}
    db = MagicMock()
    result = SimpleNamespace(data={"show_mature_content": True})
    db.table.return_value.select.return_value.eq.return_value.maybe_single.return_value.execute.return_value = result
    row = dict(id="12", view_count=123456, name="Example", author=["A"], category=[dict(name="Drama", slug="drama")],
               chaptersLatest=[dict(id="12--34", chapter_name="2", publish_at="2026-01-01T00:00:00Z")])
    fmp.catalog().refresh([row], row["category"])

    async def read(path, *_):
        if path == "manga/12":
            return {"item": dict(row, chapters=[dict(id=f"12--{i}", order=i, manga_id="12", chapter_name=str(i)) for i in (33,34)])}
        assert path == "chapters/12--34"
        return {"item": dict(id="12--34", manga_id="12", chapter_image=[
            dict(image_page=i, image_file=f"https://cdn.fapmanga.com/{i}.jpg") for i in (2,1)])}

    monkeypatch.setattr(source, "read", read)
    monkeypatch.setattr(source, "refresh_recent", lambda: None)
    monkeypatch.setattr(manga, "_get_hidden_slugs", AsyncMock(return_value=[]))
    app = FastAPI()
    app.include_router(api.router)
    app.include_router(api.private.router, prefix="/api/admin/library")
    app.include_router(images.router, prefix="/api/images")
    app.dependency_overrides[dependencies.get_supabase] = lambda: db
    app.dependency_overrides[dependencies.get_supabase_public] = lambda: db

    @app.middleware("http")
    async def session(request, call_next):
        request.state.api_user = user
        return await call_next(request)

    with TestClient(app) as c:
        yield c, user, result


def test_gates(ctx):
    client, user, result = ctx
    for role, mature in (("admin",False), ("reader",True), ("moderator",True), ("reader",False)):
        user["role"] = role
        result.data["show_mature_content"] = mature
        for url in ["/browse?show_mature=true", "/detail/fmp:12", "/chapter/fmp-ch-12--34",
                    "/api/admin/library/browse?show_mature=true", "/api/admin/library/preview",
                    "/api/admin/library/history", "/api/images/dcn?src=test",
                    "/preferences", "/comments/fmp:12", "/history", "/updates", "/genres"]:
            assert client.get(url).status_code == 403
        assert client.post("/preferences", json={}).status_code == 403
    user.clear()
    assert client.get("/browse").status_code == 401


def test_private_gate_uses_only_strict_joined_opt_in(ctx):
    client, user, result = ctx
    for value in (False, None, 1, "true"):
        user["_library_opt_in"] = value
        assert client.get("/genres").status_code == 403
    result.data = None
    user["_library_opt_in"] = True
    assert client.get("/genres").status_code == 200
    user["role"] = "reader"
    assert client.get("/genres").status_code == 403


def test_no_settings_record_cannot_enable_private_sources(ctx):
    client, _, result = ctx
    result.data = None
    for route in ("/browse?show_mature=true", "/api/admin/library/preview", "/api/images/dcn?src=test"):
        assert client.get(route).status_code == 403


def test_direct_dcn_fallback_is_restricted_to_opted_in_admin_and_static_files(ctx, monkeypatch):
    c, user, settings = ctx
    read = AsyncMock(return_value=(b"image", "image/webp"))
    monkeypatch.setattr(images, "_dcn_original", read)
    url = "/api/images/dcn"
    params = {"original": "true", "src": "https://zs.wtcdn.xyz/aprtw/dcn/test/1.webp"}
    user["role"] = "reader"
    assert c.get(url, params=params).status_code == 403
    user["role"] = "admin"
    settings.data["show_mature_content"] = False
    assert c.get(url, params=params).status_code == 403
    settings.data["show_mature_content"] = True
    for invalid in ("http://zs.wtcdn.xyz/1.jpg", "https://zs.wtcdn.xyz.example/1.jpg",
                    "https://zs.wtcdn.xyz/path/../1.webp", "https://zs.wtcdn.xyz/1.jpg?next=x",
                    "https://zs.wtcdn.xyz/page.html", "https://damconuong.cafe/book.png"):
        assert c.get(url, params={**params, "src": invalid}).status_code == 400
    read.assert_not_called()
    res = c.get(url, params=params)
    read.assert_awaited_once_with(params["src"])
    assert res.content == b"image" and "no-store" in res.headers["cache-control"]
    avif = b"\x00\x00\x00\x18ftypavif" + bytes(12)
    assert images._validate_image_payload(avif, "image/avif")[0] == "image/avif"
    assert images._validate_image_payload(avif[:16], "image/avif")[0] is None
    assert images._validate_image_payload(avif, "text/html")[0] is None
    assert c.get(url, params={**params, "src": params["src"].replace(".webp", ".avif")}).status_code == 200


def test_metadata_includes_only_already_loaded_small_dcn_details(ctx, monkeypatch):
    import time
    from collections import OrderedDict
    c, user, settings = ctx
    live = api.private.dcn_live
    monkeypatch.setattr(live, "enabled", lambda: True)
    async def cards(books):
        for book in books:
            yield {"id": "dcn-" + book}

    monkeypatch.setattr(live, "card_updates", cards)
    monkeypatch.setattr(live, "_cache", OrderedDict({
        "/truyen/test": (time.monotonic() + 140, {"kind": "detail", "chapters": [1]}),
        "/truyen/long": (time.monotonic() + 140, {"kind": "detail", "chapters": [1]*60}),
        "/truyen/old": (time.monotonic() - 10, {"kind": "detail", "chapters": [1]}),
    }))
    detail = AsyncMock(return_value={"id": "dcn-test", "chapters": [{"name":"1"}]})
    monkeypatch.setattr(live, "detail", detail)
    monkeypatch.setattr(api.private.library_comments, "card_activity",
                        lambda owner, books: {book: {"views": 5} for book in books})
    path = "/api/admin/library/metadata?stream=true&include_detail=true"
    settings.data["show_mature_content"] = False
    assert c.post(path, json=["test"]).status_code == 403
    settings.data["show_mature_content"] = True
    res = c.post(path, json=["none", "test", "long", "old"])
    lines = [json.loads(line) for line in res.text.splitlines()]
    assert [r["id"] for r in lines if "detail" in r] == ["dcn-test"]
    assert lines[1]["detail"]["views"] == 5
    assert 30 < lines[1]["detail"]["ttl"] <= 140
    detail.assert_awaited_once_with("test")
    assert "no-store" in res.headers["cache-control"]


def test_fmp_backfill_local_pages_without_overwriting_live_chapters(ctx, monkeypatch):
    import httpx
    cat = fmp.catalog()
    cat.refresh([dict(id="new", name="Latest", chaptersLatest=[dict(id="new--3")])])
    def indexed(req):
        assert req.url.host == "127.0.0.1" and req.url.params["min_rating"] == "0"
        page = int(req.url.params["page"])
        ids = ["other", "new"] if page == 1 else ["extra", "empty", "filtered"]
        rows = [dict(id=k, name="Earlier", chaptersLatest=[dict(id=k+"--1")] if k != "empty" else [],
                     category_slugs=["underage" if k == "filtered" else "drama"]) for k in ids]
        return httpx.Response(200, json=dict(meta=dict(served_from="index"),
            data=dict(pagination=dict(page=page, has_next=page == 1), items=rows)))
    client = httpx.AsyncClient
    monkeypatch.setattr(source.httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(indexed), **kw))
    assert asyncio.run(source._backfill_index()) == 3
    assert asyncio.run(source._backfill_index()) == 0
    assert cat.lookup("fmp-new")["raw"]["latestToken"] == "fmp-ch-new--3"
    assert cat.lookup("fmp-new")["tags"] == ["drama"]
    assert cat.lookup("fmp-other") and cat.lookup("fmp-extra")
    assert not cat.lookup("fmp-filtered") and not cat.lookup("fmp-empty")


def test_fmp_detail_tags_fill_filters_without_rolling_back_chapter(ctx):
    cat = fmp.catalog()
    head = dict(id="new", name="Book", chaptersLatest=[dict(id="new--2", chapter_name="2",
                publish_at="2026-12-24T00:00:00Z")])
    opts = dict(mature=True, genres=[["manhwa"]])
    cat.refresh([head])
    assert cat.page(**opts)["total"] == 0
    cat.enrich_genres(dict(id="new", name="Book", category=[dict(slug="manhwa", name="Manhwa")]))
    cat.refresh([head])
    page = cat.page(**opts)
    assert page["total"] == 1
    assert page["items"][0]["raw"]["latestToken"] == "fmp-ch-new--2"
    assert cat.page(**{**opts, "mature": False})["total"] == 0


def test_reader_contract(ctx):
    c, user, result = ctx
    r = c.get("/browse?keyword=Example&genre_slugs=drama")
    assert r.status_code == 200, r.text
    assert "no-store" in r.headers["cache-control"]
    assert r.json()["data"]["items"][0]["latestToken"] == "fmp-ch-12--34"
    assert c.get("/browse?home=true").json()["data"]["popular"] == []
    assert c.get("/genres").json()[0]["slug"] == "drama"
    assert c.get("/detail/fmp:12").json()["chapters"][0]["token"] == "fmp-ch-12--34"
    assert c.get("/chapter/fmp-ch-12--34").json()["pages"][0].endswith("/1.jpg")
    assert c.get("/chapter/fmp-ch-12--99").status_code == 404
    assert c.get("/chapter/dcn-ch-test").status_code == 404
    assert c.get("/detail/12").status_code == 404
    assert c.post("/rating/fmp:12", json={"score": 5}).json()["rating_average"] == 5
    view = dict(chapter="fmp-ch-12--34", elapsed=16, progress=80, page_seen=2, total=2)
    assert c.post("/view/fmp:12", json=view).json()["views"] == 1
    assert c.get("/browse?sort=rating").json()["data"]["items"][0]["views"] == 1
    home = c.get("/browse?home=true").json()["data"]
    assert home["popular"][0]["views"] == 1 and home["rated"][0]["rating_count"] == 1
    record = dict(manga_slug="fmp-12", manga_title="Example", chapter_id="fmp-ch-12--34",
                  page=1, progress=60, client_read_at="2026-01-02T00:00:00Z")
    assert c.post("/history", json=record).is_success
    assert c.post("/history", json=dict(record, manga_slug="fmp-14")).status_code == 422
    assert c.get("/history?book=fmp:12").json()[0]["page"] == 1
    for kind in ("follow", "bookmark"):
        action = dict(book="fmp:12", title="Example", kind=kind, active=True, head="fmp-ch-12--33")
        assert c.post("/preferences", json=action).json()[kind][0]["book"] == "fmp:12"
    assert not list(fmp.root().rglob("*.sqlite*"))
    assert c.get("/updates").json()[0]["chapterId"] == "fmp--12.fmp-ch-12--34"
    assert c.post("/comments/fmp:12", json=dict(op="create", content="test")).is_success
    user["id"] = "other"
    assert c.get("/history").json() == []
    assert c.get("/preferences").json()["follow"] == []
    assert c.get("/updates").json() == []
    assert c.get("/detail/fmp:12").json()["my_score"] is None


def test_catalog_isolation_and_offline(ctx, tmp_path):
    path = tmp_path / "public.sqlite"
    public = CatalogStore(path)
    public.replace_source("truyenqq", [dict(id="qq", title="B")], "one")
    public.replace_source("mangadex", [], "one")
    fmp.catalog().refresh([dict(id="23", name="Book"), dict(id="24", name="Book", category_slugs=["underage"])])
    assert public.page(mature=True)["total"] == 1
    assert fmp.CombinedCatalog(public).page(mature=True)["total"] == 3
    assert not fmp.catalog().page(mature=False)["items"]
    assert len(ctx[0].get("/detail/fmp:12").json()["chapters"]) == 2


def test_coalesce(monkeypatch):
    fetch = AsyncMock(return_value={"item": {}})
    monkeypatch.setattr(source, "_fetch", fetch)
    async def check():
        await asyncio.gather(*(source.read("manga/42") for _ in range(8)))
    asyncio.run(check())
    assert fetch.await_count == 1


@pytest.mark.parametrize("order", ["latest", "rating", "popular", "alphabetical"])
def test_file_merge_page_jumps_match_global_order(ctx, tmp_path, order):
    from fastapi_app.services import fmp_activity as activity
    data = dict(categories=[dict(slug="drama", name="Drama")],
                manga=[dict(name=f"Test {i}", id=str(i), category_slugs=["drama"],
                            updated_at=f"2026-02-{1+i%27:02}T01:00:00Z") for i in range(30, 96, 2)])
    source_file = tmp_path / "source.json"
    source_file.write_text(json.dumps(data))
    assert fmp.export_json(source_file, tmp_path) == 33
    local = fmp.catalog()
    local.refresh([dict(name="Test 46", id="46", updated_at="2026-03-01T00:00:00Z", category_slugs=["drama"])])
    activity.activity("viewer", "fmp:42", activity.Rating(score=4))
    public = CatalogStore(tmp_path / "existing-public-catalog.db")
    public.replace_source("truyenqq", [dict(id=str(i), title=f"Test {i}", tags=["drama"],
                           updated=1769910000+i*1500) for i in range(31,96,2)], "1")
    public.replace_source("mangadex", [], "1")
    combined = fmp.CombinedCatalog(public)
    opts = dict(sort=order, mature=True, genres=[["drama"]], limit=7, hidden=["fmp-40"])
    def collect(store):
        return [item for i in range(1,6) for item in store.page(page=i, **opts)["items"]]
    expected = sorted(collect(public) + collect(local), key=lambda r: fmp.rank(r, order))
    # The fixture adds book 12. Book 40 is hidden and 46 replaces its archived card.
    assert len(expected) == 66 and len({row["id"] for row in expected}) == 66
    assert all(row["id"] != "fmp-40" for row in expected)
    first = combined.page(**opts)
    assert len(first["snapshot"]) == 64
    for n in [10,5,1,2,9,3,7,8,6,4]:
        window = combined.page(page=n, snapshot=first["snapshot"], **opts)
        assert [r["id"] for r in window["items"]] == [r["id"] for r in expected[(n-1)*7:n*7]]
    assert local.page(mature=True, keyword="Test 42", min_rating=4)["total"] == 1
    assert public.page(mature=True)["total"] == 33


def test_json_comment_replies_and_votes_are_scoped(ctx):
    c, user, _ = ctx
    url = "/comments/fmp:12"
    parent = c.post(url, json=dict(op="create", content="first", chapter_id="fmp-ch-12--34")).json()["comment"]["id"]
    user["id"] = "second"
    assert c.post(url, json=dict(op="create", content="reply", parent_id=parent)).is_success
    assert c.post(url, json=dict(op="delete", id=parent)).status_code == 403
    assert c.post(url, json=dict(op="like", id=parent)).json()["likes"] == 1
    assert c.post(url, json=dict(op="reaction", id=parent, emoji="ok")).json()["my_reaction"] == "ok"
    user["id"] = "viewer"
    r = c.get(url).json()["comments"][0]
    assert r["replies"][0]["content"] == "reply" and r["likes"] == 1 and not r["is_liked"]
    assert "votes" not in r
    assert c.post(url, json=dict(op="delete", id=parent)).is_success
    assert not c.get(url).json()["comments"]
    assert not list(fmp.root().rglob("*.sqlite*"))


def test_upstream_fallback_cannot_mark_live(monkeypatch):
    import httpx
    monkeypatch.setattr(source, "_cache", {})
    async def get(*a, **kw):
        return httpx.Response(200, request=httpx.Request("GET", "http://test"),
                              json={"data":{"items":[{"id":"12"}]}, "meta":{"served_from":"index-fallback"}})
    monkeypatch.setattr(httpx.AsyncClient, "get", get)
    with pytest.raises(api.HTTPException) as err:
        asyncio.run(source._fetch("updates?limit=4", 60))
    assert err.value.status_code == 503 and not source._cache

def test_bulk_merge_retains_new_titles_and_genres(ctx):
    catalog = fmp.catalog()
    catalog.refresh([dict(id=str(i), name=f"Title {i}") for i in range(100, 613)])
    assert catalog.page(mature=True)["total"] == 514
    catalog.refresh([dict(id="12", name="Updated", updatedAt="2026-03-02T12:00:00Z")])
    assert catalog.lookup("fmp-12")["tags"] == ["drama"]
    assert catalog.page(mature=True, sort="latest")["items"][0]["title"] == "Updated"


def test_chapter_labels_are_independent_of_positions_and_use_known_tags(ctx, monkeypatch):
    row = {"id": "sample", "name": "Sample"}
    fmp.catalog().refresh([dict(row, category=[{"slug": "drama", "name": "Drama"}])])
    chapters = [dict(manga_id="sample", id=f"sample--chap-{name.replace('.', '-')}", order=pos, chapter_name=name)
                for name, pos in [("131", 125), ("45", 22), ("12.5", 9)]]
    monkeypatch.setattr(source, "read", AsyncMock(return_value={"item": dict(row, chapters=chapters)}))
    detail = ctx[0].get("/detail/fmp:sample").json()
    assert detail["category"][0]["slug"] == "drama"
    assert [(c["name"], c["order"]) for c in detail["chapters"]] == [("131", 125), ("45", 22), ("12.5", 9)]


def test_recent_chapter_forces_one_detail_refresh(ctx, monkeypatch):
    data = {"id":"test-series", "name":"Sample", "chaptersLatest":[{"id":"test-series--chap-2"}]}
    fmp.catalog().refresh([data])
    chapter = dict(manga_id="test-series", id="test-series--chap-2", chapter_name="2")
    mock = AsyncMock(side_effect=[{"item": data}, {"item": dict(data, chapters=[chapter])}])
    monkeypatch.setattr(source, "read", mock)
    info = asyncio.run(source.detail("fmp:test-series"))
    assert info["chapters"][0]["token"] == "fmp-ch-test-series--chap-2"
    assert mock.await_args.args[0] == "manga/test-series?refresh=1"
