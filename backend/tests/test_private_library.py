import asyncio
import json
import sqlite3
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fastapi_app import dependencies, main
from fastapi_app.routers import private_library as api
from fastapi_app.services.private_library import Library, SOURCE, build_index
from fastapi_app.services.mixed_catalog_store import CatalogStore


@pytest.fixture
def data(tmp_path, monkeypatch):
    settings = MagicMock()
    settings.table.return_value.select.return_value.eq.return_value.maybe_single.return_value.execute.return_value.data = {"show_mature_content": True}
    monkeypatch.setitem(main.app.dependency_overrides, dependencies.get_supabase, lambda: settings)
    path = tmp_path / "private.db"
    monkeypatch.setenv("PRIVATE_LIBRARY_PATH", str(path))
    monkeypatch.setenv("PRIVATE_LIBRARY_DIRECT", "0")
    monkeypatch.delenv("PRIVATE_LAB_PORT", raising=False)
    src = tmp_path / "snapshot.db"
    with sqlite3.connect(src) as db:
        db.executescript("""
            CREATE TABLE manga(slug,title,listing_score,genres_json,status,updated_at,cover_url,
                latest_chapter_name,latest_chapter_num,latest_chapter_token,latest_chapter_url,description);
            INSERT INTO manga VALUES ('sample','Thử Nghiệm',3,'["Fantasy"]','Hoàn thành',
                '2026-01-02T00:00:00+07:00','https://untrusted.test/item','Chương 1','1','dcn-ch-abc',
                'https://damconuong.cafe/truyen/sample/1','text');
            CREATE TABLE chapters(token,slug,name,url,position);
            CREATE TABLE chapter_pages(token,cdn_prefix,files_json);
            INSERT INTO chapter_pages VALUES('dcn-ch-abc','https://zs.wtcdn.xyz/','["test.jpg"]');
        """)
    assert build_index(src, path) == 1
    # Detail always uses the live service. Supply the same local fixture
    # instead of contacting a real site for a fictitious title.
    monkeypatch.setattr(api.dcn_live, "detail", AsyncMock(side_effect=lambda book: Library(path).detail(book)))
    return path


@pytest.mark.parametrize("sort", ["popular", "rating", "latest", "alphabetical"])
def test_admin_union_does_not_change_public_catalog(data, sort):
    public = CatalogStore(data.parent / "public.db")
    public.replace_source("truyenqq", [{"id": str(i), "title": "Sample " + str(i)} for i in range(24)], "one")
    public.replace_source("mangadex", [], "one")
    public.replace_statistics([{"source": "truyenqq", "id": "5", "views": 33, "average": 4, "count": 1}], "one")
    combined = Library(data, public.path)
    first = combined.page(sort=sort, mature=True)
    last = combined.page(page=2, sort=sort, mature=True, snapshot=first["snapshot"])
    assert len(first["items"]) == 24 and len(last["items"]) == 1
    assert len({r["id"] for r in first["items"] + last["items"]}) == 25
    assert first["items"][0]["id"] == ("5" if sort in {"popular", "rating"} else "dcn-sample" if sort == "latest" else "0")
    public_page = public.page(sort=sort, mature=True, snapshot=first["snapshot"])
    assert public_page["total"] == 24 and public_page["snapshot"] != first["snapshot"]
    assert combined.page(mature=False)["total"] == 24
    assert combined.page(mature=True, keyword="thu nghiem", genres=[["fantasy"]])["total"] == 1
    assert Library(data).page(mature=True, sort=sort, snapshot=first["snapshot"])["total"] == 1
    with pytest.raises(ValueError):
        public.replace_source(SOURCE, [{"id": "1", "title": "Hidden"}], "x")


