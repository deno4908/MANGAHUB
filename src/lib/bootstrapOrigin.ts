const STANDBY = 'https://standby.mangahub.art';

/** Reuse the frontend connection only for verified, bearer-based bootstrap reads.
 * Refresh/OAuth cookies stay on their original auth host. No writes are moved.
 */
export function bootstrapOriginRoute(value: string, options: RequestInit) {
  if (typeof window === 'undefined' || window.location.origin !== STANDBY ||
      !['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase()) ||
      !new Headers(options.headers).get('Authorization')?.startsWith('Bearer ')) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || !(
      url.origin === 'https://api.mangahub.art' && url.pathname === '/api/site-access' ||
      url.origin === 'https://auth.mangahub.art' && url.pathname === '/auth/me'
    )) return null;
    const alternate = new URL(url.pathname + url.search, STANDBY);
    return { primary: url.href, backup: alternate.href, preferBackup: true };
  } catch { return null; }
}
