import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { batchReadUrl, bootstrapOriginRoute, usesStandbyTicket } from './bootstrapOrigin';
import { fetchWithTimeout } from './http';

const access = 'https://api.mangahub.art/api/site-access';
const me = 'https://auth.mangahub.art/auth/me';
const headers = { Authorization: 'Bearer verified-by-server' };
const reply = (status = 200, allowed = true) => new Response(JSON.stringify({ allowed }), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
});
beforeEach(() => vi.stubGlobal('window', { location: new URL('https://standby.mangahub.art/chapter/test') }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each(['manga/metadata/batch', 'manga/chapters/latest/batch', 'ratings/batch'])(
  'sends an authenticated %s body only once on standby', async path => {
    const url = 'https://api.mangahub.art/api/' + path;
    const target = batchReadUrl(url, 'POST', headers.Authorization);
    expect(target).toBe('https://standby.mangahub.art/api/' + path);
    expect(batchReadUrl(url, 'POST')).toBe(url);
    expect(batchReadUrl(url, 'DELETE', headers.Authorization)).toBe(url);
    expect(batchReadUrl(url + '/write', 'POST', headers.Authorization)).toBe(url + '/write');
    const send = vi.fn().mockRejectedValue(new TypeError('offline'));
    vi.stubGlobal('fetch', send);
    await expect(fetchWithTimeout(target, { method: 'POST', headers, body: '{}' })).rejects.toThrow('offline');
    expect(send).toHaveBeenCalledTimes(1);
  });

it('binds the update stream to the actual access response host and leaves mutations alone', () => {
  expect(usesStandbyTicket('https://standby.mangahub.art/api/site-access')).toBe(true);
  expect(usesStandbyTicket(access)).toBe(false);
  expect(usesStandbyTicket('https://standby.mangahub.art.example/api/site-access')).toBe(false);
  for (const url of ['https://api.mangahub.art/api/ratings/', 'https://api.mangahub.art/api/history/',
    'https://external.example/api/manga/metadata/batch', 'https://auth.mangahub.art/auth/refresh']) {
    expect(batchReadUrl(url, 'POST', headers.Authorization)).toBe(url);
  }
  vi.stubGlobal('window', { location: new URL('https://mangahub.art') });
  expect(usesStandbyTicket('https://standby.mangahub.art/api/site-access')).toBe(false);
  const url = 'https://api.mangahub.art/api/manga/metadata/batch';
  expect(batchReadUrl(url, 'POST', headers.Authorization)).toBe(url);
});

it.each(['preview', 'genres', 'preferences', 'browse?show_mature=true', 'detail/sample', 'chapter/dcn-ch-abc'])(
  'only routes authenticated private library reads on standby for %s', path => {
    const url = 'https://api.mangahub.art/api/admin/library/' + path;
    expect(bootstrapOriginRoute(url, { headers })?.backup).toBe(url.replace('api.', 'standby.'));
    expect(bootstrapOriginRoute(url, {})).toBeNull();
    expect(bootstrapOriginRoute(url, { headers, method: 'POST' })).toBeNull();
    expect(bootstrapOriginRoute(url.replace('library', 'users'), { headers })).toBeNull();
  });

it.each([access, me])('reuses standby for %s with one request and retains the server grant and token', async url => {
  const send = vi.fn().mockResolvedValue(reply()); vi.stubGlobal('fetch', send);
  const response = await fetchWithTimeout(url, { headers }, 10000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(url.replace(new URL(url).origin, 'https://standby.mangahub.art'));
  expect(new Headers(send.mock.calls[0][1].headers).get('Authorization')).toBe(headers.Authorization);
  expect(send.mock.calls[0][1].credentials).toBe('include');
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ allowed: true });
});

it.each([200,401,403,429,503])('keeps a server denial or security-store response %s without retrying it', async status => {
  const send = vi.fn().mockResolvedValue(reply(status, false)); vi.stubGlobal('fetch', send);
  const response = await fetchWithTimeout(access, { headers });
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ allowed: false });
  expect(send).toHaveBeenCalledTimes(1);
});

it('recovers only a failed connection at the original host, without a health probe', async () => {
  const send = vi.fn().mockRejectedValueOnce(new TypeError('connection lost')).mockResolvedValue(reply());
  vi.stubGlobal('fetch', send);
  expect(await (await fetchWithTimeout(access, { headers })).json()).toEqual({ allowed: true });
  expect(send.mock.calls.map(call => call[0])).toEqual(['https://standby.mangahub.art/api/site-access', access]);
});

it('bounds a stalled bootstrap leg while preserving the total deadline', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')));
  })).mockResolvedValue(reply());
  vi.stubGlobal('fetch', send);
  const request = fetchWithTimeout(access, { headers }, 10000);
  await vi.advanceTimersByTimeAsync(4000);
  expect((await request).ok).toBe(true);
  expect(send.mock.calls.map(call => call[0])).toEqual(['https://standby.mangahub.art/api/site-access', access]);
});

