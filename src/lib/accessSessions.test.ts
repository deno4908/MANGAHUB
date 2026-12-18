import { afterEach, expect, it, vi } from 'vitest';
import { authApi, clearTokens, FORCE_SITE_ACCESS_EVENT, getAccessToken, mangaApi, setSiteAccessRestricted, setTokens, siteAccessApi } from './api';

afterEach(() => { setSiteAccessRestricted(false); clearTokens({ broadcast: false }); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('restores the session on one explicit transient provider error without another reload', async () => {
  vi.useFakeTimers();
  try {
    setTokens('old', undefined, { broadcast: false });
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ code: 'AUTH_PROVIDER_TEMPORARY' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ session: { access_token: 'rotated' } }));
    vi.stubGlobal('fetch', send);
    const result = authApi.refreshDetailed({ force: true });
    await vi.advanceTimersByTimeAsync(499);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it('backs off after slow provider responses, including forced restore, and keeps the current session', async () => {
  vi.useFakeTimers();
  try {
    setTokens('old', undefined, { broadcast: false });
    const timeout = () => new Promise<Response>(resolve => setTimeout(() =>
      resolve(Response.json({ code: 'AUTH_PROVIDER_TEMPORARY' }, { status: 503 })), 5000));
    const send = vi.fn().mockImplementationOnce(timeout).mockImplementationOnce(timeout)
      .mockResolvedValueOnce(Response.json({ session: { access_token: 'restored' } }));
    vi.stubGlobal('fetch', send);
    const restore = () => authApi.refreshDetailed({ force: true });
    const first = restore();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await first).retryInMs).toBe(3000);
    expect((await restore()).ok).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    expect(getAccessToken()).toBe('old');
    await vi.advanceTimersByTimeAsync(3000);
    const second = restore();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await second).retryInMs).toBe(6000);
    await vi.advanceTimersByTimeAsync(6000);
    expect((await restore()).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('uses a still-valid token for catalog reads but renews a nearly expired one first', async () => {
  setSiteAccessRestricted(true);
  const token = (seconds: number) => 'example.' + btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })) + '.test';
  const send = vi.fn(async (url: string) => Response.json(url.endsWith('/auth/refresh') ?
    { session: { access_token: 'new-token' } } : { data: {} }));
  vi.stubGlobal('fetch', send);
  setTokens(token(180), undefined, { broadcast: false });
  await mangaApi.getDetail('test-123');
  expect(send).toHaveBeenCalledOnce();
  setTokens(token(25), undefined, { broadcast: false });
  await mangaApi.getDetail('test-124');
  expect(send.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/api/manga/detail/test-123', '/auth/refresh', '/api/manga/detail/test-124',
  ]);
});

it.each([401, 403, 429, 503])('does not repeat a generic %s refresh failure', async status => {
  setTokens('old', undefined, { broadcast: false });
  const send = vi.fn().mockResolvedValueOnce(Response.json({ error: 'failed' }, { status }));
  vi.stubGlobal('fetch', send);
  expect((await authApi.refreshDetailed({ force: true })).ok).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});

it('uses the peer token received during a queued cookie restore without rotating again', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  setTokens('old', undefined, { broadcast: false });
  const lock = vi.fn(async (_name, _options, run) => {
    setTokens('peer', undefined, { broadcast: false });
    return run();
  });
  vi.stubGlobal('navigator', { locks: { request: lock } });
  expect(await authApi.refreshDetailed({ force: true })).toEqual({ ok: true });
  expect(lock).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it('returns a structured refresh result when another tab owns the storage lock', async () => {
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('fetch', vi.fn());
  localStorage.setItem('mb:auth-refresh-lock', JSON.stringify({ owner: 'other', expiresAt: Date.now() + 2000 }));
  localStorage.setItem('mb:session-present', '1');
  try {
    setTokens('previous', undefined, { broadcast: false });
    const result = authApi.refreshDetailed({ force: true });
    setTokens('peer', undefined, { broadcast: false });
    expect(await result).toEqual({ ok: true });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem('mb:auth-refresh-lock');
    localStorage.removeItem('mb:session-present');
  }
});

it('captures the login token before local logout and revokes cookies on both hosts', async () => {
  const requests: Array<{ url: string; options: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    requests.push({ url, options });
    return new Response(JSON.stringify(url.endsWith('/api/site-access/logout') ? { ok: true } : { revoked: true }), { status: 200 });
  }));
  setTokens('test-session', undefined, { broadcast: false });
  const pending = authApi.logout();
  clearTokens({ broadcast: false });
  await pending;
  expect(requests).toHaveLength(2);
  expect(requests.map(request => new URL(request.url).pathname).sort()).toEqual(['/api/site-access/logout', '/auth/logout']);
  for (const request of requests) {
    expect(request.options.credentials).toBe('include');
    expect(new Headers(request.options.headers).get('Authorization')).toBe('Bearer test-session');
    expect(new Headers(request.options.headers).get('X-MangaHub-CSRF')).toBe('1');
  }
});

it('does not claim server revocation when both the cookie and provider revocations fail', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
    url.endsWith('/api/site-access/logout') ? { detail: 'unavailable' } : { revoked: false },
  ), { status: url.endsWith('/api/site-access/logout') ? 503 : 200 })));
  await expect(authApi.logout()).rejects.toThrow();
});

it('prompts a fresh access check for a revoked ticket without treating it as a ban', async () => {
  const denied = vi.fn();
  window.addEventListener(FORCE_SITE_ACCESS_EVENT, denied);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    code: 'ACCESS_TICKET_REVOKED', detail: 'Access session revoked',
  }), { status: 403 })));
  try {
    await expect(siteAccessApi.getStatus()).rejects.toThrow('Access session revoked');
    expect(denied).toHaveBeenCalledTimes(1);
  } finally { window.removeEventListener(FORCE_SITE_ACCESS_EVENT, denied); }
});
