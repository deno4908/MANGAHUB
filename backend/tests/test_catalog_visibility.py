import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from fastapi_app.routers import manga
from fastapi_app.services import catalog_visibility as visibility, card_metadata, truyenqq_service as qq


@pytest.fixture
def memory(monkeypatch):
    values = {}
    monkeypatch.setattr(visibility.cache, "get", values.get)
    monkeypatch.setattr(visibility.cache, "get_many", lambda keys: {key: values.get(key) for key in keys})
    monkeypatch.setattr(visibility.cache, "set_many", lambda entries, **kw: values.update(entries))
    return values


def test_only_confirmed_legacy_misses_are_hidden_and_a_native_match_restores_them(memory):
    missing, matched, pending = "old-unmatched", "old-matched", "old-pending"
    visibility.remember_matches({missing: None, matched: {"title": "Matched"}})
    assert visibility.unmatched([missing, matched, pending, "book-123"]) == {missing}
    rows = [{"slug": slug, "title": "Title", "views": 83} for slug in [missing, matched, pending]]
    assert [row["slug"] for row in manga._filter_trending_items(rows)] == [matched, pending]
    assert rows[0]["views"] == 83
    qq._item({"id": "123", "url": "https://truyenqqko.com/truyen-tranh/old-unmatched-123", "title": "Recovered"})
    assert visibility.unmatched([missing]) == set()
    assert manga._filter_trending_items(rows)[0]["views"] == 83


def test_transport_errors_never_mark_a_title_as_missing(memory, monkeypatch):
    async def check():
        for status in (502, 503):
            monkeypatch.setattr(qq, "run_live", AsyncMock(side_effect=HTTPException(status, "Source unavailable")))
            found = await card_metadata.get_many(["old-transient"])
            visibility.remember_matches(found)
            assert "old-transient" not in found
            assert visibility.unmatched(["old-transient"]) == set()
        monkeypatch.setattr(qq, "run_live", AsyncMock(side_effect=HTTPException(404, "Missing")))
        found = await card_metadata.get_many(["old-missing"])
        visibility.remember_matches(found)
        assert found == {"old-missing": None}
        assert visibility.unmatched(["old-missing"]) == {"old-missing"}
        source = AsyncMock(side_effect=AssertionError("Known missing titles must not crawl again"))
        monkeypatch.setattr(qq, "run_live", source)
        assert await card_metadata.get_many(["old-missing"]) == {"old-missing": None}
        source.assert_not_awaited()
    asyncio.run(check())


class UploadDB:
    def __init__(self, rows):
        self.rows = rows
    def table(self, name):
        assert name == "manga_uploads"
        return self
    def select(self, fields):
        return self
    def in_(self, field, identifiers):
        return self
    def eq(self, field, value):
        assert (field, value) == ("status", "published")
        return self
    def execute(self):
        return SimpleNamespace(data=self.rows)


def test_local_publications_are_preserved_without_external_requests(memory, monkeypatch):
    from fastapi_app.services import public_reads
    public_reads._values.clear()
    db = UploadDB([{"manga_slug": "own-local-book", "title": "Own book", "genres": []}])
    source = AsyncMock(side_effect=AssertionError("Do not search QQ for a local upload"))
    monkeypatch.setattr(card_metadata, "get_many", source)
    monkeypatch.setattr(manga, "_get_hidden_slugs", AsyncMock(return_value={}))
    async def check():
        result = await manga.card_metadata_batch(manga.CardMetadataRequest(identifiers=["own-local-book"]), db)
        assert result["items"]["own-local-book"]["source"] == "uploaded"
        assert visibility.unmatched(["own-local-book"]) == set()
    # get_many([]) is intentionally harmless; assert only that no local ID is passed.
    source.side_effect = None
    source.return_value = {}
    asyncio.run(check())
    source.assert_awaited_once_with([])


def test_database_failure_keeps_sync_state_unknown(memory):
    from fastapi_app.services import public_reads
    public_reads._values.clear()
    async def check():
        with pytest.raises(HTTPException) as exc:
            await visibility.published_uploads(object(), ["local-or-legacy"])
        assert exc.value.status_code == 503
        assert visibility.unmatched(["local-or-legacy"]) == set()
    asyncio.run(check())


def test_metadata_and_chapter_subsets_reuse_only_fresh_verified_publications(monkeypatch):
    from fastapi_app.services import public_reads
    from unittest.mock import Mock
    public_reads._values.clear()
    db = UploadDB([{"manga_slug": "own", "title": "Local", "genres": ["Drama"]}])
    db.execute = Mock(wraps=db.execute)
    async def check():
        full = await visibility.published_uploads(db, ["own", "one", "two"])
        full["own"]["genres"].clear()
        subset = await visibility.published_uploads(db, ["own", "one"])
        assert subset["own"]["genres"] == ["Drama"] and "one" not in subset
        assert await visibility.published_uploads(db, ["two"]) == {}
        db.execute.assert_called_once()
        other = UploadDB([])
        assert await visibility.published_uploads(other, ["one", "own"]) == {}
        monkeypatch.setitem(visibility._publications, "two", (db, 0, None))
        await visibility.published_uploads(db, ["two"])
        assert db.execute.call_count == 2
    asyncio.run(check())


