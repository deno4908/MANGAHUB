"""Authenticated gateway to the loopback-only anime source services."""
import asyncio
import os
import re
import unicodedata

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from redis.exceptions import RedisError

from redis_runtime import security_client
from fastapi_app.services.request_coalescing import coalesce_reads
from fastapi_app.dependencies import get_supabase_public
from fastapi_app.services import anime_catalog

SOURCE = 'http://127.0.0.1:3330/api/'
ADULT_SOURCE = os.environ.get('ADULT_ANIME_SOURCE', 'http://127.0.0.1:3320/api/')
if not ADULT_SOURCE.endswith('/'):
    ADULT_SOURCE += '/'
SLUG = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{0,240}$')
ADULT_VARIANT = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$')
PLAY_ORIGINS = {'https://anime.mangahub.art', 'https://mangahub.art', 'https://anime.mangahub.cloud', 'https://mangahub.cloud'}
client = httpx.AsyncClient(trust_env=False, follow_redirects=False,
    timeout=httpx.Timeout(18, connect=2), limits=httpx.Limits(max_connections=12, max_keepalive_connections=6))
adult_client = httpx.AsyncClient(trust_env=False, follow_redirects=False,
    timeout=httpx.Timeout(35, connect=2), limits=httpx.Limits(max_connections=12, max_keepalive_connections=6))
# Keep image downloads and background catalog refreshes out of the detail queue.
# The two loopback providers already retry transient failures themselves.
detail_client = httpx.AsyncClient(trust_env=False, follow_redirects=False,
    timeout=httpx.Timeout(13, connect=2, pool=2), limits=httpx.Limits(max_connections=8, max_keepalive_connections=4))

def _consume(viewer, family, maximum):
    db = security_client()
    if db is None:
        raise HTTPException(503, 'Dịch vụ bảo vệ phiên tạm thời không khả dụng.')
    key = f'mh:anime:rate:{family}:{viewer}'
    count = db.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n", 1, key)
    if int(count) > maximum:
        raise HTTPException(429, 'Bạn thao tác quá nhanh. Vui lòng thử lại sau.', headers={'Retry-After': '60'})

async def viewer(request: Request):
    user = getattr(request.state, 'api_user', None)
    if not user or not user.get('id'):
        raise HTTPException(401, 'Vui lòng đăng nhập để xem anime.')
    path = request.url.path
    family, maximum = ('play', 40) if '/play/' in path else ('image', 720) if path.endswith('/image') else ('catalog', 240)
    try:
        await asyncio.to_thread(_consume, user['id'], family, maximum)
    except RedisError:
        raise HTTPException(503, 'Dịch vụ bảo vệ phiên tạm thời không khả dụng.') from None
    return user

router = APIRouter(dependencies=[Depends(viewer)])

def private(data):
    return JSONResponse(data, headers={'Cache-Control': 'private, no-store', 'CDN-Cache-Control': 'no-store', 'Vary': 'Authorization, Cookie'})

async def _watch_metadata(base, path):
    try:
        response = await detail_client.get(base + path, params={'warm': '0'})
        if response.status_code in (404, 451):
            raise HTTPException(404, 'Không tìm thấy nội dung.')
        if response.status_code != 200:
            raise HTTPException(503, 'Nguồn phim tạm thời không khả dụng.')
        if len(response.content) > 4 * 1024 * 1024:
            raise HTTPException(502, 'Dữ liệu phim không hợp lệ.')
        data = response.json()
        if not isinstance(data, dict):
            raise ValueError
        return data
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, 'Chưa tải được thông tin phim. Vui lòng thử lại.') from None

