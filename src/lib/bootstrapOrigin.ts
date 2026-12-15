const STANDBY = 'https://standby.mangahub.art';

/** Reuse the standby connection for bootstrap, Home, library and chapter/catalog reads.
 * Refresh/OAuth cookies stay on their original auth host. Images have their own
 * transport; no writes, QQ relay fills or arbitrary endpoints are moved here.
 */
export function bootstrapOriginRoute(value: string, options: RequestInit) {
  if (typeof window === 'undefined' || window.location.origin !== STANDBY ||
      !['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase())) return null;
  try {
    const url = new URL(value);
    // This existing public status read runs before session restoration. All
    // account/catalog reads below still require the caller's bearer token.
    const maintenanceRead = url.origin === 'https://api.mangahub.art' && url.pathname === '/api/maintenance';
    if (!maintenanceRead && !new Headers(options.headers).get('Authorization')?.startsWith('Bearer ')) return null;
    const mangaDexRead = url.origin === 'https://api.mangahub.art' &&
      url.pathname.startsWith('/api/manga/mangadex/');
    const catalogRead = url.origin === 'https://api.mangahub.art' &&
      (['/api/manga/truyenqq-filtered', '/api/manga/browse-all'].includes(url.pathname) ||
       /^\/api\/manga\/(?:chapter\/qq--|detail\/)[a-zA-Z0-9._-]+$/.test(url.pathname));
    const libraryRead = url.origin === 'https://api.mangahub.art' &&
      ['/api/bookmarks/', '/api/bookmarks/follows', '/api/history/'].includes(url.pathname);
    const homeRead = url.origin === 'https://api.mangahub.art' &&
      ['/api/manga/homepage', '/api/manga/featured', '/api/manga/trending', '/api/manga/categories'].includes(url.pathname);
    if (url.username || url.password || !(
      url.origin === 'https://api.mangahub.art' && url.pathname === '/api/site-access' ||
      url.origin === 'https://auth.mangahub.art' && url.pathname === '/auth/me' || mangaDexRead || catalogRead || libraryRead || homeRead || maintenanceRead
    )) return null;
    const alternate = new URL(url.pathname + url.search, STANDBY);
    return { primary: url.href, backup: alternate.href, preferBackup: true,
      // A cold chapter/detail read can legitimately await its source. Preserve
      // its caller's deadline instead of duplicating it after a short timer.
      idleTimeoutMs: mangaDexRead || catalogRead || libraryRead || homeRead ? null : 4_000 };
  } catch { return null; }
}
