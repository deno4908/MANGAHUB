"""Gateway isolation, URL disclosure and quota behavior without upstream calls."""
import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisConnectionError

from fastapi_app.routers import anime

MEDIA = 'https://media.example.test/episode.m3u8'
WATCH = {'slug': 'sample', 'servers': [{'index': 0, 'name': 'SV1', 'episodes': [
    {'name': '1', 'slug': 'tap-1', 'mode': 'hls', 'playbackUrl': MEDIA, 'm3u8': MEDIA, 'embed': '', 'host': 'media.example.test'},
    {'name': '2', 'slug': 'tap-2', 'mode': 'hls', 'playbackUrl': MEDIA + '?episode=2'}]}], 'playback': {'url': MEDIA}}


@pytest.fixture
def client(monkeypatch):
    app = FastAPI()

    @app.middleware('http')
    async def fixture_identity(request, call_next):
        if request.headers.get('authorization') == 'Bearer fixture':
            request.state.api_user = {'id': 'fixture-viewer', 'role': 'reader'}
        return await call_next(request)

    app.include_router(anime.router, prefix='/api/anime')
    monkeypatch.setattr(anime, '_consume', lambda *args: None)
    monkeypatch.setattr(anime, 'read', AsyncMock(side_effect=lambda *args: deepcopy(WATCH)))
    with TestClient(app) as session:
        yield session


def auth():
    return {'Authorization': 'Bearer fixture', 'Origin': 'https://anime.mangahub.art'}


def test_no_catalog_or_media_without_identity(client):
    for path in ('home', 'detail/sample', 'image?url=https://example.test/a.jpg'):
        assert client.get('/api/anime/' + path).status_code == 401
    assert client.post('/api/anime/play/sample', json={'server': 0, 'episode': 'tap-1'}).status_code == 401
    anime.read.assert_not_called()


def test_catalog_strips_media_urls_without_breaking_episode_identifiers(client):
    response = client.get('/api/anime/detail/sample', headers=auth())
    assert response.status_code == 200
    data = response.json()
    assert 'playback' not in data
    assert data['servers'][0]['episodes'][0] == {'name': '1', 'slug': 'tap-1', 'mode': 'hls', 'canPlayInline': True}
    assert MEDIA not in response.text
    assert WATCH['servers'][0]['episodes'][0]['playbackUrl'] == MEDIA
    assert response.headers['cache-control'] == 'private, no-store'


def test_play_releases_exactly_the_requested_episode(client):
    response = client.post('/api/anime/play/sample', headers=auth(), json={'server': 0, 'episode': 'tap-2'})
    assert response.status_code == 200
    assert response.json() == {'mode': 'hls', 'url': MEDIA + '?episode=2', 'episode': 'tap-2', 'server': 0, 'externalOnly': False}
    assert response.headers['cdn-cache-control'] == 'no-store'


def test_unframeable_provider_is_flagged_without_exposing_or_releasing_broken_links(client, monkeypatch):
    data = deepcopy(WATCH)
    data['servers'][0]['episodes'][0].update(mode='embed', playbackUrl='https://embed14.streamc.xyz/player/example')
    monkeypatch.setattr(anime, 'read', AsyncMock(return_value=data))
    catalog = client.get('/api/anime/detail/sample', headers=auth())
    assert catalog.json()['servers'][0]['episodes'][0]['canPlayInline'] is False
    assert 'streamc.xyz' not in catalog.text
    data['servers'][0]['episodes'][0].update(mode='embed', playbackUrl='https://embed14.streamc.xyz/player/example')
    result = client.post('/api/anime/play/sample', headers=auth(), json={'server': 0, 'episode': 'tap-1'})
    assert result.status_code == 503
    assert 'streamc.xyz' not in result.text


def test_detail_preserves_real_release_year_and_distinct_author_director_credits(client, monkeypatch):
    data = deepcopy(WATCH)
    data.update(year=2024, authors=['Writer'], directors=['Director'])
    monkeypatch.setattr(anime, 'read', AsyncMock(return_value=data))
    result = client.get('/api/anime/detail/sample', headers=auth()).json()
    assert (result['year'], result['authors'], result['directors']) == (2024, ['Writer'], ['Director'])


