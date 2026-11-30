import pytest
from fastapi_app.services.mixed_catalog_store import CatalogStore, CatalogPreparing


@pytest.fixture
def catalog(tmp_path):
    store = CatalogStore(tmp_path / 'public.sqlite3')
    for source in ('truyenqq', 'mangadex'):
        store.replace_source(source, [{'id': f'{source}-{n}', 'title': f'Truyện {n * 2 + (source == "mangadex")}',
            'updated': 10000 - n * 2 - (source == 'mangadex'), 'status': 'ongoing', 'year': 2026,
            'tags': ['xuyen-khong' if source == 'truyenqq' else 'isekai', 'action'],
            'mature': n == 0} for n in range(65)], 'complete')
    store.replace_statistics([{'source': source, 'id': f'{source}-{n}', 'views': 10000 - n * 2 - (source == 'mangadex'),
        'average': 5 if n < 2 else 0, 'count': 2 if n < 2 else 0}
        for source in ('truyenqq', 'mangadex') for n in range(65)], 'stats')
    return store


@pytest.mark.parametrize('sort', ['popular', 'latest', 'rating', 'alphabetical'])
def test_global_order_and_deep_jump_without_missing_or_duplicate_cards(catalog, sort):
    first = catalog.page(sort=sort, mature=True)
    pages = [catalog.page(page=n, sort=sort, mature=True, snapshot=first['snapshot']) for n in [1, 2, 3, 4, 5, 6]]
    items = [row for page in pages for row in page['items']]
    assert len(items) == first['total'] == 130
    assert len({row['id'] for row in items}) == 130
    assert all(len(page['items']) == 24 for page in pages[:-1])
    assert [row['id'] for row in items[:4]] == ['truyenqq-0', 'mangadex-0', 'truyenqq-1', 'mangadex-1']
    assert catalog.page(page=5, sort=sort, mature=True, snapshot=first['snapshot'])['items'] == pages[4]['items']


def test_both_sources_must_be_ready(tmp_path):
    store = CatalogStore(tmp_path / 'public.sqlite3')
    store.replace_source('truyenqq', [{'id': 'qq', 'title': 'QQ'}], 'one')
    with pytest.raises(CatalogPreparing):
        store.page()


def test_shared_filters_before_paging_and_snapshot_cannot_bypass_moderation(catalog):
    first = catalog.page(mature=True)
    filtered = catalog.page(genres=[['isekai', 'xuyen-khong'], ['action']], year=2026, status='ongoing', min_rating=4,
        hidden=['truyenqq-1'], snapshot=first['snapshot'])
    assert filtered['snapshot'] != first['snapshot']
    assert [row['id'] for row in filtered['items']] == ['mangadex-1']
    assert catalog.page(genres=[['impossible']])['total'] == 0
    assert catalog.page(year=2025)['total'] == 0
    assert catalog.page(status='completed')['total'] == 0
    assert len(catalog.page(keyword='truyện 12', mature=True)['items']) > 0


def test_live_updates_do_not_move_frozen_pages_and_persist_across_reopen(catalog):
    first = catalog.page(mature=True, sort='latest')
    before = catalog.page(page=2, mature=True, sort='latest', snapshot=first['snapshot'])
    catalog.observe('mangadex', [{'id': 'new-title', 'title': 'Mới', 'updated': 99999}])
    after = CatalogStore(catalog.path).page(page=2, mature=True, sort='latest', snapshot=first['snapshot'])
    assert before == after
    assert catalog.page(mature=True, sort='latest', keyword='Mới')['items'][0]['id'] == 'new-title'
    with catalog.connection() as db:
        assert db.execute('PRAGMA max_page_count').fetchone()[0] <= 32768
        assert db.execute('PRAGMA cache_size').fetchone()[0] == -2048


def test_vietnamese_natural_alphabet_not_lexical_digit_order(tmp_path):
    store = CatalogStore(tmp_path / 'public.sqlite3')
    store.replace_source('truyenqq', [{'id': str(i), 'title': name} for i, name in enumerate(['Đời 2', 'Đời 10', 'Âm', 'Ăn', 'Anh'])], 'qq')
    store.replace_source('mangadex', [{'id': 'b', 'title': 'Bình'}], 'mdx')
    assert [row['title'] for row in store.page(sort='alphabetical')['items']] == ['Anh', 'Ăn', 'Âm', 'Bình', 'Đời 2', 'Đời 10']


def test_decorative_unicode_digits_in_real_source_titles_do_not_abort_catalog(catalog):
    catalog.observe('truyenqq', [{'id': 'decorative', 'title': 'Truyện ⑨ ² ½', 'updated': 1}])
    assert catalog.page(sort='alphabetical', mature=True)['total'] == 131


def test_first_page_reuses_current_order_until_actual_public_catalog_changes(catalog, monkeypatch):
    import time
    original = time.time()
    first = catalog.page(sort='latest', mature=True)
    monkeypatch.setattr('fastapi_app.services.mixed_catalog_store.time.time', lambda: original + 60)
    assert catalog.page(sort='latest', mature=True)['snapshot'] == first['snapshot']
    catalog.observe('mangadex', [{'id': 'fresh', 'title': 'Mới', 'updated': 999999}])
    latest = catalog.page(sort='latest', mature=True)
    assert latest['snapshot'] != first['snapshot']
    assert latest['items'][0]['id'] == 'fresh'
