"""Authenticated gateway to the loopback-only anime source service."""
import asyncio
import re

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from redis.exceptions import RedisError

from redis_runtime import security_client
from fastapi_app.services.request_coalescing import coalesce_reads

SOURCE = 'http://127.0.0.1:3330/api/'
SLUG = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{0,240}$')
client = httpx.AsyncClient(trust_env=False, follow_redirects=False,
    timeout=httpx.Timeout(18, connect=2), limits=httpx.Limits(max_connections=12, max_keepalive_connections=6))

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

@coalesce_reads
async def read(path: str, query: str = ''):
    try:
        response = await client.get(SOURCE + path, params=query)
        if response.status_code == 404:
            raise HTTPException(404, 'Không tìm thấy anime hoặc tập phim.')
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
    return private(await enrich_cards(await read('home')))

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
    params = httpx.QueryParams(dict(page=page, q=q, category=category, genre=genre, country=country, year=year, sort=sort))
    return private(await enrich_cards(await read('browse', str(params))))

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
    origin = request.headers.get('origin')
    if origin and origin not in {'https://anime.mangahub.art', 'https://mangahub.art'}:
        raise HTTPException(403)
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