@pytest.mark.parametrize('selection', [{'server': 9, 'episode': 'tap-1'}, {'server': 0, 'episode': 'missing'}])
def test_missing_server_or_episode_does_not_guess_a_video(client, selection):
    assert client.post('/api/anime/play/sample', headers=auth(), json=selection).status_code == 404


def test_cross_site_play_denied_before_source_read(client):
    assert client.post('/api/anime/play/sample', headers={**auth(), 'Origin': 'https://other.example'}, json={'server': 0, 'episode': 'tap-1'}).status_code == 403
    anime.read.assert_not_called()


@pytest.mark.parametrize('url', ['http://media.example.test/a.m3u8', 'https://user:secret@media.example.test/a', 'javascript:alert(1)'])
def test_unsafe_media_urls_rejected(client, monkeypatch, url):
    data = deepcopy(WATCH)
    data['servers'][0]['episodes'][0]['playbackUrl'] = url
    monkeypatch.setattr(anime, 'read', AsyncMock(return_value=data))
    assert client.post('/api/anime/play/sample', headers=auth(), json={'server': 0, 'episode': 'tap-1'}).status_code == 502


def test_rate_limit_and_store_outage_fail_closed(client, monkeypatch):
    for error, status in [(HTTPException(429, headers={'Retry-After': '60'}), 429), (RedisConnectionError(), 503)]:
        def fail(*args):
            raise error
        monkeypatch.setattr(anime, '_consume', fail)
        response = client.get('/api/anime/home', headers=auth())
        assert response.status_code == status
        if status == 429:
            assert response.headers['retry-after'] == '60'
    anime.read.assert_not_called()


def test_catalog_query_is_bounded_and_cannot_choose_upstream(client):
    assert client.get('/api/anime/browse?page=10001', headers=auth()).status_code == 422
    assert client.get('/api/anime/browse?category=http://internal/', headers=auth()).status_code == 422
    assert client.get('/api/anime/detail/invalid.slug', headers=auth()).status_code == 404
    anime.read.assert_not_called()


def test_rate_keys_expire_and_are_per_user(monkeypatch):
    calls = []
    class Store:
        def eval(self, script, count, key):
            calls.append((script, count, key))
            return 41
    monkeypatch.setattr(anime, 'security_client', lambda: Store())
    with pytest.raises(HTTPException) as failure:
        anime._consume('one-viewer', 'play', 40)
    assert failure.value.status_code == 429
    assert "'EXPIRE',KEYS[1],60" in calls[0][0]
    assert calls[0][2] == 'mh:anime:rate:play:one-viewer'


def test_upstream_errors_do_not_disclose_internal_details(monkeypatch):
    transport = httpx.MockTransport(lambda request: httpx.Response(503, text='private upstream error'))
    async def check():
        async with httpx.AsyncClient(transport=transport) as source:
            monkeypatch.setattr(anime, 'client', source)
            with pytest.raises(HTTPException) as failure:
                await anime.read('home')
            assert failure.value.status_code == 503
            assert 'private upstream' not in failure.value.detail
    asyncio.run(check())


@pytest.mark.parametrize('reader', [anime.read, anime.read_adult])
def test_details_skip_playlist_warming_and_share_inflight_metadata(reader, monkeypatch):
    async def check():
        calls = []
        async def handler(request):
            calls.append(request)
            await asyncio.sleep(0.01)
            return httpx.Response(200, json={'slug': 'sample'})
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as source:
            monkeypatch.setattr(anime, 'detail_client', source)
            first, second = await asyncio.gather(reader('watch/sample'), reader('watch/sample'))
            assert first == second and first is not second
            assert len(calls) == 1 and calls[0].url.params['warm'] == '0'
    asyncio.run(check())