@coalesce_reads
async def read(path: str, query: str = ''):
    if path.startswith('watch/'):
        return await _watch_metadata(SOURCE, path)
    response = None
    for attempt in range(2):
        try:
            response = await client.get(SOURCE + path, params=query)
            if response.status_code == 404:
                raise HTTPException(404, 'Không tìm thấy anime hoặc tập phim.')
            if response.status_code < 500:
                break
        except httpx.HTTPError:
            response = None
        if attempt == 0:
            await asyncio.sleep(0.25)
    try:
        if response is None:
            raise httpx.HTTPError('anime source unavailable')
        if response.status_code >= 400:
            raise HTTPException(503, 'Nguồn anime tạm thời không khả dụng. Vui lòng thử lại.')
        if len(response.content) > 4 * 1024 * 1024:
            raise HTTPException(502, 'Dữ liệu anime không hợp lệ.')
        return response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, 'Chưa kết nối được nguồn anime. Vui lòng thử lại.') from None

def checked(slug):
    if not SLUG.fullmatch(slug):
        raise HTTPException(404)
    return slug

def _check_play_origin(request: Request):
    origin = request.headers.get('origin')
    if origin and origin not in PLAY_ORIGINS:
        raise HTTPException(403)

# ── Opt-in 18+ source (admin only, loopback-only service) ──────────────────
def adult_admin(request: Request):
    user = getattr(request.state, 'api_user', None)
    if not user or not user.get('id') or str(user.get('role') or '').lower() != 'admin':
        # Hidden content must look absent to everyone else, including direct URLs.
        raise HTTPException(404, 'Không tìm thấy nội dung.')
    return user

@coalesce_reads
async def read_adult(path: str, query: str = ''):
    if path.startswith('watch/'):
        return await _watch_metadata(ADULT_SOURCE, path)
    response = None
    for attempt in range(2):
        try:
            response = await adult_client.get(ADULT_SOURCE + path, params=query)
            if response.status_code in (404, 451):
                raise HTTPException(404, 'Không tìm thấy nội dung.')
            if response.status_code < 500:
                break
        except httpx.HTTPError:
            response = None
        if attempt == 0:
            await asyncio.sleep(0.25)
    try:
        if response is None:
            raise httpx.HTTPError('adult source unavailable')
        if response.status_code >= 400:
            raise HTTPException(503, 'Nguồn nội dung 18+ tạm thời không khả dụng. Vui lòng thử lại.')
        if len(response.content) > 4 * 1024 * 1024:
            raise HTTPException(502, 'Dữ liệu nội dung 18+ không hợp lệ.')
        return response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, 'Chưa kết nối được nguồn nội dung 18+. Vui lòng thử lại.') from None

def _normalise_title(value):
    text = str(value or '').lower().replace('đ', 'd')
    text = unicodedata.normalize('NFD', text)
    return ''.join(char for char in text if unicodedata.category(char) != 'Mn').strip()

def _adult_episode_row(row):
    fields = ('slug', 'title', 'episode', 'episodeNumber', 'poster', 'backdrop', 'year', 'views', 'likes', 'genres')
    return {field: row[field] for field in fields if row.get(field) is not None}

async def adult_series(data):
    episode = data.get('episode') or {}
    series = []
    title = str(episode.get('title') or '')[:120]
    if title:
        try:
            indexed = await asyncio.to_thread(anime_catalog.series_rows, episode.get('title') or '')
            if indexed:
                listing = {'items': indexed}
            else:
                # A new release might not be indexed yet. An optional search
                # must not block the current episode for a full source timeout.
                listing = await asyncio.wait_for(
                    read_adult('browse', str(httpx.QueryParams(dict(page=1, q=title)))), timeout=0.8)
            target = _normalise_title(episode.get('title') or '')
            for row in listing.get('items') or []:
                if isinstance(row, dict) and row.get('slug') and _normalise_title(row.get('title')) == target:
                    series.append(_adult_episode_row(row))
        except (HTTPException, asyncio.TimeoutError):
            series = []
    if not any(row.get('slug') == episode.get('slug') for row in series):
        series.append(_adult_episode_row(episode))
    def order(row):
        number = row.get('episodeNumber') or row.get('episode')
        try:
            number = float(number)
        except (ValueError, TypeError):
            number = 0
        return (number, str(row.get('slug') or ''))
    series.sort(key=order)
    return series

