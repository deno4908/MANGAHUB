import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); });

it('restores anime through the existing auth-host cookie with browser credentials', async () => {
  vi.resetModules();
  vi.stubEnv('VITE_AUTH_URL', 'https://auth.mangahub.art');
  vi.stubGlobal('window', {location: {hostname: 'anime.mangahub.art', protocol: 'https:', origin: 'https://anime.mangahub.art'}, addEventListener() {}, dispatchEvent() {}});
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('mh_session_present=1');
  vi.spyOn(document, 'cookie', 'set').mockImplementation(() => {});
  const fetch = vi.fn().mockResolvedValue(Response.json({session: {access_token: 'test-session'}}));
  vi.stubGlobal('fetch', fetch);
  const api = await import('./api');
  expect(api.hasSessionHint()).toBe(true);
  const result = await api.authApi.refreshDetailed({force: true});
  expect(result.ok).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('https://auth.mangahub.art/auth/refresh');
  expect(fetch.mock.calls[0][1]).toMatchObject({credentials: 'include', method: 'POST', headers: {'X-MangaHub-CSRF': '1'}});
  expect(api.getAccessToken()).toBe('test-session');
  api.clearTokens({broadcast: false});
});