@pytest.mark.parametrize('status,expected', [(451, 404), (404, 404), (503, 503)])
def test_detail_denials_and_failures_do_not_trigger_nested_retries(status, expected, monkeypatch):
    async def check():
        calls = []
        def handler(request):
            calls.append(request)
            return httpx.Response(status, text='internal only')
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as source:
            monkeypatch.setattr(anime, 'detail_client', source)
            with pytest.raises(HTTPException) as exc:
                await anime.read_adult('watch/sample')
            assert exc.value.status_code == expected
            assert len(calls) == 1 and 'internal only' not in exc.value.detail
    asyncio.run(check())


def test_home_enrichment_is_one_snapshot_read_and_preserves_fresh_card_data(monkeypatch):
    raw = {'hero': [], 'sections': [{'cards': [{'slug': 'one', 'episodeLabel': 'Tập 12', 'genres': [], 'imdb': 0}]}]}
    monkeypatch.setattr(anime, 'read', AsyncMock(return_value={'movies': [{'slug': 'one', 'rating': 7.1, 'episodeLabel': 'Tập 10', 'genres': [{'name': 'Action', 'slug': 'action'}]}]}))
    result = asyncio.run(anime.enrich_cards(raw))
    card = result['sections'][0]['cards'][0]
    assert card['episodeLabel'] == 'Tập 12'
    assert card['rating'] == 7.1
    assert card['genres'][0]['slug'] == 'action'
    anime.read.assert_awaited_once_with('snapshots')


def test_episode_view_validation_uses_anime_catalog_and_matches_zero_padded_names(monkeypatch):
    from fastapi_app.routers.manga import _validate_view_chapter_owner
    data = deepcopy(WATCH)
    data['servers'][0]['episodes'][0]['name'] = '01'
    monkeypatch.setattr(anime, 'read', AsyncMock(return_value=data))
    async def check():
        assert await _validate_view_chapter_owner(None, 'anime--sample', 'anime-ep--1') == 'valid'
        assert await _validate_view_chapter_owner(None, 'anime--sample', 'anime-ep--99') == 'invalid'
    asyncio.run(check())


ADULT_WATCH = {
    'episode': {'slug': 'otonari-2', 'title': 'Otonari no Nie', 'episode': '2', 'episodeNumber': 2,
                'poster': 'https://storage.example.test/poster.jpg', 'backdrop': 'https://storage.example.test/backdrop.jpg',
                'year': 2026, 'views': 10, 'likes': 1, 'description': 'desc',
                'genres': [{'name': 'Action', 'slug': 'action'}], 'studios': [{'name': 'T-Rex', 'slug': 't-rex'}]},
    'stream': {
        'default_variant': 'avc', 'playback_url': 'https://media.example.test/watch.m3u8',
        'hls_direct': 'https://media.example.test/direct.m3u8', 'source_host': 'media.example.test',
        'thumbnail_vtt': 'https://media.example.test/thumbs.vtt',
        'variants': [
            {'id': 'avc', 'codec': 'h264', 'resolution': 720, 'width': 1280, 'height': 720, 'bandwidth': 1000,
             'source_url': 'https://media.example.test/avc.m3u8', 'playlist_path': '/api/hls/otonari-2/avc.m3u8',
             'premium_only': False},
            {'id': 'hevc-480p', 'codec': 'hevc', 'resolution': 480, 'width': 832, 'height': 468, 'bandwidth': 900,
             'source_url': 'https://media.example.test/hevc.m3u8', 'playlist_path': '/api/hls/otonari-2/hevc-480p.m3u8',
             'premium_only': False},
        ],
    },
    'seriesNext': {'slug': 'otonari-3'},
}


