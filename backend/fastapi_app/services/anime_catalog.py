"""Metadata-only film catalog: group/filter/order before taking a 24-item page.

Builds from the loopback APIs, which retain their own content filters. Never
loads watch pages, playlists, images or media. Complete indexes are published
atomically; browsing an existing index does not wait for upstream refreshes.
"""
import asyncio
from collections import defaultdict
from copy import deepcopy
from functools import lru_cache
import json
import math
import os
from pathlib import Path
import re
import subprocess
import threading
import time
import unicodedata

from fastapi import HTTPException

from serverless_runtime import create_task
from fastapi_app.services.request_coalescing import coalesce_reads

ROOT = Path(os.environ.get('ANIME_CATALOG_DIR') or Path(__file__).resolve().parents[2] / '.anime-catalog')
FIELDS = ('slug', 'title', 'name', 'altTitle', 'originTitle', 'poster', 'backdrop', 'year', 'quality',
          'lang', 'episodeLabel', 'episodeCount', 'episode', 'episodeNumber', 'status', 'type',
          'genres', 'countries', 'studios', 'publishedAt', 'updatedAt', 'rating', 'imdb')
_files = {}
_tasks = set()
_metrics = None
_retry_after = {}
_limits = {}
_sort_lock = threading.Lock()


def normalise(value):
    value = unicodedata.normalize('NFD', str(value or '').casefold().replace('đ', 'd'))
    return ' '.join(''.join(c for c in value if unicodedata.category(c) != 'Mn').split())


@lru_cache(maxsize=8192)
def title_key(value):
    # Vietnamese alphabet order, with natural ordering for numbered titles.
    alphabet = 'aăâbcdđeêfghijklmnoôơpqrstuưvwxyz'
    weights = {c: index + 10 for index, c in enumerate(alphabet)}
    value = unicodedata.normalize('NFC', str(value or '').casefold())
    value = re.sub(r'[^\w\s]|_', '', value)
    parts = []
    for part in re.split(r'(\d+)', value):
        if part.isdigit():
            parts.append((0, int(part)))
        elif part:
            letters = []
            for char in part:
                # Drop tone marks, preserving the distinct Vietnamese vowels.
                decomposed = unicodedata.normalize('NFD', char)
                base = unicodedata.normalize('NFC', ''.join(c for c in decomposed if c not in '\u0300\u0301\u0303\u0309\u0323'))
                letters.append(1 if char.isspace() else weights.get(base, ord(char) + 100))
            parts.append((1, tuple(letters)))
    return tuple(parts)


@lru_cache(maxsize=4)
def _cached_alphabetical_ranks(titles):
    # Use the same collation as the existing browser template. Cache by title
    # set, so pagination and counter updates never start another process.
    script = """const fs=require('node:fs');
const titles=JSON.parse(fs.readFileSync(0,'utf8'));
const c=new Intl.Collator('vi',{sensitivity:'base',numeric:true,ignorePunctuation:true});
titles.sort(c.compare);
let group=0,previous=null;
process.stdout.write(JSON.stringify(titles.map(title=>{
  if(previous!==null && c.compare(previous,title)!==0)group++;
  previous=title;return [title,group];
})));"""
    try:
        result = subprocess.run(['node', '--input-type=commonjs', '-e', script], input=json.dumps(titles), text=True, encoding='utf8',
                                capture_output=True, timeout=3, check=True)
        ranks = dict(json.loads(result.stdout))
        if set(ranks) != set(titles) or any(not isinstance(rank, int) for rank in ranks.values()):
            return None
        return ranks
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        return None


def _alphabetical_ranks(titles):
    with _sort_lock:
        return _cached_alphabetical_ranks(titles)


def _card(row, source, rank):
    if not isinstance(row, dict) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,240}', str(row.get('slug') or '')):
        return None
    item = {key: deepcopy(row[key]) for key in FIELDS if row.get(key) is not None}
    item.update(catalogSource=source, sourceRank=rank)
    return item


