import asyncio
import threading
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar

from fastapi_app.services.catalog_io import run_catalog_io
from fastapi_app.services import mixed_browse, truyenqq_service
from fastapi_app.services.mixed_catalog_store import CatalogStore


def test_cold_catalog_selection_uses_a_covering_index_without_reading_each_payload(monkeypatch, tmp_path):
    store = CatalogStore(tmp_path / "catalog.sqlite3")
    store.replace_source("truyenqq", [{"id": "book", "title": "Book", "raw": {"description": "x" * 20000}}], "qq")
    store.replace_source("mangadex", [], "mdx")
    statements = []
    connection = store.page_connection

    @contextmanager
    def trace():
        with connection() as db:
            db.set_trace_callback(statements.append)
            yield db

    monkeypatch.setattr(store, "page_connection", trace)
    for keyword in ("", "book"):
        assert len(store.page(keyword=keyword)["items"]) == 1
    inserts = [query for query in statements if query.startswith("INSERT INTO selected SELECT")]
    assert len(inserts) == 2
    with store.connection() as db:
        for query in inserts:
            plan = " ".join(row["detail"] for row in db.execute("EXPLAIN QUERY PLAN " + query))
            assert "COVERING INDEX card_browse" in plan


def test_catalog_reads_do_not_wait_for_a_blocked_background_executor(monkeypatch, tmp_path):
    target = CatalogStore(tmp_path / "catalog.sqlite3")
    target.replace_source("truyenqq", [{"id": "qq-1", "title": "QQ", "raw": {}}], "qq")
    target.replace_source("mangadex", [{"id": "mdx-1", "title": "MDX", "raw": {}}], "mdx")
    target.replace_statistics([], "known-empty")
    monkeypatch.setattr(mixed_browse, "store", lambda: target)
    monkeypatch.setattr(mixed_browse, "_next_stats", float("inf"))
    monkeypatch.setattr(mixed_browse, "_next_sync", float("inf"))
    monkeypatch.setattr(mixed_browse, "_refresh_qq_on_demand", lambda: None)
    monkeypatch.setattr(truyenqq_service, "_item", lambda raw, observed, cover_hints: {})
    monkeypatch.setattr(truyenqq_service, "_read_list_cache", lambda *args: ("v", {"data": {"items": ["cached"]}}))
    ready, release = threading.Event(), threading.Event()

    def background():
        ready.set()
        release.wait(3)

    async def scenario():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        blocked = loop.run_in_executor(None, background)
        ready.wait(1)
        try:
            result, qq = await asyncio.wait_for(asyncio.gather(
                mixed_browse.page(db=None, hidden={}, sort="popular"),
                truyenqq_service.get_list(),
            ), 1)
            assert len(result["data"]["items"]) == 2
            assert qq["data"]["items"] == ["cached"]
        finally:
            release.set()
            await blocked

    asyncio.run(scenario())


def test_catalog_io_preserves_each_callers_context_and_propagates_errors():
    import pytest
    marker = ContextVar("reader", default=None)

    async def read(value):
        token = marker.set(value)
        try:
            return await run_catalog_io(lambda *, suffix: marker.get() + suffix, suffix="-ok")
        finally:
            marker.reset(token)

    async def scenario():
        assert await asyncio.gather(read("one"), read("two")) == ["one-ok", "two-ok"]
        with pytest.raises(ValueError, match="invalid"):
            await run_catalog_io(lambda: (_ for _ in ()).throw(ValueError("invalid")))

    asyncio.run(scenario())