@pytest.fixture
def adult_api(monkeypatch):
    app = FastAPI()

    @app.middleware('http')
    async def fixture_identity(request, call_next):
        token = request.headers.get('authorization')
        if token == 'Bearer adult-admin':
            request.state.api_user = {'id': 'fixture-admin', 'role': 'admin'}
        elif token == 'Bearer adult-reader':
            request.state.api_user = {'id': 'fixture-reader', 'role': 'reader'}
        return await call_next(request)

    app.include_router(anime.router, prefix='/api/anime')
    monkeypatch.setattr(anime, '_consume', lambda *args: None)

    async def fake_read(path, query=''):
        if path.startswith('watch/'):
            if path == 'watch/missing':
                raise HTTPException(404)
            return deepcopy(ADULT_WATCH)
        if path == 'browse':
            return {'items': [
                {'slug': 'otonari-1', 'title': 'Otonari no Nie', 'episodeNumber': 1, 'poster': 'https://storage.example.test/1.jpg'},
                {'slug': 'otonari-2', 'title': 'Otonari no Nie', 'episodeNumber': 2, 'poster': 'https://storage.example.test/2.jpg'},
                {'slug': 'other', 'title': 'Other', 'episodeNumber': 1},
            ], 'page': 1, 'totalPages': 1}
        if path == 'home':
            return {'hero': [{'slug': 'otonari-2'}], 'sections': []}
        if path == 'genres':
            return {'count': 1, 'genres': [{'slug': 'action', 'name': 'Action'}]}
        if path == 'random':
            return {'slug': 'otonari-2'}
        raise HTTPException(503)

    monkeypatch.setattr(anime, 'read_adult', AsyncMock(side_effect=fake_read))
    monkeypatch.setattr(anime, 'adult_playlist', AsyncMock(
        return_value='#EXTM3U\n#EXT-X-VERSION:3\nhttps://cdn.example.test/seg-1.m4s\n'))
    with TestClient(app) as session:
        yield session


ADULT_ADMIN = {'Authorization': 'Bearer adult-admin', 'Origin': 'https://anime.mangahub.art'}
ADULT_READER = {'Authorization': 'Bearer adult-reader', 'Origin': 'https://anime.mangahub.art'}


def test_adult_play_includes_separate_audio_playlist_and_strips_its_url_from_detail(adult_api, monkeypatch):
    data = deepcopy(ADULT_WATCH)
    data['stream']['audio_playlist_url'] = '/api/hls/otonari-2/audio.m3u8'
    async def fake_read(path, query=''):
        if path.startswith('watch/'):
            return deepcopy(data)
        if path == 'browse':
            return {'items': [{'slug': 'otonari-2', 'title': 'Otonari no Nie', 'episodeNumber': 2}]}
        raise HTTPException(503)
    async def fake_playlist(slug, variant):
        return '#EXTM3U\nhttps://cdn.example.test/audio-1.m4s\n' if variant == 'audio' else '#EXTM3U\nhttps://cdn.example.test/video-1.m4s\n'
    monkeypatch.setattr(anime, 'read_adult', AsyncMock(side_effect=fake_read))
    monkeypatch.setattr(anime, 'adult_playlist', AsyncMock(side_effect=fake_playlist))
    detail = adult_api.get('/api/anime/adult/detail/otonari-2', headers=ADULT_ADMIN)
    assert detail.status_code == 200
    assert 'audio_playlist_url' not in detail.json()['stream']
    assert '/api/hls/otonari-2/audio.m3u8' not in detail.text
    play = adult_api.post('/api/anime/adult/play/otonari-2', headers=ADULT_ADMIN, json={'variant': 'avc'})
    assert play.status_code == 200
    body = play.json()
    assert body['audioPlaylist'].startswith('#EXTM3U')
    assert 'video-1.m4s' in body['playlist'] and 'audio-1.m4s' in body['audioPlaylist']
    assert anime.adult_playlist.await_args_list[-1].args == ('otonari-2', 'audio')


def test_adult_catalog_is_hidden_from_non_admins_and_guests(adult_api):
    for path in ('/api/anime/adult/home', '/api/anime/adult/genres', '/api/anime/adult/browse',
                 '/api/anime/adult/detail/otonari-2', '/api/anime/adult/random'):
        assert adult_api.get(path, headers=ADULT_READER).status_code == 404
        assert adult_api.get(path).status_code == 401
        anime.read_adult.assert_not_called()
    play = adult_api.post('/api/anime/adult/play/otonari-2', headers=ADULT_READER, json={'variant': 'avc'})
    assert play.status_code == 404
    assert 'otonari' not in play.text and '18+' not in play.text
    anime.adult_playlist.assert_not_called()


