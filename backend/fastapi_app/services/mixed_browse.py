"""Shared, disk-bounded QQ + Vietnamese MangaDex catalog.

Source manifests are prepared out of the reader's request. Browsing reads only
the local index; observing an existing source response needs no extra fetch.
"""
import asyncio
from collections import defaultdict
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import json
import logging
import os
from pathlib import Path
import threading
import time

from serverless_runtime import create_task
from fastapi_app.services.mixed_catalog_store import CatalogPreparing, CatalogStore, slug
from fastapi_app.services.request_coalescing import coalesce_reads
from fastapi_app.services.catalog_io import run_catalog_io

logger = logging.getLogger(__name__)
_sync_lock = threading.Lock()
_sync_jobs = {}
_next_sync = 0.0
_next_stats = 0.0
_tasks = {}
_qq_next_refresh = 0.0
_qq_tasks = {}
_aliases = {}
_aliases_revision = None
_alias_lock = threading.Lock()


@lru_cache(maxsize=1)
def store():
    serverless = bool(os.getenv('VERCEL')) and os.getenv('STANDBY_READY', '').lower() != 'true'
    default = Path('/tmp/mangahub-mixed') if serverless else Path(__file__).resolve().parents[2] / '.mixed-catalog'
    return CatalogStore(os.getenv('MIXED_CATALOG_PATH', str(default / 'catalog-v2.sqlite3')))


def _stamp(value):
    try:
        return datetime.fromisoformat(str(value).replace('Z', '+00:00')).timestamp()
    except (ValueError, TypeError):
        return 0


def qq_card(raw, observed=None):
    from fastapi_app.services import truyenqq_service as qq
    from fastapi_app.routers.manga import _normalize_otruyen_status, _is_mature_metadata, _is_mature_marker
    mid = qq.full_slug(raw)
    stamp = qq._timestamp(raw.get('updated_at'), observed or raw.get('fetched_at'))
    genres = [qq._genre(value) for value in raw.get('genres', [])]
    # Same year rule as existing QQ cards: explicit metadata, then update year.
    year = raw.get('year') or (datetime.fromtimestamp(_stamp(stamp), timezone.utc).year if _stamp(stamp) else 0)
    public = {key: raw[key] for key in ('id', 'slug', 'url', 'title', 'cover_urls', 'latest_chapter',
        'alternative_names', 'status', 'genres', 'updated_at') if key in raw}
    return {'id': mid, 'title': raw['title'], 'updated': _stamp(stamp),
        'status': _normalize_otruyen_status(raw.get('status')), 'year': int(year),
        'tags': [item['slug'] for item in genres],
        'mature': _is_mature_metadata('', genres, raw.get('labels', [])) or _is_mature_marker(raw.get('title')),
        'aliases': [mid, str(raw.get('slug') or ''), slug(raw['title'])],
        'search_titles': [str(raw.get('alternative_names') or '')],
        'raw': public, 'observed': observed or raw.get('fetched_at')}


def mdx_card(row):
    from fastapi_app.services import mangadex_service as mdx, mangadex_release_index as index
    relation = index.manga_relation(row)
    attrs = relation.get('attributes') or {}
    title = mdx._pick_title(attrs)
    if not title or not relation.get('id') or (row.get('attributes') or {}).get('translatedLanguage') != 'vi':
        return None
    genres = mdx._extract_genres(attrs)
    stamp = index.release_order(row)[0]
    tags = [slug(value) for value in genres]
    if attrs.get('demographic') or attrs.get('publicationDemographic'):
        tags.append(slug(attrs.get('demographic') or attrs['publicationDemographic']))
    return {'id': relation['id'], 'title': title, 'updated': _stamp(stamp),
        'status': attrs.get('status') or 'ongoing', 'year': int(attrs.get('year') or 0), 'tags': tags,
        'mature': attrs.get('contentRating') in {'erotica', 'pornographic'} or
            any(index._mature_marker(value) for value in [title, *genres]),
        'aliases': [relation['id'], 'mdx-' + relation['id']], 'raw': row,
        'search_titles': [*list((attrs.get('title') or {}).values()),
            *(name for entry in attrs.get('altTitles', []) for name in entry.values())]}


