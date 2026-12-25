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
