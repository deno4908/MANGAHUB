import { mangaApi, uploadApi } from './api';
import { adaptChapterPages } from './adapters';
import { normalizeMangaDexId } from './mangaLinks';
import { getPreferredMangaDexImageUrl, loadMangaDexChapterPages, warmMangaDexPage } from './mangaDexImages';
import { parseQQChapter } from './readerMetadata';
import type { QueryClient } from '@tanstack/react-query';
import { warmReaderImages } from './coverCache';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000';

function canLookAhead() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !connection?.saveData && !connection?.effectiveType?.endsWith('2g');
}

// QQ's first page has a stable, one-based URL. Both endpoints enforce site
// access and join the same scoped get_chapter_manifest on the server. Only
// overlap on actual navigation, never on a speculative next-chapter query.
async function openQQ(id: string, signal: AbortSignal, opening: boolean) {
  const token = opening && !signal.aborted && !document.hidden && navigator.onLine !== false &&
    canLookAhead() && parseQQChapter(id);
  const manifest = mangaApi.getChapter(id, signal);
  if (!token || id !== 'qq--' + token.slug + '--' + token.label) return manifest;
  const first = API_BASE + '/api/manga/truyenqq/image/' + token.slug + '/' + token.label + '/1';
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

// Run only on actual navigation. The reader joins these same blob requests
// even if the route is still loading its JS when the manifest arrives.
export async function prepareReader(client: QueryClient, id: string) {
  const options = chapterQueryOptions(id, true);
  await client.prefetchQuery(options);
  if (document.hidden || navigator.onLine === false || id.startsWith('upload-')) return;
  const state = client.getQueryState<{ pages: string[] }>(options.queryKey);
  if (state?.status !== 'success' || state.isInvalidated || !state.data?.pages.length) return;
  const limit = canLookAhead() ? 2 : 1;
  // Navigation has already started. Do not put the first visible page behind
  // the four speculative slots from the screen we are leaving. The remaining
  // page keeps its background priority and shares the same request on mount.
  for (const [index, page] of state.data.pages.slice(0, limit).entries()) {
    const url = getPreferredMangaDexImageUrl(page);
    if (!warmMangaDexPage(url, index === 0 ? 'high' : 'low')) {
      warmReaderImages([url], index === 0 ? 'visible' : 'prefetch');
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
