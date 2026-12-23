import { coverBatchKey, mangaDexCardKey } from './coverBatch';

const paths = new Set([
  '/api/manga/homepage', '/api/manga/featured', '/api/manga/mangadex/home-banner',
  '/api/manga/browse-all', '/api/manga/truyenqq-filtered', '/api/manga/mangadex/browse',
  '/api/admin/library/browse', '/api/bookmarks/', '/api/bookmarks/follows', '/api/history/',
]);
const standby = 'https://standby.mangahub.art';
const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
const previews = new Map<string, { src: string; expires: number; filenameKey?: string; missUntil?: number }>();
let epoch = 0;

export function clearCardPreviews() {
  epoch++;
  previews.clear();
}

// Ask for optional tiny previews only on the existing list request. Accept is
// CORS-safelisted. No extra query variants, requests or access credentials.
export function previewRequest(url: string, options: RequestInit) {
  if (typeof window === 'undefined' || window.location.origin !== standby ||
      (options.method || 'GET') !== 'GET' || document.hidden ||
      (!url.startsWith(api + '/') && !url.startsWith(standby + '/'))) return;
  const path = new URL(url).pathname;
  if (!paths.has(path) && !/^\/api\/manga\/(?:mangadex\/)?detail\/(?!(?:dcn|fmp)--)[a-zA-Z0-9._-]{1,240}$/.test(path)) return;
  const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (network?.saveData || network?.effectiveType?.includes('2g')) return;
  const headers = new Headers(options.headers);
  if (headers.has('Accept')) return;
  headers.set('Accept', 'application/json; mh-previews=1');
  const version = epoch;
  return {
    headers: Object.fromEntries(headers),
    take(payload: Record<string, unknown>) {
      if (!payload || typeof payload !== 'object' || !('_mh_previews' in payload)) return;
      const cards = payload._mh_previews;
      // Never retain image bytes in the query data, persisted state or logs.
      delete payload._mh_previews;
      if (version !== epoch || options.signal?.aborted || !cards || typeof cards !== 'object') return;
      const now = Date.now();
      const expires = now + 120_000;
      for (const [wireKey, value] of Object.entries(cards).slice(0, 24)) {
        if (wireKey.length > 240 || typeof value !== 'string' || value.length > 6144 ||
            (value && !/^UklGR[A-Za-z0-9+/]+=*$/.test(value))) continue;
        const filenameKey = wireKey.startsWith('d:') && value ? mangaDexCardKey(wireKey.slice(2)) : undefined;
        // p: is an exact, local preview made from larger artwork. The small
        // file is absent, so don't ask the batch endpoint for it as well.
        const previewOnly = wireKey.startsWith('p:');
        const key = previewOnly ? wireKey.slice(2) : filenameKey ? wireKey.split('/')[0] : wireKey;
        previews.delete(key);
        previews.set(key, {
          src: value ? 'data:image/webp;base64,' + value : '',
          expires: value ? expires : now + 15_000,
          filenameKey,
          missUntil: previewOnly || !value ? now + 15_000 : undefined,
        });
      }
      while (previews.size > 96) previews.delete(previews.keys().next().value!);
    },
  };
}

// The server only supplies this short-lived hint for an ID-only save whose
// actual 256px file is already cached. A miss still uses the original URL.
export function savedCardKey(url: URL) {
  if (!previews.size || url.username || url.password || url.hash || url.search !== '?size=256') return;
  const id = /^\/api\/manga\/mangadex-cover\/([a-f0-9-]{36})$/.exec(url.pathname)?.[1];
  const hint = id && previews.get('d:' + id);
  if (hint && hint.expires > Date.now()) return hint.filenameKey;
}

export function knownCardMiss(key: string) {
  const hint = previews.get(key);
  return !!hint?.missUntil && hint.missUntil > Date.now();
}

export function cardPreview(value: string) {
  if (!previews.size || !value.startsWith(api + '/')) return;
  try {
    const url = new URL(value);
    // A larger rendering of the exact same artwork can also use a preview.
    // The normal cache still requires the original size and filename.
    if (url.pathname.startsWith('/api/manga/truyenqq/cover/') && ['', '?size=512'].includes(url.search)) {
      url.search = '?size=256';
    } else if (url.pathname === '/api/images/img' && /^\?url=[^&]+$/.test(url.search)) {
      const src = url.searchParams.get('url') || '';
      if (src.startsWith('https://uploads.mangadex.org/covers/')) {
        url.searchParams.set('url', src.replace(/\.(256|512)\.jpg$/, '') + '.256.jpg');
      }
    }
    const savedId = /^\/api\/manga\/mangadex-cover\/([a-f0-9-]{36})$/.exec(url.pathname)?.[1];
    const key = savedId && ['', '?size=256', '?size=512'].includes(url.search)
      ? 'd:' + savedId : coverBatchKey(url);
    if (!key) return;
    const item = previews.get(key);
    if (item && item.expires > Date.now()) return item.src || undefined;
    if (item) previews.delete(key);
  } catch { /* Non-card URLs continue through the normal loader. */ }
}