@pytest.mark.parametrize("path", ["preview", "browse?show_mature=true", "detail/sample", "chapter/dcn-ch-abc"])
def test_privileged_boundary_before_data_access(path):
    url = "/api/admin/library/" + path
    client = TestClient(main.app)
    assert main._minimum_api_role_for_path(url) == "admin"
    assert client.get(url).status_code == 401
    for role in ("reader", "uploader", "moderator"):
        with patch.object(dependencies, "get_current_user", AsyncMock(return_value={"role": role, "id": "other"})):
            assert client.get(url, headers={"Authorization": "Bearer test"}).status_code == 403


def test_suggestions_deliver_fast_matches_before_slow_book_and_preserve_order(monkeypatch):
    async def run():
        release = asyncio.Event()
        seen = []

        async def summary(book):
            seen.append(book)
            if book == "slow":
                await release.wait()
            return {"source": SOURCE, "id": "dcn-" + book, "name": book}

        monkeypatch.setattr(api.dcn_live, "_summary", summary)
        monkeypatch.setattr(api.library_comments, "attach_counts", lambda page: page)
        stream = api._suggestions(["slow", "fast"], 8)
        first = json.loads(await asyncio.wait_for(anext(stream), timeout=1))
        assert first["rank"] == 1 and first["item"]["name"] == "fast"
        release.set()
        assert json.loads(await anext(stream))["rank"] == 0
        page = json.loads(await anext(stream))["data"]
        assert [row["name"] for row in page["items"]] == ["slow", "fast"]
        assert page["params"]["pagination"] == {"currentPage": 1, "totalItems": 8, "totalItemsPerPage": 6}
        assert sorted(seen) == ["fast", "slow"]
        await stream.aclose()
    asyncio.run(run())


def test_closing_suggestions_cancels_unfinished_lookups(monkeypatch):
    async def run():
        cancelled = asyncio.Event()

        async def summary(book):
            if book == "slow":
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
            return {"id": book}

        monkeypatch.setattr(api.dcn_live, "_summary", summary)
        stream = api._suggestions(["slow", "fast"], 2)
        await anext(stream)
        await stream.aclose()
        assert cancelled.is_set()
    asyncio.run(run())


def test_search_stream_is_private_and_matches_normal_page(data, monkeypatch):
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[dependencies.get_supabase] = main.app.dependency_overrides[dependencies.get_supabase]
    role = "reader"

    @app.middleware("http")
    async def authenticated(request, call_next):
        request.state.api_user = {"role": role, "id": "test"}
        return await call_next(request)

    monkeypatch.setenv("PRIVATE_LIBRARY_DIRECT", "1")
    keys = AsyncMock(return_value=["first", "second"])
    monkeypatch.setattr(api.dcn_live, "search_keys", keys)
    monkeypatch.setattr(api.dcn_live, "_summary", AsyncMock(side_effect=lambda k: {"name": k, "id": "dcn-" + k}))
    monkeypatch.setattr(api.library_comments, "attach_counts", lambda page: page)
    with TestClient(app) as client:
        path = "/search?keyword=sample"
        assert client.get(path + "&stream=true").status_code == 403
        keys.assert_not_called()
        role = "admin"
        response = client.get(path + "&stream=true")
        assert response.headers["content-type"].startswith("application/x-ndjson")
        assert response.headers["x-accel-buffering"] == "no"
        assert "no-store" in response.headers["cache-control"]
        assert json.loads(response.text.splitlines()[-1]) == client.get(path).json()
        assert client.get(path + "&page=2&stream=true").json()["data"]["items"] == []


def test_search_distinguishes_missing_metadata_from_empty_page():
    assert api._search_page([], 1, 1)["data"]["source_error"] == "incomplete_metadata"
    assert "source_error" not in api._search_page([], 0, 1)["data"]
    assert "source_error" not in api._search_page([], 6, 2)["data"]
    assert "source_error" not in api._search_page([{"name": "last"}], 7, 2)["data"]


