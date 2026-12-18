import asyncio
from types import SimpleNamespace
from unittest.mock import Mock, AsyncMock

from fastapi_app.services import mixed_browse as browse, truyenqq_service as qq, mangadex_service as mdx
from fastapi_app.services.mixed_catalog_store import CatalogStore

ID = '11111111-1111-4111-8111-111111111111'


def test_cached_selection_reads_during_an_uncommitted_source_write(tmp_path):
    target = CatalogStore(tmp_path / 'catalog.sqlite3')
    target.replace_source('truyenqq', [{'id': 'story', 'title': 'Story', 'aliases': ['legacy']}], 'qq')
    target.replace_source('mangadex', [{'id': ID, 'title': 'Other'}], 'mdx')
    first = target.page()
    with target.connection() as writer:
        writer.execute('BEGIN IMMEDIATE')
        writer.execute('DELETE FROM selections')
        assert target.page() == first
        assert target.page(snapshot=first['snapshot']) == first
    rebuilt = target.page()
    assert rebuilt['snapshot'] != first['snapshot']
    assert ('truyenqq', 'story', ['legacy']) in target.identities()
    target.observe('truyenqq', [{'id': 'story', 'title': 'Story', 'aliases': ['updated']}])
    assert ('truyenqq', 'story', ['updated']) in target.identities()
    current = target.page()
    with target.connection() as db:
        db.execute('UPDATE selections SET expires=0')
    assert target.page()['snapshot'] != current['snapshot']


def test_all_waits_for_initial_sync_but_not_a_slow_rebuild(monkeypatch, tmp_path):
    import threading
    target = CatalogStore(tmp_path / 'catalog.sqlite3')
    target.replace_source('truyenqq', [{'id': 'one', 'title': 'One', 'raw': {}}], 'qq')
    monkeypatch.setattr(browse, 'store', lambda: target)
    cold = Mock()
    monkeypatch.setattr(browse, 'sync_mangadex', cold)
    assert not browse._prepare_page(True)[1]
    cold.assert_called_once()
    target.replace_source('mangadex', [{'id': ID, 'title': 'Other', 'raw': {}}], 'mdx')
    target.replace_statistics([], 'empty')
    started, release = threading.Event(), threading.Event()

    def slow():
        started.set()
        release.wait(3)

    sync = Mock(side_effect=slow)
    monkeypatch.setattr(browse, 'sync_mangadex', sync)
    monkeypatch.setattr(browse, '_next_sync', 0)
    monkeypatch.setattr(browse, '_next_stats', float('inf'))
    monkeypatch.setattr(browse, '_refresh_qq_on_demand', lambda: None)
    monkeypatch.setattr(qq, '_item', lambda raw, observed, cover_hints: {})

    async def run():
        try:
            result = await asyncio.wait_for(browse.page(db=None, hidden={}, sort='popular'), 1)
            assert len(result['data']['items']) == 2
            assert await asyncio.to_thread(started.wait, 1)
            await asyncio.wait_for(browse.page(db=None, hidden={}, sort='popular'), 1)
            sync.assert_called_once()
        finally:
            release.set()
            await asyncio.gather(*browse._sync_jobs.values())

    asyncio.run(run())
    assert not browse._prepare_page(False)[1]
    assert sync.call_count == 2


def test_shared_statistics_merge_verified_old_aliases_and_deduplicate_ratings_per_user(monkeypatch, tmp_path):
    target = CatalogStore(tmp_path / 'public.sqlite3')
    target.replace_source('truyenqq', [{'id': 'new-123', 'title': 'Title', 'aliases': ['old-name']}], 'qq')
    target.replace_source('mangadex', [{'id': ID, 'title': 'Other', 'aliases': ['mdx-' + ID]}], 'mdx')
    monkeypatch.setattr(browse, 'store', lambda: target)
    data = {'manga_views': [{'manga_slug': 'old-name', 'views': 8}, {'manga_slug': 'new-123', 'views': 2},
            {'manga_slug': ID, 'views': 4}],
        'ratings': [{'manga_slug': 'old-name', 'user_id': 'u', 'score': 1, 'updated_at': '2026-01-01'},
            {'manga_slug': 'new-123', 'user_id': 'u', 'score': 5, 'updated_at': '2026-01-02'}]}
    class Query:
        def __init__(self, table): self.table = table
        def select(self, fields): return self
        def order(self, field): return self
        def range(self, start, end): return self
        def execute(self): return SimpleNamespace(data=data[self.table])
    browse.refresh_statistics(SimpleNamespace(table=Query))
    values = target.page(mature=True)['items']
    assert [(row['id'], row['views'], row['rating_average'], row['rating_count']) for row in values] == [
        ('new-123', 10, 5, 1), (ID, 4, 0, 0)]
    with target.connection() as db:
        public = ''.join(row[0] for row in db.execute('SELECT payload FROM cards'))
        assert 'user_id' not in public and 'updated_at' not in public