def test_adult_catalog_serves_admin_and_strips_upstream_video_urls(adult_api):
    for path in ('/api/anime/adult/home', '/api/anime/adult/genres', '/api/anime/adult/random'):
        response = adult_api.get(path, headers=ADULT_ADMIN)
        assert response.status_code == 200
        assert response.headers['cache-control'] == 'private, no-store'
    response = adult_api.get('/api/anime/adult/detail/otonari-2', headers=ADULT_ADMIN)
    assert response.status_code == 200
    assert response.headers['cache-control'] == 'private, no-store'
    data = response.json()
    assert [variant['id'] for variant in data['stream']['variants']] == ['avc', 'hevc-480p']
    assert all(variant['canPlayInline'] is True for variant in data['stream']['variants'])
    for variant in data['stream']['variants']:
        assert 'source_url' not in variant and 'playlist_path' not in variant
    for field in ('playback_url', 'hls_direct', 'source_host', 'thumbnail_vtt'):
        assert field not in data['stream']
    assert 'media.example.test' not in response.text
    assert '/api/hls/' not in response.text
    assert [row['slug'] for row in data['series']] == ['otonari-1', 'otonari-2']
    assert data['episode']['slug'] == 'otonari-2'
    assert adult_api.get('/api/anime/adult/detail/missing', headers=ADULT_ADMIN).status_code == 404
    assert adult_api.get('/api/anime/adult/detail/invalid.slug', headers=ADULT_ADMIN).status_code == 404


def test_adult_browse_translates_filters_without_accepting_upstream_urls(adult_api):
    response = adult_api.get('/api/anime/adult/browse?sort=popular&genre=action&page=2&q=abc', headers=ADULT_ADMIN)
    assert response.status_code == 200
    path, query = anime.read_adult.await_args.args
    assert path == 'browse'
    params = httpx.URL('http://local/?' + query).params
    assert (params['page'], params['q'], params['genres'], params['sort']) == ('2', 'abc', 'action', 'views_desc')
    for sort in ('latest', 'rating', 'alphabetical'):
        assert adult_api.get('/api/anime/adult/browse?sort=' + sort, headers=ADULT_ADMIN).status_code == 200
        _, query = anime.read_adult.await_args.args
        assert httpx.URL('http://local/?' + query).params['sort'] == 'publishedAt_desc'
    assert adult_api.get('/api/anime/adult/browse?page=10001', headers=ADULT_ADMIN).status_code == 422
    assert adult_api.get('/api/anime/adult/browse?sort=javascript', headers=ADULT_ADMIN).status_code == 422


def test_coianime_browse_only_forwards_supported_sorts(adult_api, monkeypatch):
    seen = []
    async def fake_read(path, query=''):
        seen.append((path, query))
        return {'items': [], 'page': 1, 'totalPages': 1}
    monkeypatch.setattr(anime, 'read', fake_read)
    monkeypatch.setattr(anime, 'enrich_cards', AsyncMock(side_effect=lambda data: data))
    for sort in ('popular', 'latest', 'rating', 'alphabetical'):
        assert adult_api.get('/api/anime/browse?sort=' + sort, headers=ADULT_ADMIN).status_code == 200
        params = httpx.URL('http://local/?' + seen[-1][1]).params
        assert params['sort'] == (sort if sort in ('popular', 'latest') else '')