it('does not retry caller cancellation or keep trying a failed alternative', async () => {
  const controller = new AbortController();
  const send = vi.fn().mockImplementation(() => { controller.abort(); return Promise.reject(new TypeError('cancelled')); });
  vi.stubGlobal('fetch', send);
  await expect(fetchWithTimeout(access, { headers, signal: controller.signal })).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  send.mockReset().mockRejectedValue(new TypeError('offline'));
  await expect(fetchWithTimeout(access, { headers })).rejects.toThrow('offline');
  expect(send).toHaveBeenCalledTimes(2);
});

it('never relocates refresh/OAuth cookies, mutations, guests, arbitrary APIs or external URLs', () => {
  for (const url of ['https://auth.mangahub.art/auth/refresh', 'https://auth.mangahub.art/auth/google',
    'https://api.mangahub.art/api/manga/detail/book-123/extra', 'https://api.mangahub.art/internal/source-access',
    'https://api.mangahub.art.evil.test/api/site-access', 'https://user:pass@api.mangahub.art/api/site-access']) {
    expect(bootstrapOriginRoute(url, { headers })).toBeNull();
  }
  expect(bootstrapOriginRoute(access, {})).toBeNull();
  expect(bootstrapOriginRoute(access, { headers, method: 'POST' })).toBeNull();
  vi.stubGlobal('window', { location: new URL('https://mangahub.art') });
  expect(bootstrapOriginRoute(access, { headers })).toBeNull();
});

it.each(['browse?page=1&limit=24&sort=popular', 'detail/book-123?max_chapters=all',
  'chapters/book-123?page=2', 'chapter/chapter-123?mode=saver'])('loads MangaDex %s on the existing frontend connection with one read', async path => {
  const url = `https://api.mangahub.art/api/manga/mangadex/${path}`;
  const send = vi.fn().mockResolvedValue(reply()); vi.stubGlobal('fetch', send);
  const response = await fetchWithTimeout(url, { headers });
  expect(response.ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(`https://standby.mangahub.art/api/manga/mangadex/${path}`);
  expect(new Headers(send.mock.calls[0][1].headers).get('Authorization')).toBe(headers.Authorization);
});

it('does not duplicate a legitimately cold MangaDex detail read after the bootstrap stall deadline', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(reply()), 6500)));
  vi.stubGlobal('fetch', send);
  const request = fetchWithTimeout('https://api.mangahub.art/api/manga/mangadex/detail/book-123', { headers }, 20000);
  await vi.advanceTimersByTimeAsync(6500);
  expect((await request).ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the original MangaDex browse deadline when both fixed connections stall', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementation((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')));
  }));
  vi.stubGlobal('fetch', send);
  const failed = expect(fetchWithTimeout('https://api.mangahub.art/api/manga/mangadex/browse', { headers }, 8000))
    .rejects.toMatchObject({ name: 'AbortError' });
  await vi.advanceTimersByTimeAsync(8000); await failed;
  expect(send.mock.calls.map(call=>call[0])).toEqual([
    'https://standby.mangahub.art/api/manga/mangadex/browse',
    'https://api.mangahub.art/api/manga/mangadex/browse',
  ]);
});