def _load(source):
    path = ROOT / (source + '.json')
    try:
        stamp = path.stat().st_mtime_ns
        saved = _files.get(source)
        if saved and saved[0] == stamp:
            return saved[1]
        data = json.loads(path.read_text(encoding='utf8'))
        if data.get('version') != 1 or not data.get('complete') or not isinstance(data.get('items'), list):
            return None
        _files[source] = (stamp, data)
        return data
    except (OSError, ValueError, TypeError):
        return None


def _save(source, data):
    ROOT.mkdir(parents=True, exist_ok=True)
    path = ROOT / (source + '.json')
    temporary = path.with_suffix(f'.{os.getpid()}.tmp')
    temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')), encoding='utf8')
    os.replace(temporary, path)
    _files.pop(source, None)


def _lock(source):
    ROOT.mkdir(parents=True, exist_ok=True)
    path = ROOT / (source + '.lock')
    try:
        if path.exists() and time.time() - path.stat().st_mtime > 1200:
            path.unlink(missing_ok=True)
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        return path
    except FileExistsError:
        return None


async def rebuild(source, reader, *, full=True):
    """At most two concurrent metadata reads; failed builds leave the old index intact."""
    lock = await asyncio.to_thread(_lock, source)
    if lock is None:
        return False
    try:
        old = await asyncio.to_thread(_load, source)
        key = (asyncio.get_running_loop(), 'adult' if source == 'adult' else 'anime')
        slots = _limits.setdefault(key, asyncio.Semaphore(2))
        async def fetch(number):
            for attempt in range(3):
                try:
                    async with slots:
                        data = await reader('browse', f'page={number}')
                    if not isinstance(data.get('items'), list):
                        raise ValueError('Invalid catalog page')
                    return data
                except (HTTPException, OSError, ValueError):
                    if attempt == 2:
                        raise
                    await asyncio.sleep(attempt + 1)
        first = await fetch(1)
        # A source outage may return a partial snapshot. It must not replace a complete live index.
        if first.get('offline') or first.get('source') == 'snapshot':
            return False
        total = max(1, int(first.get('totalPages') or 1))
        if total > 1000:
            raise ValueError('Unexpected catalog size')
        full = full or old is None
        pages = [first]
        last = total if full else min(total, 2)
        for start in range(2, last + 1, 2):
            results = await asyncio.gather(*(fetch(p) for p in range(start, min(start + 2, last + 1))))
            if any(r.get('offline') or r.get('source') == 'snapshot' or not isinstance(r.get('items'), list) for r in results):
                return False
            pages.extend(results)
        found = {}
        for page_index, data in enumerate(pages):
            if int(data.get('page') or page_index + 1) != page_index + 1:
                raise ValueError('Upstream returned the wrong catalog page')
            for index, raw in enumerate(data.get('items') or []):
                row = _card(raw, source, page_index * 24 + index)
                if row and row['slug'] not in found:
                    found[row['slug']] = row
        if not full:
            # Keep every older title; new head entries precede the previous tail.
            for row in old['items']:
                if row['slug'] not in found:
                    row = deepcopy(row)
                    row['sourceRank'] = len(found)
                    found[row['slug']] = row
        if source == 'anime':
            try:
                snapshots = await reader('snapshots', '')
                for saved in snapshots.get('movies') or []:
                    target = found.get(saved.get('slug'))
                    if target:
                        for field in ('genres', 'year', 'rating', 'episodeCount'):
                            if not target.get(field) and saved.get(field):
                                target[field] = deepcopy(saved[field])
            except (HTTPException, OSError, ValueError):
                pass
        now = time.time()
        for rank, row in enumerate(found.values()):
            row['sourceRank'] = rank
        await asyncio.to_thread(_save, source, {'version': 1, 'complete': True, 'refreshedAt': now,
            'builtAt': now if full else old['builtAt'], 'items': list(found.values())})
        return True
    finally:
        lock.unlink(missing_ok=True)


