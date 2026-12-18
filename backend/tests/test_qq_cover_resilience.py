import asyncio
import hashlib
import json
import os
import threading
import time
from io import BytesIO
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock, Mock

from fastapi import HTTPException
from starlette.requests import Request

from fastapi_app.routers import truyenqq as routes
from fastapi_app.services import truyenqq_service as qq
from test_catalog_updates import Cache


SLUG = 'known-comic-123'
SOURCE = {'url': 'https://truyenqqko.com/truyen-tranh/' + SLUG,
          'cover_urls': ['https://images.example/cover.jpg']}


def request():
    return Request({'type': 'http', 'method': 'GET', 'path': '/api/manga/truyenqq/cover/' + SLUG,
                    'headers': [], 'query_string': b''})


def test_cover_source_survives_short_lived_card_metadata(monkeypatch):
    store = Cache()
    monkeypatch.setattr(qq, 'cache', store)
    qq._item({'id': '123', 'title': 'Known comic', **SOURCE})
    store.values.pop('truyenqq:cover-hint:' + SLUG)
    store.values.pop('truyenqq:cover-hint:known-comic')
    source = AsyncMock(side_effect=AssertionError('Known covers must not fetch source HTML'))
    monkeypatch.setattr(qq, 'run_live', source)
    assert asyncio.run(qq.get_cover_info(SLUG)) == SOURCE
    source.assert_not_awaited()


def test_saved_alias_uses_verified_native_source_and_rejects_other_identity(monkeypatch):
    store = Cache()
    store.values['catalog:card-metadata:v1:known-comic'] = json.dumps({
        'source': 'truyenqq', 'slug': SLUG, 'title': 'Known comic'})
    store.values['truyenqq:cover-source:v1:' + SLUG] = json.dumps(SOURCE)
    monkeypatch.setattr(qq, 'cache', store)
    monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=AssertionError('No source HTML expected')))
    assert asyncio.run(qq.get_cover_info('known-comic')) == SOURCE
    # A detail belonging to another book cannot provide this book's cover.
    store.values.clear()
    store.values['truyenqq:detail:' + SLUG] = json.dumps({'data': {'item': {
        'source': 'truyenqq', 'slug': 'different-comic-456', 'cover_original': SOURCE['cover_urls'][0]}}})
    assert qq._cached_cover_source(SLUG) == (None, SLUG)


def test_cached_native_detail_supplies_cover_without_html_lookup(monkeypatch):
    store = Cache()
    store.values['truyenqq:detail-last-good:' + SLUG] = json.dumps({'data': {'item': {
        'source': 'truyenqq', 'slug': SLUG, 'cover_original': SOURCE['cover_urls'][0]}}})
    monkeypatch.setattr(qq, 'cache', store)
    monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=AssertionError('No HTML expected')))
    assert asyncio.run(qq.get_cover_info(SLUG)) == SOURCE


def test_cached_cover_lookup_does_not_queue_behind_catalog_threads(monkeypatch):
    store = Cache()
    store.values['truyenqq:cover-source:v1:' + SLUG] = json.dumps(SOURCE)
    monkeypatch.setattr(qq, 'cache', store)
    async def run():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        entered, release = threading.Event(), threading.Event()
        def blocked():
            entered.set()
            release.wait(3)
        task = loop.run_in_executor(None, blocked)
        while not entered.is_set():
            await asyncio.sleep(0)
        try:
            assert await asyncio.wait_for(qq.get_cover_info(SLUG), .5) == SOURCE
            assert not task.done()
        finally:
            release.set()
            await task
    asyncio.run(run())


def test_cold_cover_remembers_source_without_changing_card_freshness(monkeypatch):
    store = Cache()
    monkeypatch.setattr(qq, 'cache', store)
    source = AsyncMock(return_value=SOURCE)
    monkeypatch.setattr(qq, 'run_live', source)
    assert asyncio.run(qq.get_cover_info(SLUG)) == SOURCE
    assert json.loads(store.values['truyenqq:cover-source:v1:' + SLUG]) == SOURCE
    assert 'truyenqq:cover-hint:' + SLUG not in store.values


def test_evicted_cover_hint_reuses_durable_catalog_without_source_or_worker_reads(tmp_path, monkeypatch):
    from fastapi_app.services import mixed_browse
    from fastapi_app.services.mixed_catalog_store import CatalogStore
    catalog = CatalogStore(tmp_path / 'catalog.sqlite3')
    catalog.replace_source('truyenqq', [{'id': SLUG, 'title': 'Known comic', 'raw': SOURCE}], 'prepared')
    monkeypatch.setattr(mixed_browse, 'store', lambda: catalog)
    redis = Cache()
    monkeypatch.setattr(qq, 'cache', redis)
    source = AsyncMock(side_effect=AssertionError('A verified indexed cover must not request HTML'))
    monkeypatch.setattr(qq, 'run_live', source)
    assert asyncio.run(qq.get_cover_info(SLUG)) == SOURCE
    assert json.loads(redis.values['truyenqq:cover-source:v1:' + SLUG]) == SOURCE
    # Redis can evict it again without losing the reference or rebuilding the index.
    redis.values.clear()
    assert asyncio.run(qq.get_cover_info(SLUG)) == SOURCE
    source.assert_not_awaited()


