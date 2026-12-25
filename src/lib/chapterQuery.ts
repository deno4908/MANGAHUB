import { siteHosts } from '@/lib/siteHosts';
import { mangaApi, uploadApi } from './api';
import { adaptChapterPages } from './adapters';
import { normalizeMangaDexId } from './mangaLinks';
import { getPreferredMangaDexImageUrl, loadMangaDexChapterPages, warmMangaDexPage } from './mangaDexImages';
import { parseQQChapter } from './readerMetadata';
import type { QueryClient } from '@tanstack/react-query';
import { canCacheReaderImage, pendingCover, warmReaderImages } from './coverCache';

const API_BASE = siteHosts.apiBase;

function canLookAhead() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !connection?.saveData && !connection?.effectiveType?.endsWith('2g');
}

// QQ's first page has a stable, one-based URL. Both endpoints enforce site
// access and join the same scoped get_chapter_manifest on the server.
function firstQQPage(id: string) {
  const token = parseQQChapter(id);
  if (!token || id !== 'qq--' + token.slug + '--' + token.label) return;
  return API_BASE + '/api/manga/truyenqq/image/' + token.slug + '/' + token.label + '/1';
}

async function openQQ(id: string, signal: AbortSignal, opening: boolean) {
  const first = opening && !signal.aborted && !document.hidden && navigator.onLine !== false &&
    canLookAhead() && firstQQPage(id);
  const manifest = mangaApi.getChapter(id, signal);
  if (!first) return manifest;
  const release = warmReaderImages([first], 'visible');
  signal.addEventListener('abort', release, { once: true });
  try {
    const data = await manifest;
    // The real manifest alone determines what the reader displays.
    if (API_BASE + data?.data?.item?.chapter_image?.[0]?.image_file !== first) release();
    return data;
  } catch (error) {
    release();
    throw error;
  } finally {
    signal.removeEventListener('abort', release);
  }
}

// Only the confirmed primary read action can speculate from the detail page.
// A quick visit, a chapter list scroll or a resume in mid-chapter costs nothing.
export function schedulePrimaryRead(client: QueryClient, id: string) {
  const url = firstQQPage(id);
  // Standby can prime the normal MangaDex backend without invoking the
  // chapter Worker. Only do this once the detail's primary choice is known.
  const md = window.location.hostname === siteHosts.standbyHost &&
    !import.meta.env.VITE_MANGADEX_EDGE_URL && !!normalizeMangaDexId(id);
  if (!md && (!url || !canCacheReaderImage(url))) return;
  if (!canLookAhead() || document.hidden || navigator.onLine === false) return;
  let current = true;
  const timer = window.setTimeout(() => {
    if (!current || !canLookAhead() || document.hidden || navigator.onLine === false) return;
    const options = chapterQueryOptions(id);
    const state = client.getQueryState(options.queryKey);
    if (state?.fetchStatus === 'fetching' || state?.status === 'error' ||
        (md && state?.status === 'success' && !state.isInvalidated && Date.now() - state.dataUpdatedAt < options.staleTime)) return;
    void prepareNextChapter(client, id, () => current, true);
  }, md ? 350 : 150);
  return () => { current = false; window.clearTimeout(timer); };
}

// Overlap the same single upcoming page with the manifest, without
// navigating or advancing history. Never retry a speculative detail read.
export async function prepareNextChapter(client: QueryClient, id: string, current: () => boolean, fromDetail = false) {
  const options = chapterQueryOptions(id);
  const known = client.getQueryData<{ pages: string[] }>(options.queryKey);
  const early = !known && canLookAhead() && !document.hidden && navigator.onLine !== false &&
    current() && firstQQPage(id);
  const manifest = client.prefetchQuery(fromDetail ? { ...options, retry: false } : options);
  const release = early ? warmReaderImages([early], 'near') : undefined;
  await manifest;
  const state = client.getQueryState<{ pages: string[] }>(options.queryKey);
  const first = state?.status === 'success' && !state.isInvalidated && state.data?.pages[0];
  if (!first || first !== early) release?.();
  if (!first || first === early || !current() || !canLookAhead() || document.hidden || navigator.onLine === false) return;
  const url = getPreferredMangaDexImageUrl(first);
  if (canCacheReaderImage(url)) warmReaderImages([url], 'near');
  else warmMangaDexPage(url, 'low');
}

// Run only on actual navigation. The reader joins these same blob requests
// even if the route is still loading its JS when the manifest arrives.
export async function prepareReader(client: QueryClient, id: string) {
  const options = chapterQueryOptions(id, true);
  // React Query adopts an existing prefetch without calling openQQ again.
  // Promote a queued first page immediately on click, before the list arrives.
  const pending = client.getQueryState(options.queryKey)?.fetchStatus === 'fetching' && firstQQPage(id);
  const promote = pending && pendingCover(pending) ? warmReaderImages([pending], 'visible') : undefined;
  try {
    await client.prefetchQuery(options);
  } finally {
    promote?.();
  }
  if (document.hidden || navigator.onLine === false || id.startsWith('upload-')) return;
  const state = client.getQueryState<{ pages: string[] }>(options.queryKey);
  if (state?.status !== 'success' || state.isInvalidated || !state.data?.pages.length) return;
  const limit = canLookAhead() ? 2 : 1;
  // The second page is often already on screen on phones. Give it an early
  // browser hint, but still charge it to the same background budget.
  for (const [index, page] of state.data.pages.slice(0, limit).entries()) {
    const url = getPreferredMangaDexImageUrl(page);
    if (!warmMangaDexPage(url, 'high', index > 0)) {
      warmReaderImages([url], index === 0 ? 'visible' : 'near');
    }
  }
}

export function chapterQueryOptions(chapterId?: string, opening = false) {
  const resolved = normalizeMangaDexId(chapterId) || chapterId;
  const uploaded = resolved?.startsWith('upload-');
  const mangadex = !!normalizeMangaDexId(resolved);
  return {
    queryKey: ['manga', 'chapter', 'validated-pages-v2', resolved],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      if (!resolved) throw new Error('No chapter id');
      let pages: string[];
      let raw: any = { data: { item: {} } };
      if (uploaded) {
        const response = await uploadApi.getUpload(resolved.slice('upload-'.length));
        const upload = response?.upload || response;
        pages = Array.isArray(upload?.pages) ? upload.pages.filter(Boolean) : [];
      } else if (mangadex) {
        pages = await loadMangaDexChapterPages(resolved);
      } else {
        raw = await openQQ(resolved, signal, opening);
        pages = adaptChapterPages(raw);
      }
      // A partial response must never become a fresh, hour-long empty chapter,
      // including when the response was fetched by next-chapter preloading.
      if (!pages.length) throw Object.assign(new Error('Chưa tải được ảnh của chương. Vui lòng thử lại.'),
        { status: 502, code: 'CHAPTER_PAGES_UNAVAILABLE' });
      return { pages, raw };
    },
    enabled: !!resolved,
    staleTime: uploaded ? 5 * 60_000 : mangadex ? 30_000 : 60 * 60_000,
    gcTime: uploaded ? 10 * 60_000 : mangadex ? 5 * 60_000 : 30 * 60_000,
    retry: (attempt: number, error: Error & { status?: number }) =>
      !mangadex && attempt < 1 && (!error.status || error.status >= 500),
    retryDelay: (_attempt: number, error: Error & { retryAfterMs?: number }) =>
      Number.isFinite(error.retryAfterMs) ? Math.max(1000, Math.min(60000, error.retryAfterMs!)) : 1000,
  };
}
