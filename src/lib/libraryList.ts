import { queryOptions } from '@tanstack/react-query';
import { bookmarkApi, followApi, historyApi } from './api';
import { isLegacySavedManga, resolveSavedMangaCover } from './savedManga';
import { warmCovers } from './coverCache';
import { normalizeMangaDexId } from './mangaLinks';

export function libraryRecord<T extends Record<string, any>>(item: T, size?: 256): T {
  const covers = resolveSavedMangaCover(String(item.manga_source_slug || item.manga_slug || ''),
    item.manga_thumb, item.manga_thumb_fallback, size);
  return { ...item, legacy_source_record: isLegacySavedManga(item),
    manga_thumb: covers.primary, manga_thumb_fallback: covers.fallback };
}

// Overlap bounded cover downloads with background metadata refresh. Saved
// library rows remain visible even when the source lookup is unavailable.
function warmLibraryCovers(items: Array<Record<string, any>>, signal: AbortSignal) {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (signal.aborted || document.hidden || connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType || '')) return;
  const release = warmCovers(items.filter(item => normalizeMangaDexId(item.manga_slug) || /^[a-z0-9]+(?:-+[a-z0-9]+)*-\d+$/.test(String(item.manga_slug || '')))
    .slice(0, 4).map(item => item.manga_thumb), 'visible');
  signal.addEventListener('abort', release, { once: true });
}

export type LibraryList = 'bookmarks' | 'follows' | 'history';

// The lazy page and the route loading screen subscribe to the same query.
// Keep mutation invalidation, raw history and the 30s freshness window intact.
export function libraryListOptions(list: LibraryList, enrich = true) {
  return queryOptions({
    queryKey: list === 'history' ? [list, enrich ? 'enriched' : 'raw'] : [list],
    queryFn: async ({ signal }) => {
      const service = list === 'history' ? historyApi : list === 'bookmarks' ? bookmarkApi : followApi;
      const data = await service.getAll();
      const items = (data[list] || []).map((item: any) => libraryRecord(item, enrich ? 256 : undefined));
      if (enrich) warmLibraryCovers(items, signal);
      return items;
    },
    staleTime: 30_000, gcTime: 5 * 60_000, retry: 1,
    refetchOnMount: true, refetchOnWindowFocus: true, refetchOnReconnect: true,
  });
}