def test_unready_index_is_not_a_negative_search(monkeypatch):
    live = api.dcn_live
    monkeypatch.setattr(live, "_cache", {})
    monkeypatch.setattr(live, "_rules", object())
    monkeypatch.setattr(live, "_index", ())
    monkeypatch.setattr(live, "_index_task", None)
    monkeypatch.setattr(live, "_warm_index", lambda: None)
    with pytest.raises(api.HTTPException) as exc:
        asyncio.run(live.search_keys("sample"))
    assert exc.value.status_code == 503
    monkeypatch.setattr(live, "_index", ("unrelated",))
    assert asyncio.run(live.search_keys("sample")) == []


@pytest.mark.parametrize("status,should_reuse", [(503, True), (404, False)])
def test_search_summary_fallback_only_for_transient_errors(monkeypatch, status, should_reuse):
    live = api.dcn_live
    summary = {"name": "cached"}
    expires = live.time.monotonic() + 30
    monkeypatch.setattr(live, "_summaries", {"one": (expires, summary), "expired": (0, summary)})
    monkeypatch.setattr(live, "detail", AsyncMock(side_effect=api.HTTPException(status)))
    assert asyncio.run(live._summary("one")) == (summary if should_reuse else None)
    assert live._summaries["one"][0] == expires
    assert asyncio.run(live._summary("expired")) is None


def test_private_routes(data):
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[dependencies.get_supabase] = main.app.dependency_overrides[dependencies.get_supabase]
    role = "admin"

    @app.middleware("http")
    async def authenticated(request, call_next):
        request.state.api_user = {"role": role, "id": "test"}
        return await call_next(request)

    app.dependency_overrides[dependencies.get_supabase_public] = lambda: None
    client = TestClient(app)
    assert client.get("/browse?scope=damconuong").status_code == 403
    for path in ("preview?keyword=thu", "browse?scope=damconuong&show_mature=true", "detail/sample", "chapter/dcn-ch-abc"):
        response = client.get("/" + path)
        assert response.status_code == 200
        assert "no-store" in response.headers["cache-control"]
        assert response.headers["cdn-cache-control"] == "no-store"
    assert client.get("/detail/sample").json()["cover_url"] == ""
    assert client.get("/chapter/dcn-ch-abc").json()["pages"] == ["https://zs.wtcdn.xyz/test.jpg"]
    assert client.get("/chapter/invalid").status_code == 404
    role = "moderator"
    assert client.get("/preview").status_code == 403


def test_uses_one_live_admin_check_per_request(data):
    client = TestClient(main.app)
    with patch.object(dependencies, "get_current_user", AsyncMock(return_value={"role": "admin", "id": "test"})) as auth, \
         patch.object(main, "get_maintenance_state", return_value={"enabled": False}):
        response = client.get("/api/admin/library/preview", headers={"Authorization": "Bearer test"})
        assert response.status_code == 200
        assert auth.await_count == 1
        assert response.json()["data"]["items"][0]["id"] == "dcn-sample"


def test_admin_browse_hydrates_private_result_without_qq_or_shared_snapshot(data, monkeypatch):
    from fastapi_app.routers import manga
    from fastapi_app.services import mixed_browse, truyenqq_service
    public = CatalogStore(data.parent / "public.db")
    public.replace_source("truyenqq", [], "1")
    public.replace_source("mangadex", [], "1")
    public.replace_statistics([], "ready")
    monkeypatch.setattr(mixed_browse, "store", lambda: public)
    monkeypatch.setattr(mixed_browse, "sync_mangadex", lambda: None)
    monkeypatch.setattr(mixed_browse, "_next_stats", float("inf"))
    monkeypatch.setattr(mixed_browse, "_refresh_qq_on_demand", lambda: None)
    monkeypatch.setattr(manga, "_get_hidden_slugs", AsyncMock(return_value={}))
    monkeypatch.setattr(truyenqq_service, "_item", lambda *a, **kw: pytest.fail("private QQ lookup"))
    monkeypatch.setitem(main.app.dependency_overrides, dependencies.get_supabase_public, lambda: None)
    client = TestClient(main.app)
    with patch.object(dependencies, "get_current_user", AsyncMock(return_value={"role": "admin", "id": "test"})), \
         patch.object(main, "get_maintenance_state", return_value={"enabled": False}):
        result = client.get("/api/admin/library/browse?scope=all&show_mature=true&sort=latest",
                            headers={"Authorization": "Bearer test"})
        assert result.status_code == 200
        payload = result.json()["data"]
        assert payload["items"][0]["source"] == SOURCE
        assert public.page(mature=True, snapshot=payload["feed_snapshot"])["total"] == 0