def test_combined_page_hydrates_only_visible_cards_without_fetching_source_or_images(monkeypatch, tmp_path):
    target = CatalogStore(tmp_path / 'public.sqlite3')
    raw = {'id': '123', 'slug': 'sample', 'url': 'https://truyenqqko.com/truyen-tranh/sample-123',
        'title': 'QQ sample', 'genres': ['Action'], 'status': 'Đang Cập Nhật',
        'updated_at': '2 Phút Trước', 'cover_urls': ['https://i.hinhhinh.com/sample.jpg'],
        'latest_chapter': {'number': '5'}}
    row = {'id': 'chapter-id', 'attributes': {'chapter': '2', 'translatedLanguage': 'vi', 'readableAt': '2026-11-30T01:00:00Z'},
        'relationships': [{'type': 'manga', 'id': ID, 'attributes': {'title': {'vi': 'MDX sample'},
            'status': 'ongoing', 'contentRating': 'safe', 'year': 2026,
            'tags': [{'attributes': {'name': {'en': 'Action'}}}]}}]}
    target.replace_source('truyenqq', [browse.qq_card(raw, '2026-11-30T01:01:00+00:00')], 'qq')
    target.replace_source('mangadex', [browse.mdx_card(row)], 'mdx')
    target.replace_statistics([], 'known-empty')
    monkeypatch.setattr(browse, 'store', lambda: target)
    monkeypatch.setattr(browse, 'sync_mangadex', lambda: None)
    monkeypatch.setattr(browse, '_next_stats', float('inf'))
    monkeypatch.setattr(browse, '_refresh_qq_on_demand', lambda: None)
    hint = Mock()
    monkeypatch.setattr(qq, '_store_cover_hints', hint)
    cached_covers = Mock(return_value={})
    monkeypatch.setattr(mdx.cache, 'get_many', cached_covers)
    network = AsyncMock(side_effect=AssertionError('No source/image fetch in pagination'))
    monkeypatch.setattr(mdx, '_request_json', network)
    result = asyncio.run(browse.page(db=None, hidden={}, genres=['action'], sort='latest'))
    assert [item['name'] for item in result['data']['items']] == ['MDX sample', 'QQ sample']
    assert result['data']['items'][0]['cover_url'] == '/api/manga/mangadex-cover/' + ID
    assert result['data']['items'][0]['chaptersLatest'][0]['translated_language'] == 'vi'
    assert hint.call_count == 1 and 'truyenqq:cover-hint:sample-123' in hint.call_args.args[0]
    network.assert_not_called()
    hidden = asyncio.run(browse.page(db=None, hidden={'sample': 'hidden'}, genres=['action'], sort='latest'))
    assert [item['name'] for item in hidden['data']['items']] == ['MDX sample']
    cached_url = f'https://uploads.mangadex.org/covers/{ID}/current.jpg'
    cached_covers.return_value = {f'mangadex:cover-url:v2:{ID}': cached_url}
    warm = asyncio.run(browse.page(db=None, hidden={}, genres=['action'], sort='latest'))
    assert warm['data']['items'][0]['cover_url'] == cached_url
    network.assert_not_called()


def test_genres_mean_the_same_thing_on_both_sources():
    assert browse.genre_groups(['isekai']) == browse.genre_groups(['xuyen-khong'])
    assert browse.genre_groups(['reincarnation']) != browse.genre_groups(['isekai'])


def test_parallel_first_reads_decode_aliases_only_once(monkeypatch, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    target = CatalogStore(tmp_path / 'public.sqlite3')
    target.replace_source('truyenqq', [{'id': 'title-1', 'title': 'Title', 'aliases': ['old-title']}], 'qq')
    monkeypatch.setattr(browse, 'store', lambda: target)
    original = target.identities
    identities = Mock(side_effect=original)
    monkeypatch.setattr(target, 'identities', identities)
    with ThreadPoolExecutor(max_workers=8) as pool:
        result = list(pool.map(lambda _: browse.alias_lookup(), range(8)))
    assert identities.call_count == 1
    assert all(value['old-title'] == ('truyenqq', 'title-1') for value in result)


def test_live_catalog_sync_updates_only_changed_titles_and_reconciles_removals(monkeypatch, tmp_path):
    from fastapi_app.services import mangadex_release_index as index
    target = CatalogStore(tmp_path / 'catalog.sqlite3')
    monkeypatch.setattr(browse, 'store', lambda: target)
    monkeypatch.setattr(browse, '_next_sync', 0)
    first = {'id': 'one', 'title': 'First'}
    second = {'id': 'two', 'title': 'Second'}
    rows = {'one': first, 'two': second}
    target.replace_source('mangadex', list(rows.values()), 'v1')
    newer = dict(second, title='Second updated')
    current = {'ready': True, 'version': 'v2', 'rows': {'one': first, 'two': newer}}
    monkeypatch.setattr(index, '_state', lambda: current)
    monkeypatch.setattr(index, 'cached_snapshot_rows', lambda version: rows)
    parse = Mock(side_effect=lambda row: row)
    monkeypatch.setattr(browse, 'mdx_card', parse)
    browse.sync_mangadex()
    parse.assert_called_once_with(newer)
    assert target.cards('mangadex', rows) == current['rows']
    assert not target.observe_delta('mangadex', [second], 'v1', 'wrong')
    assert target.version('mangadex') == 'v2'
    current.update(version='v3', rows={'one': first})
    monkeypatch.setattr(browse, '_next_sync', 0)
    browse.sync_mangadex()
    assert target.cards('mangadex', rows) == {'one': first}


def test_duplicate_aliases_stay_ambiguous_across_sources(monkeypatch, tmp_path):
    target = CatalogStore(tmp_path / 'catalog.sqlite3')
    monkeypatch.setattr(browse, 'store', lambda: target)
    target.replace_source('mangadex', [{'id': ID, 'title': 'One', 'aliases': ['old']}], 'v1')
    target.replace_source('truyenqq', [{'id': 'two', 'title': 'Two', 'aliases': ['OLD', 'old', 'two']}], 'v1')
    found = browse.alias_lookup()
    assert 'old' not in found
    assert found['two'] == ('truyenqq', 'two')
