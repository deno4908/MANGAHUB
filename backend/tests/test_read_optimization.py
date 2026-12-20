import asyncio
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock
import time
import threading
from unittest.mock import AsyncMock

import httpx
import pytest

from fastapi_app import dependencies
from fastapi_app.routers import ratings
from fastapi_app.routers import manga
from fastapi_app.services import supabase_client, truyenqq_service as qq

ID = "c4ca02fb-8378-433b-8049-fbbea5d25cba"


class RatingDB:
    def __init__(self):
        self.calls, self.score, self.fail = 0, 5, False

    def table(self, name):
        db = self
        class Query:
            value = None
            def delete(self): self.value = {}; return self
            def __getattr__(self, method):
                if method == "execute":
                    def execute():
                        if self.value is not None:
                            if self.value: db.score = self.value["score"]
                            return SimpleNamespace(data=[])
                        db.calls += 1
                        if db.fail: raise OSError("temporary database failure")
                        time.sleep(0.02)
                        return SimpleNamespace(data=[{"manga_slug": ID, "user_id": "test-reader",
                            "score": db.score, "updated_at": "2026-10-26T00:00:00Z"}])
                    return execute
                if method == "upsert":
                    def upsert(value, **kwargs): self.value = value; return self
                    return upsert
                return lambda *args, **kwargs: self
        return Query()


@pytest.fixture(autouse=True)
def isolated_aggregate_cache():
    ratings._invalidate_aggregates()
    yield
    ratings._invalidate_aggregates()


def test_a_list_rating_warms_detail_without_another_database_query():
    db = RatingDB()
    async def run():
        batch = await ratings.get_batch_ratings(ratings.BatchRatingsRequest(manga_slugs=[ID]), user=None, db=db)
        single = await ratings.get_manga_rating(ID, db=db)
        assert batch["ratings"][ID] == {"average": single["average"], "count": single["count"]}
        assert single["average"] == 5 and single["count"] == 1
    asyncio.run(run())
    assert db.calls == 1


def test_simultaneous_rating_reads_share_work_and_writes_refresh_the_complete_aggregate(monkeypatch):
    db = RatingDB()
    monkeypatch.setattr(ratings, "enforce_user_action_limit", lambda *args, **kwargs: None)
    async def run():
        values = await asyncio.gather(*(ratings.get_manga_rating(ID, db=db) for _ in range(12)))
        assert all(value["average"] == 5 for value in values)
        assert db.calls == 1
        await ratings.rate_manga(None, ratings.RateRequest(manga_slug=ID, score=4), user={"id": "test-reader"}, db=db)
        assert (await ratings.get_manga_rating(ID, db=db))["average"] == 4
        assert db.calls == 2
    asyncio.run(run())


def test_rating_cache_expires_and_does_not_cache_a_database_failure(monkeypatch):
    db = RatingDB()
    clock = [100.0]
    # Override only the cache's time source, not asyncio's clock.
    monkeypatch.setattr(ratings, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    async def run():
        db.fail = True
        assert (await ratings.get_manga_rating(ID, db=db))["count"] == 0
        db.fail = False
        assert (await ratings.get_manga_rating(ID, db=db))["average"] == 5
        db.score = 2
        clock[0] += 11
        assert (await ratings.get_manga_rating(ID, db=db))["average"] == 2
        assert db.calls == 3
    asyncio.run(run())


def test_native_qq_routes_do_not_probe_legacy_aliases(monkeypatch):
    monkeypatch.setattr(qq.cache, "get", Mock(side_effect=AssertionError("Native QQ ID needs no alias lookups")))
    slug = "maigo-ni-natteita-youjo-15729"
    assert qq._cached_detail_identifier(slug) == slug


def test_cold_concurrent_requests_initialize_each_database_pool_once(monkeypatch):
    calls = []
    def factory(url, key):
        calls.append(key)
        time.sleep(0.02)
        return SimpleNamespace(postgrest=object())
    monkeypatch.setattr(dependencies, "_supabase_admin", None)
    monkeypatch.setattr(dependencies, "_supabase_anon", None)
    monkeypatch.setattr(dependencies, "create_client", factory)
    monkeypatch.setattr(dependencies.config, "SUPABASE_URL", "https://test.example")
    monkeypatch.setattr(dependencies.config, "SUPABASE_SERVICE_KEY", "test-service-key")
    monkeypatch.setattr(dependencies.config, "SUPABASE_KEY", "test-public-key")
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda _: dependencies._init_clients(), range(8)))
    assert calls == ["test-service-key", "test-public-key"]


