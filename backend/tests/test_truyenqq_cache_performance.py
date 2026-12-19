import asyncio
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock

import pytest

from fastapi_app.services import truyenqq_service as qq
from test_catalog_updates import Cache


def test_reader_manifest_does_not_queue_behind_catalog_io(monkeypatch):
    manifest = {'images': [{'url': 'page.jpg'}], 'url': 'chapter'}
    monkeypatch.setattr(qq, '_json_cached', lambda key: manifest)

    async def run():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        release = threading.Event()
        busy = loop.run_in_executor(None, release.wait, 3)
        try:
            result = await asyncio.wait_for(qq.get_chapter_manifest('book-123', '4'), .5)
            assert result == manifest
            assert not busy.done()
        finally:
            release.set()
            await busy
    asyncio.run(run())


class CountedCache(Cache):
    def __init__(self):
        super().__init__()
        self.calls = []
        self.owner = threading.get_ident()

    def get(self, key):
        assert threading.get_ident() != self.owner
        self.calls.append(('get', key))
        return self.values.get(key)

    def get_many(self, keys):
        assert threading.get_ident() != self.owner
        self.calls.append(('get_many', list(keys)))
        return {key: self.values.get(key) for key in keys}

    def set_many(self, values, ttl=300):
        assert threading.get_ident() != self.owner
        self.calls.append(('set_many', list(values)))
        self.values.update(values)


def source_page():
    return {'items': [{'id': '123', 'url': 'https://truyenqqko.com/truyen-tranh/canonical-123',
        'title': 'Canonical title', 'status': 'completed', 'genres': ['Action'],
        'cover_urls': ['https://images.example/cover.jpg'],
        'latest_chapter': {'number': '4', 'title': 'Chapter 4'}}],
        'page': 3, 'total_pages': 8, 'fetched_at': '2026-11-02T00:00:00+00:00'}


def test_unfiltered_latest_browse_and_home_share_the_official_listing(stored, monkeypatch):
    async def run():
        # Browse must not retain its own advanced-search snapshot after Home
        # has already fetched the official newest-chapter collection.
        home = await qq.get_list(page=1)
        browse = await qq.get_filtered(page=1, genres=[], status=None, sort='updated_desc', overlay_latest=False)
        assert browse['data']['items'] == home['data']['items']
        qq.run_live.assert_awaited_once_with('collection', 'latest', 1)
        page_two = await qq.get_filtered(page=2, genres=(), status='', sort='updated_desc', overlay_latest=False)
        assert page_two['data']['items']
        assert qq.run_live.await_count == 2
        assert qq.run_live.call_args.args == ('collection', 'latest', 2)
    asyncio.run(run())


@pytest.mark.parametrize('options', [
    {'genres': ['action'], 'sort': 'updated_desc', 'status': None},
    {'genres': [], 'sort': 'updated_desc', 'status': 'completed'},
    {'genres': [], 'sort': 'views_desc', 'status': None},
])
def test_filtered_and_popular_browse_keep_the_source_filter_endpoint(stored, options):
    asyncio.run(qq.get_filtered(page=2, overlay_latest=False, **options))
    qq.run_live.assert_awaited_once_with('discover', page=2, **options)


@pytest.fixture
def stored(monkeypatch):
    store = CountedCache()
    monkeypatch.setattr(qq, 'cache', store)
    monkeypatch.setattr(qq, '_catalog_jobs', {})
    monkeypatch.setattr(qq, 'run_live', AsyncMock(return_value=source_page()))
    return store


def test_cached_list_uses_one_batch_read_without_dropping_any_metadata(stored):
    async def run():
        expected = await qq.get_list(page=3)
        stored.calls.clear()
        result = await qq.get_list(page=3)
        assert result == expected
        assert [kind for kind, _ in stored.calls] == ['get_many']
        assert qq.run_live.await_count == 1
        result['data']['items'][0]['name'] = 'A caller changed its copy'
        assert (await qq.get_list(page=3)) == expected
        assert expected['data']['params']['pagination']['totalPages'] == 8
        assert expected['data']['items'][0]['category'] == [{'name': 'Action', 'slug': 'action'}]
    asyncio.run(run())