async def adult_playlist(slug: str, variant: str):
    response = None
    for attempt in range(2):
        try:
            response = await adult_client.get(ADULT_SOURCE + 'hls/' + slug + '/' + variant + '.m3u8')
            if response.status_code < 500:
                break
        except httpx.HTTPError:
            response = None
        if attempt == 0:
            await asyncio.sleep(0.3)
    if response is None:
        raise HTTPException(503, 'Chưa kết nối được nguồn phát 18+. Vui lòng thử lại.')
    text = response.text
    # 451 is the source guard for blocked titles. Treat it as missing; do not retry or rewrite it.
    if response.status_code in (404, 451):
        raise HTTPException(404, 'Không tìm thấy chất lượng đã chọn cho phim này.')
    if response.status_code != 200 or len(response.content) > 2 * 1024 * 1024 or '#EXTM3U' not in text[:240]:
        raise HTTPException(503, 'Nguồn phát 18+ tạm thời không khả dụng. Vui lòng thử lại.')
    return text

def _playlist_host(text: str) -> str:
    for line in text.splitlines():
        value = line.strip()
        if not value or value.startswith('#'):
            continue
        try:
            parsed = httpx.URL(value)
        except (httpx.InvalidURL, TypeError):
            return ''
        return parsed.host or '' if parsed.scheme == 'https' else ''
    return ''

async def enrich_cards(data):
    # Snapshot metadata is read locally in one request, never N upstream pages.
    try:
        snapshots = await read('snapshots')
    except HTTPException:
        return data
    known = {row['slug']: row for row in snapshots.get('movies', []) if row.get('slug')}
    def fill(row):
        saved = known.get(row.get('slug'), {})
        if not row.get('genres'):
            row['genres'] = saved.get('genres', [])
        if not (row.get('rating') or row.get('imdb')):
            row['rating'] = saved.get('rating') or 0
        if not row.get('year'):
            row['year'] = saved.get('year')
        return row
    for row in data.get('hero', []) + data.get('items', []) + data.get('related', []):
        fill(row)
    for section in data.get('sections', []):
        for row in section.get('cards', []):
            fill(row)
    if data.get('slug'):
        fill(data)
    return data

@router.get('/home')
async def home():
    return private(await enrich_cards(anime_catalog.bounded_home(await read('home'))))

@router.get('/genres')
async def genres():
    return private(await read('genres'))

@router.get('/random')
async def random():
    return private(await read('random'))

@router.get('/browse')
async def browse(page: int = Query(1, ge=1, le=10000), q: str = Query('', max_length=120),
                 category: str = Query('phim-moi', pattern=r'^(phim-moi|phim-bo|phim-le|phim-chieu-rap|hoat-hinh)$'),
                 genre: str = Query('', max_length=100), country: str = Query('', max_length=80),
                 year: str = Query('', pattern=r'^(19\d{2}|20\d{2})?$'), sort: str = Query('', max_length=30)):
    # Rating and A-Z ordering are applied by the UI; never forward unsupported sort values upstream.
    upstream_sort = sort if sort in {'popular', 'latest'} else ''
    params = httpx.QueryParams(dict(page=page, q=q, category=category, genre=genre, country=country, year=year, sort=upstream_sort))
    return private(await enrich_cards(await read('browse', str(params))))


@router.get('/catalog')
async def catalog(request: Request, page: int = Query(1, ge=1, le=10000),
                  source: str = Query('all', pattern=r'^(all|anime|adult)$'),
                  include_adult: bool = False, sort: str = Query('latest', pattern=r'^(latest|popular|rating|alphabetical)$'),
                  q: str = Query('', max_length=120), genre: str = Query('', max_length=500),
                  year: str = Query('', pattern=r'^(19\d{2}|20\d{2})?$'),
                  status: str = Query('', pattern=r'^(ongoing|completed)?$'),
                  min_rating: float = Query(0, ge=0, le=5), db=Depends(get_supabase_public)):
    if source == 'adult' or include_adult:
        adult_admin(request)
    if source == 'adult' and not include_adult:
        raise HTTPException(404, 'Không tìm thấy nội dung.')
    providers = []
    if source != 'adult':
        providers.append(anime_catalog.indexed_year(year, read) if year else anime_catalog.indexed('anime', read))
    if include_adult and source != 'anime':
        providers.append(anime_catalog.indexed('adult', read_adult))
    groups = await asyncio.gather(*providers)
    counters = await anime_catalog.metrics(db) if sort in {'rating', 'popular'} or min_rating else None
    return private(await asyncio.to_thread(anime_catalog.page, [row for rows in groups for row in rows], number=page,
        sort=sort, keyword=q, genres=genre, year=year, status=status, min_rating=min_rating, counters=counters))