it('opens a QQ chapter over the frontend connection with one request and leaves QQ image routing alone', async () => {
  const url='https://api.mangahub.art/api/manga/chapter/qq--book-123--2';
  const send=vi.fn().mockResolvedValue(reply());vi.stubGlobal('fetch',send);
  expect((await fetchWithTimeout(url,{headers})).ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe('https://standby.mangahub.art/api/manga/chapter/qq--book-123--2');
  expect(bootstrapOriginRoute('https://api.mangahub.art/api/manga/truyenqq/image/book-123/2/1',{headers})).toBeNull();
});

it.each(['/api/manga/truyenqq-filtered?page=99&limit=24', '/api/manga/browse-all?sort=popular',
  '/api/manga/detail/book-123', '/api/bookmarks/', '/api/bookmarks/follows', '/api/history/'])(
  'reads catalog or library %s on standby without preflight or extra probes', async path => {
  const url = `https://api.mangahub.art${path}`;
  const send = vi.fn().mockResolvedValue(reply()); vi.stubGlobal('fetch', send);
  expect((await fetchWithTimeout(url, { headers })).ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(`https://standby.mangahub.art${path}`);
  const qq = path.startsWith('/api/manga/truyenqq-filtered') || path.startsWith('/api/manga/detail/');
  expect(bootstrapOriginRoute(url, { headers })?.idleTimeoutMs).toBe(qq ? 9000 : path.startsWith('/api/manga/browse-all') ? 4000 : null);
  expect(new Headers(send.mock.calls[0][1].headers).get('Authorization')).toBe(headers.Authorization);
  for (const method of ['POST', 'DELETE', 'PATCH']) expect(bootstrapOriginRoute(url, { headers, method })).toBeNull();
  expect(bootstrapOriginRoute(url, {})).toBeNull();
});

it('does not duplicate a slow library database read at the bootstrap deadline', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(reply()), 6500)));
  vi.stubGlobal('fetch', send);
  const request = fetchWithTimeout('https://api.mangahub.art/api/bookmarks/', { headers }, 10000);
  await vi.advanceTimersByTimeAsync(6500);
  expect((await request).ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['homepage?attach_ratings=false&lightweight=true&include_ongoing=false', 'featured?limit=12',
  'trending?limit=24&source=all', 'categories'])('loads Home %s with a single existing standby connection', async path => {
  const url = `https://api.mangahub.art/api/manga/${path}`;
  const send = vi.fn().mockResolvedValue(reply()); vi.stubGlobal('fetch', send);
  expect((await fetchWithTimeout(url, { headers })).ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(`https://standby.mangahub.art/api/manga/${path}`);
  expect(new Headers(send.mock.calls[0][1].headers).get('Authorization')).toBe(headers.Authorization);
  expect(bootstrapOriginRoute(url, {})).toBeNull();
  expect(bootstrapOriginRoute(url, { headers, method: 'POST' })).toBeNull();
});

it('loads public maintenance on standby before restoring a session, without moving any other guest API', async () => {
  const send = vi.fn().mockResolvedValue(reply()); vi.stubGlobal('fetch', send);
  expect((await fetchWithTimeout('https://api.mangahub.art/api/maintenance', {})).ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe('https://standby.mangahub.art/api/maintenance');
  expect(new Headers(send.mock.calls[0][1].headers).has('Authorization')).toBe(false);
  for (const url of ['https://api.mangahub.art/api/site-access', 'https://auth.mangahub.art/auth/me',
    'https://api.mangahub.art/api/manga/homepage', 'https://api.mangahub.art/api/admin/maintenance']) {
    expect(bootstrapOriginRoute(url, {})).toBeNull();
  }
});

it('does not repeat a slow QQ Home read at the other origin after four seconds', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(reply()), 6500)));
  vi.stubGlobal('fetch', send);
  const request = fetchWithTimeout('https://api.mangahub.art/api/manga/homepage', { headers }, 20000);
  await vi.advanceTimersByTimeAsync(6500);
  expect((await request).ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['/api/manga/browse-all?page=1','/api/manga/mangadex/browse?page=1','/api/manga/featured'])(
  'recovers a stalled mobile %s read without waiting for the full API deadline', async path => {
    vi.useFakeTimers();
    const url='https://api.mangahub.art'+path;
    const send=vi.fn().mockImplementationOnce((_url,options)=>new Promise((_,reject)=>{
      options.signal.addEventListener('abort',()=>reject(new DOMException('stalled','AbortError')));
    })).mockResolvedValueOnce(reply());
    vi.stubGlobal('fetch',send);
    const pending=fetchWithTimeout(url,{headers},12000);
    await vi.advanceTimersByTimeAsync(4000);
    expect((await pending).status).toBe(200);
    expect(send.mock.calls.map(call=>call[0])).toEqual(['https://standby.mangahub.art'+path,url]);
  });

it.each(['bookmarks/check', 'bookmarks/follows/check', 'history/manga', 'comments/manga',
  'uploads/published', 'ratings/manga', 'ratings/manga/me'])('keeps %s detail reads on standby', async prefix => {
  const path = '/api/' + (prefix.endsWith('/me') ? 'ratings/manga/book-123/me' : prefix + '/book-123') + '?page=2';
  const url = 'https://api.mangahub.art' + path;
  const send = vi.fn().mockResolvedValue(reply());
  vi.stubGlobal('fetch', send);
  await fetchWithTimeout(url, { headers });
  expect(send.mock.calls.map(call => call[0])).toEqual(['https://standby.mangahub.art' + path]);
  expect(bootstrapOriginRoute(url, {})).toBeNull();
  expect(bootstrapOriginRoute(url, { method: 'DELETE', headers })).toBeNull();
  expect(bootstrapOriginRoute(url.split('?')[0] + '/write', { headers })).toBeNull();
});

it.each(['chapter/qq--book-123--2', 'truyenqq-filtered?page=3', 'detail/book-123', 'homepage'])(
  'abandons one stalled QQ %s connection and allows the other host to finish', async path => {
    vi.useFakeTimers();
    const url = 'https://api.mangahub.art/api/manga/' + path;
    const send = vi.fn().mockImplementation((_url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('stalled', 'AbortError')));
      if (_url === url) setTimeout(() => resolve(reply()), 9500);
    }));
    vi.stubGlobal('fetch', send);
    const request = fetchWithTimeout(url, { headers }, 20000);
    await vi.advanceTimersByTimeAsync(8999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9501);
    expect((await request).ok).toBe(true);
    expect(send.mock.calls.map(call => call[0])).toEqual([url.replace('api.', 'standby.'), url]);
    expect(send.mock.calls[0][1].signal.aborted).toBe(true);
  });

it.each([401, 403, 429, 503])('does not move QQ detail to another host after HTTP %s', async status => {
  const send = vi.fn().mockResolvedValue(reply(status, false));
  vi.stubGlobal('fetch', send);
  const response = await fetchWithTimeout('https://api.mangahub.art/api/manga/detail/book-123', { headers });
  expect(response.status).toBe(status);
  expect(send).toHaveBeenCalledTimes(1);
});