def seed_qq(path):
    value = json.loads(Path(path).read_text(encoding='utf-8'))
    if value.get('source') != 'truyenqq' or not value.get('items') or not value.get('source_pages'):
        raise ValueError('A complete public QQ catalog is required')
    items = [qq_card(row) for row in value['items']]
    if len({row['id'] for row in items}) != len(items):
        raise ValueError('Duplicate QQ identities')
    store().replace_source('truyenqq', items, value['prepared_at'])
    return len(items)


def observe_qq(value):
    """Called only for an already fetched, verified source listing/detail."""
    # Normal source reads must not create a tiny catalog marked complete.
    target = store()
    if not target.version('truyenqq'):
        return
    rows = value.get('items') or []
    if rows:
        cards = [qq_card(row, value.get('fetched_at')) for row in rows]
        previous = target.cards('truyenqq', [card['id'] for card in cards])
        for card in cards:
            old = previous.get(card['id'])
            latest = (card['raw'].get('latest_chapter') or {}).get('number')
            if old and latest is not None and latest == (old.get('raw', {}).get('latest_chapter') or {}).get('number'):
                # Relative "minutes ago" text changes while the same chapter
                # does not. Keep its original observation and release order.
                card['updated'], card['observed'] = old['updated'], old.get('observed')
                card['raw']['updated_at'] = old['raw'].get('updated_at')
        target.observe('truyenqq', cards)


def sync_mangadex(force=False):
    global _next_sync
    if not force and time.monotonic() < _next_sync:
        return
    with _sync_lock:
        if not force and time.monotonic() < _next_sync:
            return
        from fastapi_app.services import mangadex_release_index as index
        target = store()
        version = target.version('mangadex')
        previous = index.cached_snapshot_rows(version) if version and not force else None
        state = index._state()
        if not state or not state.get('ready'):
            raise CatalogPreparing('Vietnamese MangaDex catalog is being prepared')
        if version != state['version']:
            rows = state['rows']
            # A live probe normally changes only a few rows. Reconcile the
            # whole catalog on removal, invalidation or a missing baseline.
            delta = None
            if previous and previous.keys() <= rows.keys():
                delta = [mdx_card(row) for mid, row in rows.items() if previous.get(mid) is not row]
            if delta is not None and all(delta):
                if not target.observe_delta('mangadex', delta, version, state['version']):
                    # Another writer committed first. Recheck on the next
                    # read instead of overwriting its catalog with our view.
                    return
            else:
                del delta
                cards = [card for row in rows.values() if (card := mdx_card(row))]
                target.reconcile('mangadex', cards, state['version'])
        _next_sync = time.monotonic() + 30


def _prepare_page(defer_sync):
    target = store()
    # Cold catalogs and new chronological selections need the current index.
    # A ranked or frozen page can already use both committed sources.
    deferred = defer_sync and bool(target.version('mangadex') and target.version('truyenqq'))
    if not deferred:
        sync_mangadex()
    return target, deferred, target.version('statistics')


def _schedule_index_sync():
    loop = asyncio.get_running_loop()
    if loop in _sync_jobs or time.monotonic() < _next_sync:
        return

    async def refresh():
        try:
            await asyncio.to_thread(sync_mangadex)
        except Exception as error:
            logger.warning('Mixed index refresh deferred (%s)', type(error).__name__)

    task = create_task(refresh())
    _sync_jobs[loop] = task
    task.add_done_callback(lambda done: _sync_jobs.pop(loop, None))


def alias_lookup():
    # Parallel cards/statistics reads share one decoded map on a 1 GiB VPS.
    with _alias_lock:
        return _alias_lookup()


def _alias_lookup():
    global _aliases, _aliases_revision
    target = store()
    revision = (str(target.path), target.revision())
    if revision == _aliases_revision:
        return _aliases
    matches = {}
    for source, mid, aliases in target.identities():
        identity = (source, mid)
        for value in [mid, *aliases]:
            if value:
                key = str(value).strip().lower()
                if matches.setdefault(key, identity) != identity:
                    matches[key] = None
    # Ambiguous legacy titles never inherit somebody else's counters.
    result = {key: value for key, value in matches.items() if value is not None}
    _aliases, _aliases_revision = result, revision
    return result