def test_database_transport_preserves_tls_schema_timeouts_and_credential_isolation(monkeypatch):
    original = httpx.Client
    options, requests = [], []
    def wire(request):
        requests.append(request)
        return httpx.Response(200, json=[])
    def session(*args, **kwargs):
        options.append(kwargs.copy())
        return original(*args, **kwargs, transport=httpx.MockTransport(wire))
    monkeypatch.setattr(supabase_client.httpx, "Client", session)
    for key in ["test-public-key", "test-service-key"]:
        db = supabase_client._DatabaseClient("https://test.example/rest/v1", headers={
            "apikey": key, "Authorization": "Bearer " + key}, schema="public", timeout=17)
        db.table("ratings").select("score").execute()
        db.session.close()
    assert all(option["verify"] is True and option["http2"] is False and option["timeout"] == 17 for option in options)
    assert [request.headers["authorization"] for request in requests] == ["Bearer test-public-key", "Bearer test-service-key"]
    assert all(request.headers["accept-profile"] == "public" for request in requests)


def test_qq_detail_fetches_independent_metadata_together_without_losing_fields(monkeypatch):
    started, gate, lock = set(), threading.Event(), threading.Lock()
    def arrive(name):
        with lock:
            started.add(name)
            if len(started) == 5: gate.set()
    slug = "complete-book-12345"
    chapter = "qq--complete-book-12345--1"
    rows = {"manga_views": [{"manga_slug": slug, "views": 9}],
            "chapter_first_seen": [{"chapter_id": chapter, "first_seen_at": "2026-10-01T00:00:00Z"}],
            "chapter_uploads": [{"chapter_number": "1", "published_at": "2026-10-02T00:00:00Z"}]}
    class DB:
        def table(self, name):
            class Query:
                def __getattr__(self, method):
                    if method == "execute":
                        def execute():
                            if name == "manga_uploads": return SimpleNamespace(data=None)
                            arrive(name)
                            assert gate.wait(3), "All metadata reads must start before any finishes"
                            return SimpleNamespace(data=rows[name])
                        return execute
                    return lambda *args, **kwargs: self
            return Query()
    async def overrides(*args):
        arrive("overrides")
        assert await asyncio.to_thread(gate.wait, 3)
        return {slug: {"is_featured": True, "admin_notes": "Keep this field"}}
    monkeypatch.setattr(manga, "_get_hidden_slugs", AsyncMock(return_value={}))
    monkeypatch.setattr(manga, "_fetch_override_rows_by_slugs", overrides)
    async def source(identifier):
        assert identifier == slug
        arrive("source")
        assert await asyncio.to_thread(gate.wait, 3)
        return {"data": {"item": {
            "source": "truyenqq", "slug": slug, "name": "Complete book", "content": "Full description",
            "chapters": [{"server_name": "QQ", "server_data": [{"chapter_name": "1",
                "chapter_api_data": "/api/manga/chapter/" + chapter}]}]}}}
    monkeypatch.setattr(qq, "get_manga_detail", source)
    result = asyncio.run(manga.manga_detail(slug, db=DB()))["data"]["item"]
    assert started == {"source", "manga_views", "chapter_first_seen", "chapter_uploads", "overrides"}
    assert result["view_count"] == 9 and result["is_featured"] is True
    assert result["admin_notes"] == "Keep this field" and result["content"] == "Full description"
    ch = result["chapters"][0]["server_data"][0]
    assert ch["first_seen_at"] == "2026-10-01T00:00:00Z"
    assert ch["local_published_at"] == result["local_last_published_at"] == "2026-10-02T00:00:00Z"


def test_repeat_qq_detail_reuses_only_verified_dates_and_rechecks_new_chapters(monkeypatch):
    slug = 'reader-book-1234'
    ids = [f'qq--{slug}--{n}' for n in (1, 2)]
    db = object()
    reads = AsyncMock(side_effect=[{ids[0]: 'first'}, None, {ids[0]: 'first', ids[1]: 'second'}])
    access = AsyncMock(return_value={})
    monkeypatch.setattr(manga, '_get_hidden_slugs', access)
    monkeypatch.setattr(manga, '_detail_upload', AsyncMock(return_value=None))
    monkeypatch.setattr(manga, '_detail_stat', AsyncMock(return_value=None))
    monkeypatch.setattr(manga, '_read_first_seen', reads)
    monkeypatch.setattr(manga, 'get_supabase', Mock(side_effect=AssertionError('unverified write')))
    monkeypatch.setattr(manga, '_first_seen_dates', manga.OrderedDict())
    count = 1

    async def source(*args):
        item = {'chapters': [{'server_data': [
            {'chapter_api_data': '/api/manga/chapter/' + cid} for cid in ids[:count]
        ]}]}
        return item, item

    monkeypatch.setattr(manga, '_qq_detail_with_metadata', source)

    async def detail():
        result = await manga.manga_detail(slug, db)
        return [row.get('first_seen_at') for row in result['chapters'][0]['server_data']]

    for _ in range(2):
        assert asyncio.run(detail()) == ['first']
    assert reads.await_count == 1
    assert manga._recent_first_seen(object(), slug) is None
    count = 2
    assert asyncio.run(detail()) == [None, None]
    assert asyncio.run(detail()) == ['first', 'second']
    assert asyncio.run(detail()) == ['first', 'second']
    assert reads.await_count == 3
    assert access.await_count == 5
    manga.get_supabase.assert_not_called()
    monkeypatch.setattr(manga.time, 'monotonic', lambda: float('inf'))
    assert manga._recent_first_seen(db, slug) is None