def test_filtered_cache_batches_latest_chapters_without_changing_genre_status_page_or_sort(stored):
    async def run():
        options = dict(genres=['action'], page=3, status='completed', sort='views_desc')
        first = await qq.get_filtered(**options)
        latest = json.loads(json.dumps(first))
        latest['data']['items'][0]['chaptersLatest'][0]['chapter_name'] = '99'
        stored.values['truyenqq:list:truyen-moi:1'] = json.dumps(latest)
        stored.calls.clear()
        result = await qq.get_filtered(**options)
        assert [kind for kind, _ in stored.calls] == ['get_many']
        assert len(stored.calls[0][1]) == 2
        assert result['data']['items'][0]['chaptersLatest'][0]['chapter_name'] == '99'
        assert result['data']['items'][0]['category'] == first['data']['items'][0]['category']
        assert result['data']['params'] == first['data']['params']
        qq.run_live.assert_awaited_once_with('discover', **options)
    asyncio.run(run())


def test_new_source_revision_rejects_old_fast_cache_and_preserves_published_chapters(stored):
    async def run():
        first = await qq.get_list()
        latest = json.loads(json.dumps(first))
        latest['data']['items'][0]['chaptersLatest'][0]['chapter_name'] = '99'
        stored.values['catalog:source-version:truyenqq'] = 'new-event'
        stored.values['truyenqq:list:truyen-moi:1'] = json.dumps(latest)
        assert (await qq.get_list())['data']['items'][0]['chaptersLatest'][0]['chapter_name'] == '99'
        # A slower reader from before the event must not clobber either alias.
        await asyncio.to_thread(qq.remember_list, 'truyen-moi', 1, first, revision='')
        assert (await qq.get_list())['data']['items'][0]['chaptersLatest'][0]['chapter_name'] == '99'
        assert json.loads(stored.values['truyenqq:list:truyen-moi:1']) == latest
    asyncio.run(run())


def test_parallel_cold_list_requests_share_source_work_and_publish_once(stored, monkeypatch):
    async def run():
        started, finish = asyncio.Event(), asyncio.Event()
        async def source(*args, **kwargs):
            started.set()
            await finish.wait()
            return source_page()
        monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=source))
        tasks = [asyncio.create_task(qq.get_list(page=3)) for _ in range(8)]
        await asyncio.wait_for(started.wait(), 1)
        finish.set()
        results = await asyncio.gather(*tasks)
        assert all(result == results[0] for result in results)
        assert qq.run_live.await_count == 1
        writes = [keys for kind, keys in stored.calls if kind == 'set_many'
                  and any(key.startswith('truyenqq:live-list:v2:') for key in keys)]
        assert len(writes) == 1
    asyncio.run(run())


def test_cold_filter_adopts_a_chapter_published_during_source_fetch(stored, monkeypatch):
    async def run():
        started, finish = asyncio.Event(), asyncio.Event()
        async def source(*args, **kwargs):
            started.set()
            await finish.wait()
            return source_page()
        monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=source))
        task = asyncio.create_task(qq.get_filtered(page=3))
        await asyncio.wait_for(started.wait(), 1)
        stored.values['truyenqq:list:truyen-moi:1'] = json.dumps({'data': {'items': [{
            'slug': 'canonical-123', 'chaptersLatest': [{'chapter_name': '99'}]}]}})
        finish.set()
        assert (await task)['data']['items'][0]['chaptersLatest'][0]['chapter_name'] == '99'
    asyncio.run(run())


def test_cached_genres_do_not_block_the_event_loop(stored):
    expected = {'data': {'items': [{'name': 'Action', 'slug': 'action'}]}}
    stored.values['truyenqq:genres:v1'] = json.dumps(expected)
    assert asyncio.run(qq.get_categories()) == expected
    qq.run_live.assert_not_awaited()