def warm_index():
    if not store().version('truyenqq'):
        return False
    sync_mangadex()
    alias_lookup()
    return True


def refresh_statistics(db):
    global _next_stats
    from fastapi_app.services.mangadex_browse import _rows
    from fastapi_app.services import card_metadata
    from fastapi_app.routers.ratings import _aggregate_rows_by_user
    aliases = alias_lookup()
    views = list(_rows(db, 'manga_views', 'manga_slug,views', 'manga_slug'))
    scores = list(_rows(db, 'ratings', 'user_id,manga_slug,score,updated_at', 'manga_slug'))
    unknown = {str(row.get('manga_slug') or '').strip().lower() for row in [*views, *scores]} - aliases.keys()
    # Read verified historical OTruyen -> QQ matches from the existing cache;
    # do not resolve each title over the network during a browse request.
    for start in range(0, len(unknown), 64):
        group = sorted(unknown)[start:start + 64]
        cached = card_metadata.cache.get_many([key for identifier in group for key in card_metadata.metadata_keys(identifier)])
        for identifier in group:
            label = card_metadata.cached_metadata(identifier, cached)
            if label and label.get('source') == 'truyenqq' and label.get('slug') in aliases:
                aliases[identifier] = aliases[label['slug']]
    aggregated, ratings = {}, defaultdict(list)
    for row in views:
        identity = aliases.get(str(row.get('manga_slug') or '').strip().lower())
        if identity:
            data = aggregated.setdefault(identity, {'source': identity[0], 'id': identity[1], 'views': 0})
            data['views'] += max(0, int(row.get('views') or 0))
    for row in scores:
        identity = aliases.get(str(row.get('manga_slug') or '').strip().lower())
        if identity:
            ratings[identity].append(row)
    for identity, rows in ratings.items():
        avg, count = _aggregate_rows_by_user(rows)
        aggregated.setdefault(identity, {'source': identity[0], 'id': identity[1]}).update(average=avg, count=count)
    values = sorted(aggregated.values(), key=lambda row: (row['source'], row['id']))
    version = hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()
    store().replace_statistics(values, version)
    _next_stats = time.monotonic() + 60


@coalesce_reads
async def _read_statistics(db):
    try:
        await asyncio.wait_for(asyncio.to_thread(refresh_statistics, db), 8)
    except Exception as error:
        raise RuntimeError('Combined catalog statistics temporarily unavailable') from error


def _schedule_stats(db):
    loop = asyncio.get_running_loop()
    if loop in _tasks:
        return
    async def refresh():
        try:
            await _read_statistics(db)
        except Exception as error:
            logger.warning('Mixed catalog statistics deferred (%s)', type(error).__name__)
    task = create_task(refresh())
    _tasks[loop] = task
    task.add_done_callback(lambda done: _tasks.pop(loop, None))


def _refresh_qq_on_demand():
    """At most one shared latest-page refresh/minute while this tab is used.

    This is catalog freshness, not a provider-health poll. The existing QQ
    cache/coalescing/reader authorization remains responsible for source I/O.
    """
    global _qq_next_refresh
    loop = asyncio.get_running_loop()
    if time.monotonic() < _qq_next_refresh or loop in _qq_tasks:
        return
    _qq_next_refresh = time.monotonic() + 60
    async def refresh():
        try:
            from fastapi_app.services import truyenqq_service as qq
            await asyncio.wait_for(qq.get_list('truyen-moi', 1), 8)
        except Exception as error:
            logger.debug('Mixed latest QQ refresh deferred (%s)', type(error).__name__)
    task = create_task(refresh())
    _qq_tasks[loop] = task
    task.add_done_callback(lambda done: _qq_tasks.pop(loop, None))


def genre_groups(values):
    from fastapi_app.routers.manga import _MANGADEX_TAG_ALIAS_TO_SLUG
    families = defaultdict(set)
    extra = {'di-gioi': 'isekai', 'huyen-huyen': 'fantasy', 'gia-tuong': 'fantasy',
        'trong-sinh': 'reincarnation', 'shonen': 'shounen', 'shojo': 'shoujo',
        'girls-love': 'shoujo-ai', 'boys-love': 'shounen-ai', 'science-fiction': 'sci-fi'}
    mapping = {**_MANGADEX_TAG_ALIAS_TO_SLUG, **extra}
    for alias, canonical in mapping.items():
        families[canonical].update([canonical, alias])
    return [sorted(families.get(mapping.get(slug(value), slug(value)), {slug(value)})) for value in values]