def _background(source, reader, full):
    if time.monotonic() < _retry_after.get(source, 0):
        return
    _retry_after[source] = time.monotonic() + 60
    async def refresh():
        try:
            await rebuild(source, reader, full=full)
        except Exception:
            # Existing complete indexes remain usable during provider failures.
            pass
    task = create_task(refresh())
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


async def indexed(source, reader):
    data = await asyncio.to_thread(_load, source)
    if not data:
        _background(source, reader, True)
        raise HTTPException(503, 'Đang chuẩn bị danh mục phim. Vui lòng thử lại sau.', headers={'Retry-After': '5'})
    if time.time() - data['refreshedAt'] > 120:
        _background(source, reader, time.time() - data['builtAt'] > 86400)
    return data['items']


async def indexed_year(year, reader):
    # This provider's main listing omits release years. Its year listing is the
    # authority; join its slugs to existing card metadata instead of guessing
    # years or fetching every individual detail page.
    async def year_reader(path, query=''):
        return await reader(path, query + '&year=' + str(year) if path == 'browse' else query)
    rows = await indexed('anime-year-' + str(year), year_reader)
    main = await asyncio.to_thread(_load, 'anime')
    known = {row['slug']: row for row in (main or {}).get('items', [])}
    result = []
    for row in rows:
        saved = known.get(row['slug'], {})
        item = {**saved, **row, 'catalogSource': 'anime', 'year': int(year)}
        if not item.get('genres'):
            item['genres'] = saved.get('genres') or []
        result.append(item)
    return result


def grouped(rows):
    groups = {}
    for row in rows:
        source = row['catalogSource']
        title = ' '.join(unicodedata.normalize('NFKC', str(row.get('title') or row.get('name') or row['slug'])).casefold().split())
        key = (source, title if source == 'adult' else row['slug'])
        prior = groups.get(key)
        if prior is None:
            groups[key] = dict(row)
            groups[key]['episodeSlugs'] = [row['slug']]
            continue
        if row['slug'] in prior['episodeSlugs']:
            continue
        slugs = prior['episodeSlugs'] + [row['slug']]
        rank = min(prior['sourceRank'], row['sourceRank'])
        previous_number = _number(prior.get('episodeNumber') or prior.get('episode'))
        number = _number(row.get('episodeNumber') or row.get('episode'))
        chosen = dict(row if number > previous_number else prior)
        chosen['genres'] = list({g['slug']: g for g in (prior.get('genres') or []) + (row.get('genres') or []) if isinstance(g, dict) and g.get('slug')}.values())
        chosen.update(episodeSlugs=slugs, sourceRank=rank, episodeCount=len(slugs))
        groups[key] = chosen
    return list(groups.values())


def _number(value):
    try:
        result = float(value or 0)
        return result if math.isfinite(result) else 0
    except (ValueError, TypeError):
        return 0


def bounded_home(data):
    def take(rows, maximum):
        found = {}
        for row in rows:
            if isinstance(row, dict) and row.get('slug') and row['slug'] not in found:
                found[row['slug']] = dict(row)
                if len(found) == maximum:
                    break
        return list(found.values())
    result = {**data, 'hero': take(data.get('hero') or [], 10)}
    result['sections'] = []
    for section in data.get('sections') or []:
        cards = take(section.get('cards') or [], 12)
        result['sections'].append({**section, 'cards': cards, 'count': len(cards)})
    return result


def series_rows(title):
    data = _load('adult')
    if data is None:
        return None
    wanted = ' '.join(unicodedata.normalize('NFKC', str(title or '')).casefold().split())
    return [dict(row) for row in data['items'] if ' '.join(unicodedata.normalize('NFKC', str(row.get('title') or row.get('name') or '')).casefold().split()) == wanted]