def test_verified_genres_remain_available_and_share_one_background_refresh(stored, monkeypatch):
    expected = {'status': 'success', 'data': {'items': [{'name': 'Action', 'slug': 'action'}]}}
    stored.values['truyenqq:genres:last-good:v1'] = json.dumps(expected)
    started, release = asyncio.Event(), asyncio.Event()
    async def unavailable(*args):
        started.set()
        await release.wait()
        raise RuntimeError('source temporarily unavailable')
    monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=unavailable))
    async def run():
        first = await qq.get_categories()
        await asyncio.wait_for(started.wait(), .5)
        second = await qq.get_categories()
        assert first == second == expected and first is not second
        assert qq.run_live.await_count == 1
        release.set()
        await asyncio.gather(*list(qq._catalog_jobs.values()))
        assert await qq.get_categories() == expected
        assert qq.run_live.await_count == 1
    asyncio.run(run())


def test_qq_menu_recovers_only_qq_tags_from_published_index(stored, monkeypatch, tmp_path):
    from fastapi_app.services import mixed_browse
    catalog = mixed_browse.CatalogStore(tmp_path / 'source.sqlite3')
    monkeypatch.setattr(mixed_browse, 'store', lambda: catalog)
    def card(mid, genre):
        return {'id': mid, 'title': mid, 'tags': [genre], 'raw': {'genres': [genre]}}
    catalog.replace_source('mangadex', [card('md', 'Villainess')], 'one')
    assert qq._indexed_categories() is None
    catalog.replace_source('truyenqq', [card('a', 'Action'), card('b', 'Action'),
                                      card('c', 'Truyện Màu')], 'two')
    monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=RuntimeError('unavailable')))
    async def run():
        first = await qq.get_categories()
        await asyncio.gather(*list(qq._catalog_jobs.values()))
        assert [i['slug'] for i in first['data']['items']] == ['action', 'truyen-mau']
        assert first == await qq.get_categories()
        assert qq.run_live.await_count == 1
    asyncio.run(run())


def test_empty_source_genres_never_replace_a_verified_filter_list(stored, monkeypatch):
    monkeypatch.setattr(qq, '_indexed_categories', lambda: None)
    from fastapi import HTTPException
    monkeypatch.setattr(qq, 'run_live', AsyncMock(return_value=[]))
    with pytest.raises(HTTPException):
        asyncio.run(qq.get_categories())
    assert 'truyenqq:genres:v1' not in stored.values
    assert 'truyenqq:genres:last-good:v1' not in stored.values


def test_verified_catalog_survives_a_temporary_source_denial_without_another_foreground_wait(stored, monkeypatch):
    async def run():
        first = await qq.get_filtered(page=3, overlay_latest=False)
        key = next(key for key in stored.values if key.startswith('truyenqq:page-snapshot:'))
        snapshot = json.loads(stored.values[key])
        snapshot['fresh_until'] = 0
        stored.values[key] = json.dumps(snapshot)
        failure = AsyncMock(side_effect=RuntimeError('temporary source denial'))
        monkeypatch.setattr(qq, 'run_live', failure)
        second = await qq.get_filtered(page=3, overlay_latest=False)
        assert second == first
        jobs = list(qq._catalog_jobs.values())
        if jobs:
            await asyncio.gather(*jobs, return_exceptions=True)
        assert await qq.get_filtered(page=3, overlay_latest=False) == first
        failure.assert_awaited_once()
        assert qq.CATALOG_LAST_GOOD_SECONDS == 7 * 86400
    asyncio.run(run())