async def page(*, db, hidden, catalog=None, **options):
    from fastapi_app.services import mangadex_service as mdx, truyenqq_service as qq
    ranked = options.get('sort', 'popular') in ('popular', 'rating')
    target, deferred, stats = await run_catalog_io(_prepare_page, ranked or bool(options.get('snapshot')))
    if not stats:
        await _read_statistics(db)
    # Moderation is applied before pagination and bound to each selection.
    aliases = await run_catalog_io(alias_lookup) if hidden else {}
    hidden_ids = {aliases[key][1] for key in hidden if key in aliases} | set(hidden)
    options['hidden'] = sorted(hidden_ids)
    options['genres'] = genre_groups(options.get('genres', []))
    if hasattr(catalog, "mixed_page"):
        result = await catalog.mixed_page(target, options)
    else:
        result = await run_catalog_io((catalog or target).page, **options)
    # Let the requested window finish before scheduling competing writers.
    if deferred:
        _schedule_index_sync()
    if stats and time.monotonic() >= _next_stats:
        _schedule_stats(db)
    _refresh_qq_on_demand()
    visible_mdx = [card['id'] for card in result['items'] if card.get('raw', {}).get('relationships') is not None]
    # Reuse the current thumbnail references so warm mixed cards take exactly
    # the existing image path. No additional metadata/source request is made.
    # These caches use independent keys. Overlap their I/O without fetching
    # any extra covers or changing the ordering selected by the catalog.
    hints = {}
    prepared = {
        index: qq._item(card['raw'], card.get('observed'), cover_hints=hints)
        for index, card in enumerate(result['items'])
        if card.get('raw', {}).get('relationships') is None
        and not (card.get('source') in ('damconuong', 'fapmanga') and catalog is not None)
    }
    keys = [f'mangadex:cover-url:v2:{mid}{suffix}' for mid in visible_mdx for suffix in ('', ':stale')]
    if keys and hints:
        cover_refs, _ = await asyncio.gather(
            run_catalog_io(mdx.cache.get_many, keys),
            run_catalog_io(qq._store_cover_hints, hints),
        )
    else:
        cover_refs = await run_catalog_io(mdx.cache.get_many, keys) if keys else {}
        if hints:
            await run_catalog_io(qq._store_cover_hints, hints)
    items = []
    for index, card in enumerate(result['items']):
        if card.get('source') in ('damconuong', 'fapmanga') and catalog is not None:
            item = card['raw']
        elif card.get('raw', {}).get('relationships') is not None:
            row = card['raw']
            from fastapi_app.services.mangadex_release_index import manga_relation, release_order
            attrs = manga_relation(row).get('attributes') or {}
            cover = next((url for suffix in ('', ':stale')
                if (url := mdx._valid_cover_url(card['id'], cover_refs.get(f"mangadex:cover-url:v2:{card['id']}{suffix}")))), '')
            manga = mdx._parse_manga(attrs, card['id'], authors=[], artists=[],
                cover_url=cover or f"/api/manga/mangadex-cover/{card['id']}")
            stamp = release_order(row)[0]
            manga['local_last_published_at'] = stamp
            item = mdx._to_legacy_item(manga)
            chapter = row.get('attributes') or {}
            item['chaptersLatest'] = [{'chapter_api_data': row['id'], 'chapter_name': chapter.get('chapter'),
                'chapter_title': chapter.get('title') or '', 'publish_at': stamp, 'translated_language': 'vi'}]
            item['year'] = attrs.get('year')
        else:
            item = prepared[index]
        item.update(views=card['views'], local_view_count=card['views'], view_count=card['views'],
            rating_average=card['rating_average'], rating_count=card['rating_count'])
        items.append(item)
    return {'data': {'items': items, 'feed_snapshot': result['snapshot'],
        'params': {'pagination': {'totalItems': result['total'], 'totalItemsPerPage': result['limit'],
            'currentPage': result['page'], 'totalPages': result['pages']}}}}
