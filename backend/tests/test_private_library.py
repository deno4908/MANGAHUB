import sqlite3
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fastapi_app import dependencies, main
from fastapi_app.routers import private_library as api
from fastapi_app.services.private_library import Library, SOURCE, build_index
from fastapi_app.services.mixed_catalog_store import CatalogStore


@pytest.fixture
def data(tmp_path, monkeypatch):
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


def test_private_routes(data):
    app = FastAPI()
    app.include_router(api.router)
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