def test_stale_success_keeps_source_recovery_hints_for_each_reader(stored, monkeypatch):
    from fastapi import HTTPException
    from fastapi_app.services import truyenqq_recovery as recovery
    hints = {'X-TruyenQQ-Error': 'http-403', 'X-TruyenQQ-Source-Path': '/tim-kiem-nang-cao/trang-3?sort=2',
             'X-TruyenQQ-Recovery': '1', 'Authorization': 'must-not-be-retained'}
    async def run():
        first = await qq.get_filtered(page=3, overlay_latest=False)
        key = next(key for key in stored.values if key.startswith('truyenqq:page-snapshot:'))
        snapshot = json.loads(stored.values[key])
        snapshot['fresh_until'] = 0
        stored.values[key] = json.dumps(snapshot)
        failed = AsyncMock(side_effect=HTTPException(503, 'Source blocked', headers=hints))
        monkeypatch.setattr(qq, 'run_live', failed)
        assert await qq.get_filtered(page=3, overlay_latest=False) == first
        await asyncio.gather(*list(qq._catalog_jobs.values()), return_exceptions=True)
        async def read():
            collected = {}
            token = recovery.response_hints.set(collected)
            try:
                value = await qq.get_filtered(page=3, overlay_latest=False)
                assert value['data']['items'] == first['data']['items']
                assert collected['X-TruyenQQ-Source-Path'] == hints['X-TruyenQQ-Source-Path']
                assert 'Authorization' not in collected
                return collected
            finally:
                recovery.response_hints.reset(token)
        results = await asyncio.gather(*(read() for _ in range(4)))
        assert all(value == results[0] and value is not results[0] for value in results[1:])
        failed.assert_awaited_once()  # Cache-only readers do not call the Worker again.
    asyncio.run(run())


@pytest.mark.parametrize('old_failed', [True, False])
def test_signed_retry_refreshes_stale_catalog_without_joining_old_job_or_rolling_back(stored, monkeypatch, old_failed):
    from fastapi_app.services import truyenqq_recovery as recovery
    async def run():
        raw = source_page()
        raw['source_url'] = 'https://truyenqqko.com/tim-kiem-nang-cao/trang-3?sort=2'
        qq.run_live.return_value = raw
        await qq.get_filtered(page=3, overlay_latest=False)
        key = next(key for key in stored.values if key.startswith('truyenqq:page-snapshot:'))
        original = json.loads(stored.values[key])
        stored.values[key] = json.dumps({**original, 'fresh_until': 0})
        started, release = asyncio.Event(), asyncio.Event()
        async def source(*args, **kwargs):
            if recovery.recovered_source.get():
                new = json.loads(json.dumps(raw))
                new['items'][0]['latest_chapter']['number'] = '5'
                return new
            started.set()
            await release.wait()
            if old_failed:
                raise RuntimeError('Old refresh finished later')
            return raw
        monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=source))
        await qq.get_filtered(page=3, overlay_latest=False)
        await asyncio.wait_for(started.wait(), .5)
        old_jobs = list(qq._catalog_jobs.values())
        token = recovery.recovered_source.set({'path': '/tim-kiem-nang-cao/trang-3?sort=2', 'sha256': 'fixture'})
        try:
            current = await asyncio.wait_for(qq.get_filtered(page=3, overlay_latest=False), .5)
            assert current['data']['items'][0]['chaptersLatest'][0]['chapter_name'] == '5'
        finally:
            recovery.recovered_source.reset(token)
            release.set()
            await asyncio.gather(*old_jobs, return_exceptions=True)
        assert (await qq.get_filtered(page=3, overlay_latest=False)) == current
        assert not json.loads(stored.values[key]).get('source_failure')
    asyncio.run(run())


