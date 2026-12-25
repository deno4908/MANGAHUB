"""Catalog pagination/order checks use synthetic metadata and never fetch media."""
import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fastapi_app.services import anime_catalog as catalog
from fastapi_app.routers import anime


def film(number, source='anime', **fields):
    return {'slug': f'film-{number}', 'title': f'Film {number}', 'sourceRank': number,
            'catalogSource': source, 'genres': [{'slug': 'action', 'name': 'Action'}], **fields}


def test_merge_has_exactly_24_distinct_films_except_last_page():
    rows = [film(i) for i in range(40)] + [film(i, 'adult') for i in range(31)]
    pages = [catalog.page(rows, number=i) for i in range(1, 4)]
    assert [len(page['items']) for page in pages] == [24, 24, 23]
    identities = [(row['catalogSource'], row['slug']) for page in pages for row in page['items']]
    assert len(set(identities)) == 71
    assert all(page['totalPages'] == 3 and page['totalCount'] == 71 for page in pages)
    assert 'sourceRank' not in pages[0]['items'][0]


def test_episodes_are_grouped_across_source_pages_before_pagination():
    rows = [film(i, 'adult', title=f'Series {i // 3}', episodeNumber=i % 3 + 1) for i in range(90)]
    first = catalog.page(rows)
    second = catalog.page(rows, number=2)
    assert [len(first['items']), len(second['items'])] == [24, 6]
    assert first['totalCount'] == 30
    assert all(row['episodeNumber'] == 3 and row['episodeCount'] == 3 for row in first['items'])
    assert not set(row['title'] for row in first['items']) & set(row['title'] for row in second['items'])


def test_alphabetical_is_global_not_a_sort_of_each_upstream_page():
    rows = [film(i, title=f'Z {i}') for i in range(24)] + [film(i + 24, title=f'A {i}') for i in range(24)]
    first = catalog.page(rows, sort='alphabetical')
    second = catalog.page(rows, sort='alphabetical', number=2)
    assert all(row['title'].startswith('A ') for row in first['items'])
    assert all(row['title'].startswith('Z ') for row in second['items'])
    assert [row['title'] for row in first['items'][:3]] == ['A 0', 'A 1', 'A 2']


def test_vietnamese_title_collation_preserves_distinct_letters_and_drops_tones():
    values = ['Đêm', 'Dài', 'Âm', 'Ăn', 'Áo', 'Êm', 'Em']
    assert sorted(values, key=catalog.title_key) == ['Áo', 'Ăn', 'Âm', 'Dài', 'Đêm', 'Em', 'Êm']
    assert sorted(['World', 'Jojo', 'Fantasy', 'Zeta', 'Iron'], key=catalog.title_key) == ['Fantasy', 'Iron', 'Jojo', 'World', 'Zeta']


def test_global_a_z_matches_browser_collation_for_spaces_punctuation_and_foreign_accents():
    titles = ('Abc', 'A Dark', 'Über', 'Uzumaki', 'Zeta')
    if catalog._alphabetical_ranks(tuple(sorted(titles))) is None:
        pytest.skip('The optional Node runtime is unavailable')
    result = catalog.page([film(i, title=title) for i, title in enumerate(titles)], sort='alphabetical')
    assert [row['title'] for row in result['items']] == ['Abc', 'A Dark', 'Über', 'Uzumaki', 'Zeta']


def test_filters_apply_before_pagination_and_can_combine_year_and_genre():
    rows = [film(i, year=2026 if i % 2 else 2025, episodeLabel='Hoàn tất (2/2)') for i in range(110)]
    result = catalog.page(rows, year='2026', genres='action', status='completed')
    assert result['totalCount'] == 55 and len(result['items']) == 24
    assert catalog.page(rows, year='2026', genres='missing')['items'] == []


def test_global_popular_and_ratings_use_the_same_local_metrics_as_cards():
    rows = [film(i) for i in range(50)]
    counters = {'film-49': {'views': 500, 'average': 4.9, 'count': 2},
                'film-40': {'views': 100, 'average': 4.8, 'count': 9}}
    assert catalog.page(rows, sort='popular', counters=counters)['items'][0]['slug'] == 'film-49'
    assert catalog.page(rows, sort='rating', counters=counters)['items'][0]['slug'] == 'film-49'
    filtered = catalog.page(rows, min_rating=4.5, counters=counters)
    assert filtered['totalCount'] == 2
    assert catalog.page(rows, sort='rating')['items'][0]['slug'] == 'film-0'


def test_grouping_does_not_merge_unrelated_titles_or_mutate_the_index():
    rows = [film(1), film(1, 'adult'), film(2, 'adult', title='Film 1', episode=2)]
    original = deepcopy(rows)
    assert catalog.page(rows)['totalCount'] == 2
    assert rows == original


def test_home_payload_is_limited_before_enrichment_without_mutating_source():
    rows = [{'slug': f'film-{i}', 'title': f'Film {i}'} for i in range(30)]
    source = {'hero': rows, 'sections': [{'title': 'Phim Lẻ Mới', 'cards': [rows[0]] + rows}, {'title':'Mới cập nhật', 'cards':rows}]}
    original = deepcopy(source)
    result = catalog.bounded_home(source)
    assert len(result['hero']) == 10
    assert [len(section['cards']) for section in result['sections']] == [12, 12]
    assert source == original