@router.get('/detail/{slug}')
async def detail(slug: str):
    data = await read('watch/' + checked(slug))
    # Catalog reads contain episode identifiers only. Media URLs are released
    # separately after a fresh bearer/session/whitelist check on POST /play.
    for server in data.get('servers', []):
        for episode in server.get('episodes', []):
            episode['canPlayInline'] = can_play_inline(episode)
            for field in ('m3u8', 'embed', 'playbackUrl', 'host', 'embedHost'):
                episode.pop(field, None)
    data.pop('playback', None)
    return private(data)

class Selection(BaseModel):
    server: int = Field(ge=0, le=100)
    episode: str = Field(min_length=1, max_length=240)

def can_play_inline(episode):
    try:
        parsed = httpx.URL(episode.get('playbackUrl') or '')
    except (httpx.InvalidURL, TypeError):
        return False
    # This provider refuses framing. Do not expose a known broken external tab
    # or bypass its frame policy; the UI can offer the same episode elsewhere.
    host = parsed.host or ''
    return bool(parsed.scheme == 'https' and host and not parsed.userinfo
                and episode.get('mode') in {'hls', 'embed'}
                and host != 'streamc.xyz' and not host.endswith('.streamc.xyz'))

@router.post('/play/{slug}')
async def play(slug: str, selection: Selection, request: Request):
    # Cross-site requests never receive media URLs, even with a stolen hint cookie.
    _check_play_origin(request)
    data = await read('watch/' + checked(slug))
    server = next((s for s in data.get('servers', []) if s.get('index') == selection.server), None)
    episode = next((e for e in (server or {}).get('episodes', []) if e.get('slug') == selection.episode), None)
    if not episode:
        raise HTTPException(404, 'Không tìm thấy tập phim trên server đã chọn.')
    url = episode.get('playbackUrl') or ''
    try:
        parsed = httpx.URL(url)
    except (httpx.InvalidURL, TypeError):
        raise HTTPException(502, 'Nguồn phát không hợp lệ.') from None
    if parsed.scheme != 'https' or not parsed.host or parsed.userinfo or episode.get('mode') not in {'hls', 'embed'}:
        raise HTTPException(502, 'Nguồn phát không hợp lệ.')
    if not can_play_inline(episode):
        raise HTTPException(503, 'Server này không hỗ trợ phát tại đây. Vui lòng chọn server khác có cùng tập.')
    return private({'mode': episode.get('mode'), 'url': url, 'episode': episode['slug'], 'server': selection.server,
                    'externalOnly': False})

# ── Opt-in 18+ catalog/playback gateway (admin role required; 404 otherwise) ──
@router.get('/adult/home')
async def adult_home(_admin: dict = Depends(adult_admin)):
    return private(await read_adult('home'))

@router.get('/adult/genres')
async def adult_genres(_admin: dict = Depends(adult_admin)):
    return private(await read_adult('genres'))

@router.get('/adult/browse')
async def adult_browse(page: int = Query(1, ge=1, le=10000), q: str = Query('', max_length=120),
                       genre: str = Query('', max_length=100), studio: str = Query('', max_length=100),
                       sort: str = Query('', pattern=r'^(latest|popular|rating|alphabetical|publishedAt_desc|views_desc)?$'),
                       _admin: dict = Depends(adult_admin)):
    # The source supports newest/popular only; rating and A-Z are sorted by the UI on the current page.
    order = {'popular': 'views_desc', 'views_desc': 'views_desc'}.get(sort, 'publishedAt_desc')
    params = httpx.QueryParams(dict(page=page, q=q, genres=genre, studios=studio, sort=order))
    return private(await read_adult('browse', str(params)))