def test_recovered_detail_bypasses_retry_cooldown_and_preserves_legacy_identity(stored, monkeypatch):
    from fastapi_app.services import truyenqq_recovery as recovery
    stale = {'status': 'success', 'data': {'item': {'source': 'truyenqq', 'slug': 'canonical-123',
             'id': 'canonical-123', 'name': 'Canonical', 'chapters': [], 'chaptersLatest': []}}}
    hints = {'X-TruyenQQ-Error': 'http-403', 'X-TruyenQQ-Source-Path': '/truyen-tranh/canonical-123'}
    stored.values['truyenqq:detail-last-good:canonical-123'] = json.dumps(stale)
    stored.values['truyenqq:detail-refresh:canonical-123:0'] = json.dumps(hints)
    stored.values['catalog:card-metadata:v1:canonical'] = json.dumps({'source': 'truyenqq', 'slug': 'canonical-123'})
    async def run():
        collected = {}
        ctx = recovery.response_hints.set(collected)
        try:
            assert (await qq.get_manga_detail('canonical-123'))['data']['item']['chapters'] == []
            assert collected == hints
        finally:
            recovery.response_hints.reset(ctx)
        comic = {**source_page()['items'][0], 'chapters': [{'number': '5', 'title': 'Chapter 5'}]}
        monkeypatch.setattr(qq, 'run_live', AsyncMock(return_value=comic))
        token = recovery.recovered_source.set({'path': '/truyen-tranh/canonical-123', 'sha256': 'fixture'})
        try:
            current = await qq.get_manga_detail('canonical')
            assert current['data']['item']['slug'] == 'canonical'
            assert current['data']['item']['source_slug'] == 'canonical-123'
            assert current['data']['item']['chaptersLatest'][0]['chapter_name'] == '5'
            assert 'source_stale' not in current['data']
            qq.run_live.assert_awaited_once_with('comic', 'canonical-123')
        finally:
            recovery.recovered_source.reset(token)
    asyncio.run(run())


def test_latest_overlay_never_reverts_a_newly_recovered_chapter(stored):
    async def run():
        newer = source_page()
        newer['items'][0]['latest_chapter']['number'] = '5'
        payload = await asyncio.to_thread(qq._page, newer)
        latest = await asyncio.to_thread(qq._page, source_page())
        assert qq._overlay_latest(payload, latest_payload=latest)['data']['items'][0]['chaptersLatest'][0]['chapter_name'] == '5'
    asyncio.run(run())


def test_denied_anonymous_warmup_cannot_postpone_a_readers_refresh_or_spend_browser_recovery_quota(stored, monkeypatch):
    from fastapi import HTTPException
    from fastapi_app.services import truyenqq_recovery as recovery
    async def run():
        original = await qq.get_filtered(page=3, overlay_latest=False)
        key = next(key for key in stored.values if key.startswith('truyenqq:page-snapshot:'))
        snapshot = json.loads(stored.values[key])
        snapshot['fresh_until'] = 0
        stored.values[key] = json.dumps(snapshot)
        hints = {'X-TruyenQQ-Error': 'http-403', 'X-TruyenQQ-Source-Path': '/tim-kiem-nang-cao/trang-3?sort=2',
                 'X-TruyenQQ-Transport': 'edge-gateway', 'X-TruyenQQ-Recovery': '1'}
        assert recovery.failure_hints(HTTPException(503, 'Anonymous relay denied', headers=hints)) == {}
        monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=HTTPException(503, 'Anonymous relay denied', headers=hints)))
        marker = qq.source_authorization.set(None)
        try:
            assert await qq.get_filtered(page=3, overlay_latest=False) == original
            await asyncio.gather(*list(qq._catalog_jobs.values()), return_exceptions=True)
            assert json.loads(stored.values[key]) == snapshot
            fresh = source_page()
            fresh['items'][0]['latest_chapter']['number'] = '5'
            source = AsyncMock(return_value=fresh)
            monkeypatch.setattr(qq, 'run_live', source)
            qq.source_authorization.set('Bearer approved-fixture')
            await qq.get_filtered(page=3, overlay_latest=False)
            await asyncio.gather(*list(qq._catalog_jobs.values()))
            assert (await qq.get_filtered(page=3, overlay_latest=False))['data']['items'][0]['chaptersLatest'][0]['chapter_name'] == '5'
            source.assert_awaited_once()
        finally:
            qq.source_authorization.reset(marker)
    asyncio.run(run())