@coalesce_reads
async def metrics(db):
    global _metrics
    if _metrics and time.monotonic() - _metrics[0] < 60:
        return _metrics[1]
    def read(table, fields):
        rows = []
        for offset in range(0, 20000, 1000):
            page = db.table(table).select(fields).like('manga_slug', 'anime--%').range(offset, offset + 999).execute().data or []
            rows.extend(page)
            if len(page) < 1000:
                return rows
        raise ValueError('Catalog counters exceed bounded scan')
    try:
        ratings, views = await asyncio.gather(asyncio.to_thread(read, 'ratings', 'user_id,manga_slug,score,updated_at'),
            asyncio.to_thread(read, 'manga_views', 'manga_slug,views'))
        buckets = defaultdict(dict)
        for row in ratings:
            key = (row.get('manga_slug') or '')[7:]
            user = row.get('user_id')
            entry = (str(row.get('updated_at') or ''), _number(row.get('score')))
            if user and (user not in buckets[key] or entry[0] >= buckets[key][user][0]):
                buckets[key][user] = entry
        result = {key: {'average': round(sum(score for _, score in users.values()) / len(users), 1), 'count': len(users)} for key, users in buckets.items()}
        for row in views:
            result.setdefault((row.get('manga_slug') or '')[7:], {}).update(views=max(0, _number(row.get('views'))))
        _metrics = (time.monotonic(), result)
        return result
    except Exception:
        if _metrics:
            return _metrics[1]
        raise HTTPException(503, 'Chưa tải được thống kê phim. Vui lòng thử lại.') from None


def page(rows, *, number=1, sort='latest', keyword='', genres='', year='', status='', min_rating=0, counters=None):
    result = grouped(rows)
    keyword = normalise(keyword)
    wanted = set(filter(None, genres.split(',')))
    for row in result:
        identity = ('adult--' if row['catalogSource'] == 'adult' else '') + row['slug']
        if counters is not None:
            score = counters.get(identity, {})
            row.update(localRating=score.get('average', 0), ratingCount=score.get('count', 0), localViews=score.get('views', 0))
    result = [row for row in result if
        (not keyword or keyword in normalise(' '.join(str(row.get(f) or '') for f in ('title', 'name', 'altTitle', 'originTitle'))))
        and (not wanted or wanted.issubset({g.get('slug') for g in row.get('genres') or [] if isinstance(g, dict)}))
        and (not year or str(row.get('year') or '') == str(year))
        and (not status or ('completed' if row['catalogSource'] == 'adult' or re.search(r'hoàn\s*tất|hoàn\s*thành|full', str(row.get('episodeLabel') or row.get('status') or ''), re.I) else 'ongoing') == status)
        and row.get('localRating', 0) >= min_rating]
    # Latest/relevance is source order, interleaved only when update timestamps are unavailable.
    result.sort(key=lambda row: (row['sourceRank'], row['catalogSource'], row['slug']))
    if sort == 'alphabetical':
        titles = tuple(sorted({str(row.get('title') or row.get('name') or '') for row in result}))
        ranks = _alphabetical_ranks(titles)
        result.sort(key=lambda row: (ranks[str(row.get('title') or row.get('name') or '')] if ranks is not None
            else title_key(row.get('title') or row.get('name') or ''), row['catalogSource'], row['slug']))
    elif sort == 'popular':
        result.sort(key=lambda row: -row.get('localViews', 0))
    elif sort == 'rating':
        result.sort(key=lambda row: (-row.get('localRating', 0), -row.get('ratingCount', 0)))
    count = len(result)
    items = result[(number - 1) * 24:number * 24]
    for row in items:
        for field in ('sourceRank', 'episodeSlugs'):
            row.pop(field, None)
    return {'items': items, 'page': number, 'totalPages': max(1, math.ceil(count / 24)), 'totalCount': count, 'itemCount': len(items)}