def test_verified_alias_can_use_index_but_unmatched_legacy_alias_cannot(tmp_path, monkeypatch):
    from fastapi_app.services import mixed_browse
    from fastapi_app.services.mixed_catalog_store import CatalogStore
    catalog = CatalogStore(tmp_path / 'catalog.sqlite3')
    catalog.replace_source('truyenqq', [{'id': SLUG, 'title': 'Known comic', 'raw': SOURCE}], 'prepared')
    monkeypatch.setattr(mixed_browse, 'store', lambda: catalog)
    redis = Cache()
    redis.values['catalog:card-metadata:v1:old-alias'] = json.dumps({'source': 'truyenqq', 'slug': SLUG})
    monkeypatch.setattr(qq, 'cache', redis)
    assert qq._cached_cover_source('old-alias') == (SOURCE, SLUG)
    assert qq._cached_cover_source('unverified-old-alias') == (None, 'unverified-old-alias')


def test_cold_saved_cover_uses_only_image_cdn_then_serves_thumbnail_from_disk(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from fastapi_app.services import mixed_browse
    from fastapi_app.services.mixed_catalog_store import CatalogStore
    from PIL import Image
    catalog = CatalogStore(tmp_path / 'catalog.sqlite3')
    catalog.replace_source('truyenqq', [{'id': SLUG, 'title': 'Known comic', 'raw': SOURCE}], 'prepared')
    monkeypatch.setattr(mixed_browse, 'store', lambda: catalog)
    monkeypatch.setattr(qq, 'cache', Cache())
    image_dir = tmp_path / 'images'
    image_dir.mkdir()
    monkeypatch.setattr(routes, 'IMAGE_CACHE_DIR', image_dir)
    output = BytesIO()
    Image.new('RGB', (32, 48)).save(output, format='JPEG')
    async def source(method, *args, **kwargs):
        assert method == 'image', 'Finding the cover must not fetch source HTML/Worker'
        assert args == (SOURCE['cover_urls'], SOURCE['url'])
        return output.getvalue(), 'image/jpeg'
    fetch = AsyncMock(side_effect=source)
    monkeypatch.setattr(qq, 'run_live', fetch)
    app = FastAPI()
    app.include_router(routes.router, prefix='/api/manga')
    with TestClient(app) as client:
        path = '/api/manga/truyenqq/cover/' + SLUG + '?size=256'
        first = client.get(path)
        assert first.status_code == 200 and first.content == output.getvalue()
        again = client.get(path)
        assert again.status_code == 200 and again.content == first.content
        assert again.headers['X-Cache'] == 'HIT'
    fetch.assert_awaited_once()


def test_index_cover_rejects_wrong_identity_host_or_chapter(monkeypatch):
    from fastapi_app.services import mixed_browse
    catalog = Mock()
    monkeypatch.setattr(mixed_browse, 'store', lambda: catalog)
    for source in [
        {**SOURCE, 'url': 'https://truyenqqko.com/truyen-tranh/different-comic-456'},
        {**SOURCE, 'url': 'https://untrusted.example/truyen-tranh/' + SLUG},
        {**SOURCE, 'url': SOURCE['url'] + '-chap-1'},
        {**SOURCE, 'cover_urls': []},
    ]:
        catalog.cards.return_value = {SLUG: {'id': SLUG, 'raw': source}}
        assert qq._indexed_cover_source(SLUG) is None
    catalog.cards.return_value = {SLUG: {'id': 'different-comic-456', 'raw': SOURCE}}
    assert qq._indexed_cover_source(SLUG) is None


def test_index_failure_preserves_source_lookup_and_original_diagnostics(monkeypatch):
    from fastapi_app.services import mixed_browse
    import sqlite3
    monkeypatch.setattr(qq, 'cache', Cache())
    catalog = Mock()
    catalog.cards.side_effect = sqlite3.OperationalError('database is locked')
    monkeypatch.setattr(mixed_browse, 'store', lambda: catalog)
    source = AsyncMock(side_effect=HTTPException(503, 'source unavailable', headers={'X-TruyenQQ-Error': 'http-403'}))
    monkeypatch.setattr(qq, 'run_live', source)
    import pytest
    with pytest.raises(HTTPException) as failure:
        asyncio.run(qq.get_cover_info(SLUG))
    assert failure.value.status_code == 503
    assert failure.value.headers['X-TruyenQQ-Error'] == 'http-403'
    source.assert_awaited_once_with('basic', SLUG, _pool=qq._cover_source_executor)


def test_expired_cover_is_served_immediately_and_refreshes_once_on_source_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(routes, 'IMAGE_CACHE_DIR', tmp_path)
    monkeypatch.setattr(routes, '_cover_refresh_jobs', {})
    # Use an OrderedDict because the production backoff is bounded by LRU.
    from collections import OrderedDict
    monkeypatch.setattr(routes, '_cover_refresh_after', OrderedDict())
    key = 'qq-v1-' + hashlib.sha256(('cover:' + SLUG).encode()).hexdigest()
    path = tmp_path / (key + '.jpg')
    path.write_bytes(b'previously-verified-image')
    old_time = time.time() - 2 * 86400
    os.utime(path, (old_time, old_time))
    expected_mtime = path.stat().st_mtime_ns
    async def run():
        started, release = asyncio.Event(), asyncio.Event()
        calls = []
        async def unavailable():
            calls.append(1)
            started.set()
            await release.wait()
            raise HTTPException(503, 'source challenge')
        try:
            results = await asyncio.wait_for(asyncio.gather(*[
                routes._serve_image('cover:' + SLUG, request(), unavailable, 86400, stale_ttl=7 * 86400)
                for _ in range(12)]), .5)
            assert all(result.status_code == 200 and result.headers['X-Cache'] == 'STALE' for result in results)
            # Small cached GETs are served inline by the image pool.
            assert all(result.body == b'previously-verified-image' for result in results)
            await asyncio.wait_for(started.wait(), .5)
            assert len(calls) == 1
            tasks = list(routes._cover_refresh_jobs.values())
        finally:
            release.set()
        await asyncio.gather(*tasks)
        response = await routes._serve_image('cover:' + SLUG, request(), unavailable, 86400, stale_ttl=7 * 86400)
        assert response.status_code == 200
        assert len(calls) == 1
        assert path.stat().st_mtime_ns == expected_mtime  # No freshness extension on failure.
    asyncio.run(run())


def test_old_or_empty_cover_bytes_cannot_mask_a_real_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(routes, 'IMAGE_CACHE_DIR', tmp_path)
    key = 'qq-v1-' + hashlib.sha256(('cover:' + SLUG).encode()).hexdigest()
    path = tmp_path / (key + '.jpg')
    async def run():
        async def unavailable():
            raise HTTPException(503, 'no verified cover')
        import pytest
        for age, content in [(8 * 86400, b'old-image'), (2 * 86400, b'')]:
            path.write_bytes(content)
            os.utime(path, (time.time() - age, time.time() - age))
            with pytest.raises(HTTPException, match='no verified cover'):
                await routes._serve_image('cover:' + SLUG, request(), unavailable, 86400, stale_ttl=7 * 86400)
    asyncio.run(run())


def test_card_thumbnail_reuses_original_bytes_and_keeps_full_cover_unchanged(tmp_path, monkeypatch):
    from io import BytesIO
    from PIL import Image
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    original = BytesIO()
    Image.effect_noise((726, 1024), 64).convert('RGB').save(original, format='JPEG', quality=95)
    data = original.getvalue()
    key = 'qq-v1-' + hashlib.sha256(('cover:' + SLUG).encode()).hexdigest()
    path = tmp_path / (key + '.jpg')
    path.write_bytes(data)
    monkeypatch.setattr(routes, 'IMAGE_CACHE_DIR', tmp_path)
    monkeypatch.setattr(qq, 'run_live', AsyncMock(side_effect=AssertionError('Cached original must avoid source/Worker requests')))
    app = FastAPI()
    app.include_router(routes.router, prefix='/api/manga')
    with TestClient(app) as client:
        small = client.get('/api/manga/truyenqq/cover/' + SLUG + '?size=256')
        assert small.status_code == 200
        assert len(small.content) < len(data) / 2
        with Image.open(BytesIO(small.content)) as image:
            assert image.width == 256
            assert abs(image.height / image.width - 1024 / 726) < .01
        again = client.get('/api/manga/truyenqq/cover/' + SLUG + '?size=256')
        assert again.content == small.content and again.headers['X-Cache'] == 'HIT'
        assert client.get('/api/manga/truyenqq/cover/' + SLUG + '?size=256',
                          headers={'If-None-Match': again.headers['ETag']}).status_code == 304
        assert client.get('/api/manga/truyenqq/cover/' + SLUG).content == data
        assert client.get('/api/manga/truyenqq/cover/' + SLUG + '?size=100000').status_code == 422
    assert path.read_bytes() == data
    qq.run_live.assert_not_awaited()
