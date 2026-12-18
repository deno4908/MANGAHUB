const STANDBY = 'https://standby.mangahub.art';

const batchReads = new Set(['/api/manga/metadata/batch', '/api/manga/chapters/latest/batch', '/api/ratings/batch']);

// These POSTs carry arrays of IDs. Choose one connection before sending the
// body, without adding POST replay to the GET/HEAD failover mechanism.
export function batchReadUrl(value: string, method: string, authorization?: string) {
  if (typeof window === 'undefined' || window.location.origin !== STANDBY ||
      method.toUpperCase() !== 'POST' || !authorization?.startsWith('Bearer ')) return value;
  try {
    const url = new URL(value);
    if (url.origin === 'https://api.mangahub.art' && !url.username && !url.password && batchReads.has(url.pathname)) {
      return STANDBY + url.pathname + url.search;
    }
  } catch { /* Leave validation of other URLs to fetch. */ }
  return value;
}

export function usesStandbyTicket(responseUrl: string) {
  return typeof window !== 'undefined' && window.location.origin === STANDBY &&
    responseUrl === STANDBY + '/api/site-access';
}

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
    const qqRead = url.origin === 'https://api.mangahub.art' &&
      (['/api/manga/truyenqq-filtered', '/api/manga/homepage', '/api/manga/categories'].includes(url.pathname) ||
       /^\/api\/manga\/(?:chapter\/qq--|detail\/)[a-zA-Z0-9._-]+$/.test(url.pathname));
    // These are the seven authenticated sidebar reads fired together on a
    // detail page. Keep the existing connection and avoid a preflight per URL.
    const sidebarRead = url.origin === 'https://api.mangahub.art' &&
      (/^\/api\/(?:bookmarks\/(?:follows\/)?check|history\/manga|comments\/manga|uploads\/published)\/[a-zA-Z0-9._-]+$/.test(url.pathname) ||
       /^\/api\/ratings\/manga\/[a-zA-Z0-9._-]+(?:\/me)?$/.test(url.pathname));
    const libraryRead = url.origin === 'https://api.mangahub.art' &&
      (['/api/bookmarks/', '/api/bookmarks/follows', '/api/history/'].includes(url.pathname) ||
       /^\/api\/admin\/library\/(?:preview|browse|genres|preferences|(?:detail|chapter)\/[a-zA-Z0-9_-]+)$/.test(url.pathname));
    const otherCatalogRead = url.origin === 'https://api.mangahub.art' &&
      ['/api/manga/browse-all', '/api/manga/featured', '/api/manga/trending'].includes(url.pathname);
    const indexedPageRead = otherCatalogRead || mangaDexRead && url.pathname.endsWith('/browse');
    if (url.username || url.password || !(
      url.origin === 'https://api.mangahub.art' && url.pathname === '/api/site-access' ||
      url.origin === 'https://auth.mangahub.art' && url.pathname === '/auth/me' || mangaDexRead || qqRead || sidebarRead || libraryRead || otherCatalogRead || maintenanceRead
    )) return null;
    const alternate = new URL(url.pathname + url.search, STANDBY);
    return { primary: url.href, backup: alternate.href, preferBackup: true,
      // Leave time for a cold QQ read before switching a stalled connection.
      idleTimeoutMs: qqRead ? 9_000 : indexedPageRead ? 4_000 :
        mangaDexRead || sidebarRead || libraryRead ? null : 4_000 };
  } catch { return null; }
}