def test_adult_play_releases_requested_playlist_to_admin_only(adult_api):
    response = adult_api.post('/api/anime/adult/play/otonari-2', headers=ADULT_ADMIN, json={'variant': 'avc'})
    assert response.status_code == 200
    data = response.json()
    assert data['mode'] == 'hls' and data['url'] == ''
    assert data['playlist'].startswith('#EXTM3U')
    assert data['host'] == 'cdn.example.test'
    assert response.headers['cache-control'] == 'private, no-store'
    assert response.headers['cdn-cache-control'] == 'no-store'
    anime.adult_playlist.assert_awaited_once_with('otonari-2', 'avc')
    assert adult_api.post('/api/anime/adult/play/otonari-2', headers={**ADULT_ADMIN, 'Origin': 'https://other.example'},
                          json={'variant': 'avc'}).status_code == 403
    assert adult_api.post('/api/anime/adult/play/otonari-2', headers=ADULT_ADMIN,
                          json={'variant': '../../etc/passwd'}).status_code == 422
    assert adult_api.post('/api/anime/adult/play/invalid.slug', headers=ADULT_ADMIN,
                          json={'variant': 'avc'}).status_code == 404
    anime.adult_playlist.assert_awaited_once()


def test_adult_upstream_failures_are_mapped_without_disclosing_details(monkeypatch):
    async def check():
        cases = [
            (dict(status_code=451, text='blocked upstream'), 404, 'blocked upstream'),
            (dict(status_code=500, text='private upstream error'), 503, 'private upstream error'),
            (dict(status_code=200, content=b'x' * (4 * 1024 * 1024 + 1)), 502, 'x' * 32),
        ]
        for kwargs, status, secret in cases:
            calls = []
            def handler(request, kw=kwargs):
                calls.append(1)
                return httpx.Response(**kw)
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as source:
                monkeypatch.setattr(anime, 'adult_client', source)
                with pytest.raises(HTTPException) as failure:
                    await anime.read_adult('home')
                assert failure.value.status_code == status
                assert secret not in str(failure.value.detail)
                assert len(calls) <= 2
    asyncio.run(check())


def test_adult_playlist_validation_and_host_extraction(monkeypatch):
    assert anime._playlist_host('#EXTM3U\nhttps://cdn.example.test/a.m4s\n') == 'cdn.example.test'
    assert anime._playlist_host('#EXTM3U\nhttp://cdn.example.test/a.m4s\n') == ''
    assert anime._normalise_title('Đại chiến') == 'dai chien'

    async def check():
        playlist = '#EXTM3U\n#EXT-X-VERSION:3\nhttps://cdn.example.test/seg-1.m4s\n'
        cases = [
            (dict(status_code=200, text=playlist), playlist),
            (dict(status_code=200, text='<html>not a playlist</html>'), 503),
            (dict(status_code=200, content=playlist.encode() + b'#' * (2 * 1024 * 1024)), 503),
            (dict(status_code=404, text='missing'), 404),
            (dict(status_code=500, text='private upstream error'), 503),
        ]
        for kwargs, expected in cases:
            calls = []
            def handler(request, kw=kwargs):
                calls.append(1)
                return httpx.Response(**kw)
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as source:
                monkeypatch.setattr(anime, 'adult_client', source)
                if isinstance(expected, str):
                    assert await anime.adult_playlist('slug', 'avc') == expected
                else:
                    with pytest.raises(HTTPException) as failure:
                        await anime.adult_playlist('slug', 'avc')
                    assert failure.value.status_code == expected
                    assert 'private upstream' not in str(failure.value.detail)
                assert len(calls) <= 2
    asyncio.run(check())


def test_adult_endpoints_require_admin_role_floor():
    from fastapi_app.main import _minimum_api_role_for_path
    for path in ('/api/anime/adult/home', '/api/anime/adult/browse', '/api/anime/adult/detail/slug', '/api/anime/adult/play/slug'):
        assert _minimum_api_role_for_path(path) == 'admin'


def test_adult_series_view_validation_accepts_episodes_in_same_series(adult_api):
    from fastapi_app.routers.manga import _validate_view_chapter_owner
    async def check():
        assert await _validate_view_chapter_owner(None, 'anime--adult--otonari-2', 'anime-ep--1') == 'valid'
        assert await _validate_view_chapter_owner(None, 'anime--adult--otonari-2', 'anime-ep--2') == 'valid'
        assert await _validate_view_chapter_owner(None, 'anime--adult--otonari-2', 'anime-ep--9') == 'invalid'
    asyncio.run(check())