def test_complete_build_is_atomic_and_drops_media_fields(tmp_path, monkeypatch):
    monkeypatch.setattr(catalog, 'ROOT', tmp_path)
    async def read(path, query):
        if path == 'snapshots':
            return {'movies': []}
        number = int(query.split('=')[1])
        return {'page': number, 'totalPages': 3, 'items': [
            {'slug': f'film-{number}', 'title': f'Film {number}', 'playbackUrl': 'private-media-url', 'servers': []}]}
    assert asyncio.run(catalog.rebuild('anime', read))
    data = catalog._load('anime')
    assert len(data['items']) == 3 and data['complete']
    assert 'private-media-url' not in (tmp_path / 'anime.json').read_text()
    before = (tmp_path / 'anime.json').read_bytes()
    failed = AsyncMock(side_effect=RuntimeError('source down'))
    with pytest.raises(RuntimeError):
        asyncio.run(catalog.rebuild('anime', failed))
    assert (tmp_path / 'anime.json').read_bytes() == before
    assert not (tmp_path / 'anime.lock').exists()


def test_partial_upstream_snapshot_cannot_replace_complete_catalog(tmp_path, monkeypatch):
    monkeypatch.setattr(catalog, 'ROOT', tmp_path)
    before = {'version': 1, 'complete': True, 'items': [film(1)], 'builtAt': 1, 'refreshedAt': 1}
    catalog._save('anime', before)
    reader = AsyncMock(return_value={'items': [], 'offline': True, 'totalPages': 1})
    assert not asyncio.run(catalog.rebuild('anime', reader))
    assert catalog._load('anime') == before


def test_stale_index_returns_immediately_while_refresh_waits_for_source(tmp_path, monkeypatch):
    monkeypatch.setattr(catalog, 'ROOT', tmp_path)
    monkeypatch.setattr(catalog, '_retry_after', {})
    catalog._save('anime', {'version': 1, 'complete': True, 'items': [film(1)], 'builtAt': 1, 'refreshedAt': 1})
    async def run():
        pending = asyncio.Event()
        async def slow(*args, **kwargs):
            await pending.wait()
        monkeypatch.setattr(catalog, 'rebuild', slow)
        rows = await asyncio.wait_for(catalog.indexed('anime', AsyncMock()), timeout=.2)
        assert rows[0]['slug'] == 'film-1'
        pending.set()
        await asyncio.gather(*list(catalog._tasks))
    asyncio.run(run())


def test_detail_uses_full_cached_series_without_a_slow_search_or_truncating_long_titles(monkeypatch):
    title = 'Sample series ' * 12
    rows = [{'slug': f'sample-{i}', 'title': title, 'episode': str(i)} for i in range(1, 240)]
    monkeypatch.setattr(catalog, 'series_rows', lambda name: rows)
    reader = AsyncMock()
    monkeypatch.setattr(anime, 'read_adult', reader)
    result = asyncio.run(anime.adult_series({'episode': rows[-1]}))
    assert len(result) == 239
    assert [row['episode'] for row in result[:3]] == ['1', '2', '3']
    assert result[-1]['slug'] == 'sample-239'
    reader.assert_not_called()


def test_year_catalog_uses_source_year_membership_and_main_index_genres(tmp_path, monkeypatch):
    monkeypatch.setattr(catalog, 'ROOT', tmp_path)
    index = lambda items: {'version': 1, 'complete': True, 'items': items, 'builtAt': 9999999999, 'refreshedAt': 9999999999}
    catalog._save('anime', index([film(1)]))
    catalog._save('anime-year-2026', index([film(1, 'anime-year-2026', genres=[], year=None)]))
    reader = AsyncMock()
    rows = asyncio.run(catalog.indexed_year('2026', reader))
    assert rows[0]['year'] == 2026 and rows[0]['catalogSource'] == 'anime'
    assert rows[0]['genres'] == [{'name': 'Action', 'slug': 'action'}]
    reader.assert_not_called()


@pytest.fixture
def api(monkeypatch):
    app = FastAPI()
    @app.middleware('http')
    async def identity(request, call_next):
        if request.headers.get('authorization'):
            request.state.api_user = {'id': 'fixture', 'role': 'admin' if request.headers['authorization'] == 'admin' else 'reader'}
        return await call_next(request)
    app.include_router(anime.router, prefix='/api/anime')
    app.dependency_overrides[anime.get_supabase_public] = lambda: object()
    monkeypatch.setattr(anime, '_consume', lambda *args: None)
    monkeypatch.setattr(catalog, 'indexed', AsyncMock(side_effect=lambda source, reader: [film(i, source) for i in range(30)]))
    monkeypatch.setattr(catalog, 'metrics', AsyncMock(return_value={}))
    with TestClient(app) as client:
        yield client


def test_catalog_keeps_auth_and_opt_in_enforced_before_reading_metadata(api):
    assert api.get('/api/anime/catalog').status_code == 401
    for query in ('include_adult=true', 'source=adult', 'source=adult&include_adult=true'):
        assert api.get('/api/anime/catalog?' + query, headers={'authorization': 'reader'}).status_code == 404
    assert api.get('/api/anime/catalog?source=adult', headers={'authorization': 'admin'}).status_code == 404
    catalog.indexed.assert_not_called()
    public = api.get('/api/anime/catalog', headers={'authorization': 'reader'})
    assert public.status_code == 200 and len(public.json()['items']) == 24
    assert all(row['catalogSource'] == 'anime' for row in public.json()['items'])
    private = api.get('/api/anime/catalog?include_adult=true', headers={'authorization': 'admin'})
    assert private.status_code == 200 and len(private.json()['items']) == 24
    assert set(row['catalogSource'] for row in private.json()['items']) == {'anime', 'adult'}
    assert private.headers['cache-control'] == 'private, no-store'


def test_catalog_returns_requested_page_and_never_scans_sources_for_warm_browsing(api):
    result = api.get('/api/anime/catalog?page=2&sort=alphabetical', headers={'authorization': 'reader'}).json()
    assert result['page'] == 2 and len(result['items']) == 6
    catalog.metrics.assert_not_called()
