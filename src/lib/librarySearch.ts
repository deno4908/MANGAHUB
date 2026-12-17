import { queryOptions } from '@tanstack/react-query';
import { adaptListData, adaptMangaItem } from './adapters';
import { mangaApi } from './api';
import type { Manga } from '@/types/manga';

export function temporarySearchFailure(error: unknown) {
  const status = (error as { status?: number })?.status;
  if (status) return status === 408 || status >= 500;
  return error instanceof Error && error.name !== 'AbortError' &&
    !/^(BANNED|MAINTENANCE_MODE|FORBIDDEN_ROLE|MANGA_HIDDEN)/.test(error.message);
}

function waitForRecovery(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, 650);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

// Suggestions and the search screen use the same six private results per page.
// Keep pagination and the viewer ID together, including for in-flight requests.
export function librarySearchOptions(owner: string, keyword: string, page: number,
  onMatches?: (items: Manga[]) => void) {
  const normalized = keyword.trim().toLowerCase();
  return queryOptions({
    queryKey: ['private-library', owner, 'search', normalized, page],
    queryFn: async ({ signal }) => {
      const fetchPage = async () => adaptListData(await mangaApi.librarySearch(keyword.trim(), page, signal,
        onMatches ? rows => onMatches(rows.map(adaptMangaItem)) : undefined));
      let first: ReturnType<typeof adaptListData> | undefined;
      try {
        first = await fetchPage();
        if (!first.sourceUnavailable) return first;
        if (first.items.length) onMatches?.(first.items);
      } catch (error) {
        if (!temporarySearchFailure(error)) throw error;
      }
      // Share a single recovery attempt between the dropdown and search page.
      await waitForRecovery(signal);
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      try {
        const next = await fetchPage();
        if (!next.sourceUnavailable) return next;
        if (next.items.length && next.items.length >= (first?.items.length ?? 0)) return next;
        if (first?.items.length) return first;
        throw new Error('Incomplete search results');
      } catch (error) {
        if (first?.items.length && temporarySearchFailure(error) && !signal.aborted) return first;
        throw error;
      }
    },
    staleTime: query => query.state.data?.sourceUnavailable || !query.state.data?.items.length ? 0 : 60_000,
    gcTime: 120_000, retry: false,
  });
}