@pytest.mark.parametrize("generic_route", [True, False])
def test_mangadex_detail_overlaps_source_views_and_overrides(monkeypatch, generic_route):
    gate = threading.Barrier(3, timeout=3)
    db = object()
    aliases = [ID, f"mdx-{ID}"]

    async def source(**options):
        assert options["manga_id"] == ID
        assert options["max_chapters"] == (None if generic_route else 100)
        if not generic_route:
            assert options["translated_language"] == "vi" and options["scanlation_group_id"] == "group"
        await asyncio.to_thread(gate.wait)
        return {"manga": {"chapters": [{"id": "example"}]}}

    def views(client, keys):
        assert client is db and keys == aliases
        gate.wait()
        return 81

    async def overrides(client, keys):
        assert client is db and keys == aliases
        await asyncio.to_thread(gate.wait)
        return {ID: {"is_featured": True}}

    monkeypatch.setattr(manga, "_get_hidden_slugs", AsyncMock(return_value={}))
    monkeypatch.setattr(manga, "_detail_upload", AsyncMock(return_value=None))
    monkeypatch.setattr(manga.mangadex_service, "get_manga_detail", source)
    monkeypatch.setattr(manga, "_sum_manga_views", views)
    monkeypatch.setattr(manga, "_fetch_override_rows_by_slugs", overrides)
    request = manga.manga_detail(ID, db) if generic_route else manga.mangadex_detail(ID, "100", "vi", "group", db)
    result = asyncio.run(request)["manga"]
    assert result["slug"] == ID and result["chapters"] == [{"id": "example"}]
    assert result["local_view_count"] == result["views"] == result["view_count"] == 81
    assert result["is_featured"]


def test_slow_public_metadata_does_not_hold_chapters_or_trigger_false_backfill(monkeypatch):
    gate = threading.Event()
    slug = "catalog-title-12345"
    class DB:
        def table(self, name):
            class Query:
                def __getattr__(self, attr):
                    return lambda *args, **kwargs: self

                def execute(self):
                    gate.wait(2)
                    return SimpleNamespace(data=[])
            return Query()

    def slow_views(*args):
        gate.wait(2)
        return 7

    monkeypatch.setattr(manga, "_DETAIL_METADATA_WAIT", 0.04)
    monkeypatch.setattr(manga, "_get_hidden_slugs", AsyncMock(return_value={}))
    monkeypatch.setattr(manga, "_detail_upload", AsyncMock(return_value=None))
    monkeypatch.setattr(manga, "_fetch_override_rows_by_slugs", AsyncMock(return_value={}))
    monkeypatch.setattr(manga, "_sum_manga_views", slow_views)
    monkeypatch.setattr(manga, "get_supabase", Mock(side_effect=AssertionError("unverified first-seen write")))
    monkeypatch.setattr(qq, "get_manga_detail", AsyncMock(return_value={"data": {"item": {
        "slug": slug, "source": "truyenqq", "chapters": [{"server_data": [{"chapter_name": "1",
            "chapter_api_data": "/api/manga/chapter/qq--catalog-title-12345--1"}]}]}}}))
    monkeypatch.setattr(manga.mangadex_service, "get_manga_detail",
                        AsyncMock(return_value={"manga": {"chapters": [{"id": "example"}]}}))

    async def run():
        db = DB()
        try:
            qq_result, md_result = await asyncio.wait_for(asyncio.gather(
                manga.manga_detail(slug, db), manga.mangadex_detail(ID, "100", "vi", "", db)), 1)
            assert md_result["manga"]["chapters"] == [{"id": "example"}]
            chapter = qq_result["data"]["item"]["chapters"][0]["server_data"][0]
            assert chapter["chapter_name"] == "1" and "first_seen_at" not in chapter
            manga.get_supabase.assert_not_called()
        finally:
            gate.set()

    asyncio.run(run())


def test_concurrent_detail_stats_share_one_read_per_public_client():
    async def run():
        db = object()
        loader = Mock(return_value=57)
        assert await asyncio.gather(*(manga._detail_stat(db, ("md-views", ID), loader) for _ in range(4))) == [57] * 4
        assert await manga._detail_stat(db, ("md-views", ID), loader) == 57
        loader.assert_called_once()
        assert await manga._detail_stat(object(), ("md-views", ID), lambda: 19) == 19
        from fastapi_app.services import public_reads
        key = ("first-seen", ID)
        assert await manga._detail_stat(db, key, lambda: [1], ttl=0) == [1]
        assert ("detail-stat", db, key) not in public_reads._values
        assert await manga._detail_stat(db, key, lambda: [1, 2], ttl=0) == [1, 2]
    asyncio.run(run())