def test_activity_is_admin_only_scoped_and_monotonic(data):
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[dependencies.get_supabase] = main.app.dependency_overrides[dependencies.get_supabase]
    user = {"id": "a", "role": "reader"}

    @app.middleware("http")
    async def profile(request, call_next):
        request.state.api_user = user
        return await call_next(request)

    chapter = "dcn-p-c2FtcGxlL2NoYXAtMQ"
    row = dict(manga_slug="dcn-sample", manga_title="Sample", chapter_id=chapter,
               page=4, pageOffset=0.375, progress=42, client_read_at="2026-01-01T02:00:00Z")
    with TestClient(app) as client:
        for url in ["/history", "/comments/sample"]:
            assert client.get(url).status_code == 403
            assert client.post(url, json=row if url == "/history" else {"op":"create", "content":"x"}).status_code == 403
        user["role"] = "admin"
        assert client.post("/history", json=dict(row, manga_slug="dcn-wrong")).status_code == 422
        saved = client.post("/history", json=row)
        assert saved.status_code == 200 and saved.json()["synced"]
        assert "no-store" in saved.headers["Cache-Control"]
        old = dict(row, page=0, client_read_at="2026-01-01T01:00:00Z")
        assert client.post("/history", json=old).json()["page"] == 4
        assert client.get("/history?book=sample").json()[0]["pageOffset"] == 0.375
        assert client.get("/history?book=other").json() == []
        assert client.post("/rating/sample", json={"score": 4}).json()["rating_average"] == 4
        assert client.post("/rating/sample", json={"score": 5}).json()["rating_count"] == 1
        view = dict(chapter=chapter, elapsed=15, progress=25, page_seen=2, total=8)
        for i in range(2):
            assert client.post("/view/sample", json=view).json()["views"] == 1
        assert client.get("/detail/sample").json()["my_score"] == 5
        assert client.get("/preview").json()["data"]["items"][0]["rating_average"] == 5
        def send(op, **kwargs):
            return client.post("/comments/sample", json=dict(op=op, **kwargs))
        cid = send("create", content="one", chapter_id=chapter).json()["comment"]["id"]
        assert send("update", content="two", id=cid).is_success
        user["id"] = "b"
        assert client.get("/detail/sample").json()["my_score"] is None
        assert client.get("/history").json() == []
        assert client.delete("/history?book=*").is_success
        assert send("delete", id=cid).status_code == 403
        assert send("like", id=cid).json()["likes"] == 1
        assert send("reaction", id=cid, emoji="👍").json()["selected_reaction"] == "👍"
        assert send("create", parent_id=cid, content="reply").is_success
        assert client.get("/comments/sample?chapter_id=dcn-ch-other").json()["comments"] == []
        root = client.get("/comments/sample?chapter_id=" + chapter).json()["comments"][0]
        assert root["content"] == "two" and root["replies"][0]["chapter_id"] == chapter
        user["id"] = "a"
        assert send("delete", id=cid).is_success
        assert client.get("/comments/sample").json()["comments"] == []
        assert client.get("/history").json()[0]["page"] == 4
        assert client.delete("/history?book=sample").is_success
        assert client.get("/history").json() == []
