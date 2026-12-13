const STANDBY = 'https://standby.mangahub.art';

/** Reuse the standby connection for bearer-based bootstrap, library and chapter/catalog reads.
 * Refresh/OAuth cookies stay on their original auth host. Images have their own
 * transport; no writes, QQ relay fills or arbitrary endpoints are moved here.
 */
export function bootstrapOriginRoute(value: string, options: RequestInit) {
  if (typeof window === 'undefined' || window.location.origin !== STANDBY ||
      !['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase()) ||
      !new Headers(options.headers).get('Authorization')?.startsWith('Bearer ')) return null;
  try {
    const url = new URL(value);
    const mangaDexRead = url.origin === 'https://api.mangahub.art' &&
      url.pathname.startsWith('/api/manga/mangadex/');
    const qqChapterRead = url.origin === 'https://api.mangahub.art' &&
      /^\/api\/manga\/chapter\/qq--[a-zA-Z0-9._-]+$/.test(url.pathname);
    const libraryRead = url.origin === 'https://api.mangahub.art' &&
      ['/api/bookmarks/', '/api/bookmarks/follows', '/api/history/'].includes(url.pathname);
    if (url.username || url.password || !(
      url.origin === 'https://api.mangahub.art' && url.pathname === '/api/site-access' ||
      url.origin === 'https://auth.mangahub.art' && url.pathname === '/auth/me' || mangaDexRead || qqChapterRead || libraryRead
    )) return null;
    const alternate = new URL(url.pathname + url.search, STANDBY);
    return { primary: url.href, backup: alternate.href, preferBackup: true,
      // A cold chapter/detail read can legitimately await its source. Preserve
      // its caller's deadline instead of duplicating it after a short timer.
      idleTimeoutMs: mangaDexRead || qqChapterRead || libraryRead ? null : 4_000 };
  } catch { return null; }
}