class CountedCatalog:
    def __init__(self, rows):
        self.rows = rows
        self.reads = []
        self.fail = False

    def table(self, name):
        db = self

        class Query:
            limit_value = None
            keys = None

            def select(self, fields, count=None):
                self.count = count
                return self

            def eq(self, field, value):
                assert name == "manga_uploads" and (field, value) == ("status", "published")
                self.published = True
                return self

            def limit(self, size):
                self.limit_value = size
                return self

            def in_(self, field, keys):
                self.keys = keys
                return self

            def execute(self):
                assert name != "manga_uploads" or self.published
                db.reads.append((name, self.count, self.limit_value))
                if db.fail:
                    raise RuntimeError("temporary outage")
                rows = [r for r in db.rows if self.keys is None or r["manga_slug"] in self.keys]
                return SimpleNamespace(data=rows[:self.limit_value], count=len(rows))
        return Query()


def test_qq_metadata_warmup_joins_the_same_override_read():
    db = CountedCatalog([{"manga_slug": "local", "is_featured": True}])
    async def check():
        warm = manga._prepare_card_overrides(db)
        result = await manga._fetch_override_rows_by_slugs(db, ["local"])
        await warm
        assert result["local"]["is_featured"]
        assert db.reads == [("manga_overrides", "exact", 128)]
    asyncio.run(check())


def test_disjoint_groups_share_complete_catalog_and_return_only_requested_rows():
    db = CountedCatalog([{"manga_slug": "local", "genres": ["Drama"]}])
    async def check():
        local, other = await asyncio.gather(visibility.published_uploads(db, ["local"]),
                                            visibility.published_uploads(db, ["other"]))
        assert other == {}
        local["local"]["genres"].clear()
        assert (await visibility.published_uploads(db, ["local"]))["local"]["genres"] == ["Drama"]
        assert db.reads == [("manga_uploads", "exact", 128)]
        assert await manga._fetch_override_rows_by_slugs(db, ["other"]) == {}
        assert list(await manga._fetch_override_rows_by_slugs(db, ["local"])) == ["local"]
        assert len(db.reads) == 2
    asyncio.run(check())


def test_cold_details_and_cards_share_one_verified_read():
    db = CountedCatalog([])
    async def check():
        assert await asyncio.gather(manga._detail_upload(db, "foo-12"),
                                    manga._detail_upload(db, "bar-34"),
                                    visibility.published_uploads(db, ["other"])) == [None, None, {}]
        assert db.reads == [("manga_uploads", "exact", 128)]
    asyncio.run(check())


def test_truncated_snapshot_uses_filtered_queries_for_both_catalogs():
    db = CountedCatalog([{"manga_slug": f"book-{n}"} for n in range(130)])
    async def check():
        assert "book-129" in await visibility.published_uploads(db, ["book-129"])
        assert not visibility.known_external_title(db, "book-129")
        assert "book-129" in await manga._fetch_override_rows_by_slugs(db, ["book-129"])
        assert len(db.reads) == 4
    asyncio.run(check())


def test_failed_refresh_does_not_reuse_expired_absence_or_cache_failure(monkeypatch):
    from fastapi_app.services import public_reads
    db = CountedCatalog([])
    async def check():
        assert await visibility.published_uploads(db, ["qq"]) == {}
        key = next(k for k in public_reads._values if k[:2] == ("small-catalog", db))
        monkeypatch.setitem(public_reads._values, key, (0, {}))
        assert not visibility.known_external_title(db, "qq")
        db.fail = True
        with pytest.raises(HTTPException) as exc:
            await visibility.published_uploads(db, ["qq"])
        assert exc.value.status_code == 503
        db.fail = False
        db.rows.append({"manga_slug": "qq"})
        assert "qq" in await visibility.published_uploads(db, ["qq"])
    asyncio.run(check())


def test_detail_skips_only_fresh_complete_publication_misses(monkeypatch):
    db = CountedCatalog([{"manga_slug": "local"}])
    query = []
    async def check():
        assert not visibility.known_external_title(db, "remote")
        await visibility.published_uploads(db, ["local"])
        assert not visibility.known_external_title(CountedCatalog([]), "remote")
        monkeypatch.setattr(manga, "_safe_query", lambda fn: query.append(fn) or "full read")
        assert await manga._detail_upload(db, "remote") is None
        assert await manga._detail_upload(db, "local") == "full read"
        assert len(query) == 1
    asyncio.run(check())


def test_top_ratings_hide_unmatched_books_without_deleting_scores(memory):
    from fastapi_app.routers.ratings import get_top_rated_manga
    rows = [{"user_id": "reader", "manga_slug": slug, "score": 5, "updated_at": "2026-10-21"}
            for slug in ["old-missing", "old-matched"]]
    class RatingsDB:
        def table(self, name):
            assert name == "ratings"
            return self
        def select(self, *args):
            return self
        def order(self, *args, **kwargs):
            return self
        def limit(self, *args):
            return self
        def execute(self):
            return SimpleNamespace(data=rows)
    visibility.remember_matches({"old-missing": None})
    result = asyncio.run(get_top_rated_manga(limit=24, db=RatingsDB()))
    assert [item["manga_slug"] for item in result["items"]] == ["old-matched"]
    assert result["items"][0]["average"] == 5
    assert len(rows) == 2 and rows[0]["score"] == 5