@router.get('/adult/random')
async def adult_random(_admin: dict = Depends(adult_admin)):
    return private(await read_adult('random'))

@router.get('/adult/detail/{slug}')
async def adult_detail(slug: str, _admin: dict = Depends(adult_admin)):
    data = await read_adult('watch/' + checked(slug))
    stream = data.get('stream')
    if isinstance(stream, dict):
        for variant in stream.get('variants') or []:
            if isinstance(variant, dict):
                variant['canPlayInline'] = True
                for field in ('source_url', 'playlist_path'):
                    variant.pop(field, None)
        for field in ('hls_direct', 'playback_url', 'source_host', 'thumbnail_vtt', 'audio_playlist_url', 'track_layout'):
            stream.pop(field, None)
    data['series'] = await adult_series(data)
    return private(data)

class AdultSelection(BaseModel):
    variant: str = Field(min_length=1, max_length=40, pattern=r'^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$')

@router.post('/adult/play/{slug}')
async def adult_play(slug: str, selection: AdultSelection, request: Request, _admin: dict = Depends(adult_admin)):
    _check_play_origin(request)
    checked_slug = checked(slug)
    if not ADULT_VARIANT.fullmatch(selection.variant):
        raise HTTPException(404, 'Không tìm thấy chất lượng đã chọn cho phim này.')
    # Watch first so the source's underage-content guard (451) runs before any playlist fetch.
    data = await read_adult('watch/' + checked_slug)
    stream = data.get('stream') if isinstance(data, dict) else None
    variants = (stream or {}).get('variants') or []
    chosen = next((row for row in variants if isinstance(row, dict) and row.get('id') == selection.variant and not row.get('premium_only')), None)
    if not chosen:
        raise HTTPException(404, 'Không tìm thấy chất lượng đã chọn cho phim này.')
    text = await adult_playlist(checked_slug, selection.variant)
    audio = None
    if isinstance(stream, dict) and stream.get('audio_playlist_url'):
        try:
            audio = await adult_playlist(checked_slug, 'audio')
        except HTTPException:
            audio = None
    # The playlists are returned after the authenticated selection; media segments stay on the CDN.
    return private({'mode': 'hls', 'url': '', 'playlist': text, 'audioPlaylist': audio, 'host': _playlist_host(text),
                    'episode': checked_slug, 'variant': selection.variant, 'server': 0, 'externalOnly': False})

@router.get('/adult/image')
async def adult_image(url: str = Query(max_length=2048), _admin: dict = Depends(adult_admin)):
    # Same bounded proxy as the regular catalog, but only the 18+ source's image allowlist.
    try:
        result = await adult_client.get(ADULT_SOURCE + 'image', params={'url': url})
    except httpx.HTTPError:
        raise HTTPException(502, 'Chưa tải được ảnh.') from None
    kind = result.headers.get('content-type', '').split(';')[0]
    if result.status_code != 200 or kind not in {'image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'} or len(result.content) > 12 * 1024 * 1024:
        raise HTTPException(502, 'Ảnh không khả dụng.')
    return Response(result.content, media_type=kind, headers={'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff'})

@router.get('/image')
async def image(url: str = Query(max_length=2048)):
    # The source API validates image host membership and maintains its bounded cache.
    try:
        result = await client.get(SOURCE + 'image', params={'url': url})
    except httpx.HTTPError:
        raise HTTPException(502, 'Chưa tải được ảnh.') from None
    kind = result.headers.get('content-type', '').split(';')[0]
    if result.status_code != 200 or kind not in {'image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'} or len(result.content) > 12 * 1024 * 1024:
        raise HTTPException(502, 'Ảnh không khả dụng.')
    return Response(result.content, media_type=kind, headers={'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff'})
