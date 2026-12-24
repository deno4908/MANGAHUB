import { isFmp } from '@/lib/fmp';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { mangaApi } from '@/lib/api';
import { adaptListData } from '@/lib/adapters';
import { catalogRetryDelay } from '@/lib/retryAfter';
import type { Manga, MangaStatus, SortOption } from '@/types/manga';

export function mixedFilters(params = new URLSearchParams()) {
  const sort = params.get('sort') || 'popular';
  const status = params.get('status');
  const year = Number(params.get('year'));
  return {
    sort: (['popular', 'latest', 'rating', 'alphabetical'].includes(sort) ? sort : 'popular') as SortOption,
    genres: (params.get('genre') || params.get('genres') || params.get('tag') || '').split(',').filter(Boolean),
    status: (['ongoing', 'completed', 'hiatus', 'cancelled'].includes(status || '') ? status : null) as MangaStatus | null,
    year: year >= 1000 && year <= 3000 ? year : null,
    minRating: Math.max(0, Math.min(5, Number(params.get('minRating') || params.get('rating')) || 0)),
    search: params.get('q') || '', translatedLanguage: 'vi',
  };
}
export type MixedBrowseFilters = ReturnType<typeof mixedFilters>;
const selections = new WeakMap<QueryClient, Map<string, string>>();

function temporaryCatalogFailure(error: unknown) {
  const value = error as { status?: number; retryable?: boolean; message?: string } | null;
  if (value?.retryable === false || /^(MAINTENANCE_MODE|BANNED|FORBIDDEN_ROLE::|MANGA_HIDDEN::)/.test(value?.message || '')) return false;
  return !value?.status || value.status >= 500 || [408, 425, 429].includes(value.status);
}

export function mixedBrowseOptions(client: QueryClient, filters: MixedBrowseFilters, mature: boolean, page: number, owner = '', onlyLibrary = false) {
  let snapshots = selections.get(client);
  if (!snapshots) { snapshots = new Map(); selections.set(client, snapshots); }
  const selectedKey = owner ? JSON.stringify([owner, onlyLibrary, filters]) : JSON.stringify(filters);
  const namespace = owner ? 'private-browse' : 'manga';
  const snapshotKey = JSON.stringify([selectedKey, mature]);
  // Live DCN uses the same first window as Home for unfiltered, unranked
  // releases. Keep the original fetch time and never seed other users/sorts.
  const reusePreview = owner && !isFmp(owner) && mature && onlyLibrary && page === 1
    && (filters.sort === 'popular' || filters.sort === 'latest') && !filters.genres.length
    && !filters.search && !filters.status && !filters.year && !filters.minRating;
  const preview = reusePreview
    ? client.getQueryState<Manga[]>(['private-library', owner, 'preview', '']) : undefined;
  // A returning mobile tab can paint its own last verified window during a
  // refresh. A stale preview must never suppress that refresh or mask a 403.
  const age = preview ? Date.now() - preview.dataUpdatedAt : Infinity;
  const releases = preview?.data && !preview.isInvalidated && age < 300_000
    ? preview.data.filter(item => item.source === 'damconuong' && item.libraryGroups?.includes('latest')) : [];
  const windowData = releases.length >= 24 ? {
    items: releases.slice(0, 24), currentPage: 1, totalItems: releases.length, totalPages: Math.ceil(releases.length / 24),
    sourceUnavailable: false, rankingPending: false, publicCount: 0, feedSnapshot: undefined,
  } : undefined;
  return queryOptions({
    queryKey: [namespace, 'mixed-browse-v1', selectedKey, mature, page],
    initialData: age < 60_000 ? windowData : undefined,
    placeholderData: age >= 60_000 ? windowData : undefined,
    initialDataUpdatedAt: preview?.dataUpdatedAt,
    queryFn: async ({ signal }) => {
      const result = await mangaApi.getMixedBrowse({ page, libraryScope: isFmp(owner) ? (onlyLibrary ? 'fapmanga' : 'fmp-all') : owner ? (onlyLibrary ? 'damconuong' : 'all') : undefined, sort: filters.sort, genreSlugs: filters.genres,
        status: filters.status || '', year: filters.year, minRating: filters.minRating,
        keyword: filters.search, showMature: mature, signal,
        snapshot: page > 1 ? snapshots.get(snapshotKey) : '' });
      if (result?.data?.index_pending) throw new Error('Danh sách đang được chuẩn bị. Vui lòng thử lại sau.');
      if (!Array.isArray(result?.data?.items)) throw new Error('Chưa tải được danh sách truyện.');
      const empty = result.data.items.length === 0;
      const unfiltered = !filters.genres.length && !filters.search.trim() &&
        !filters.status && !filters.year && !filters.minRating;
      // A failed/incomplete window cannot replace a valid cached page or
      // establish that this populated public catalog has no titles.
      if (empty && (result.data.source_error || result.data.source_unavailable ||
          Number(result.data.params?.pagination?.totalItems) > 0 || (!onlyLibrary && unfiltered && !result.data.feed_snapshot))) {
        throw new Error('Chưa tải được danh sách truyện.');
      }
      const nextSnapshot = result.data.feed_snapshot;
      if (nextSnapshot) {
        if (page === 1 && snapshots.get(snapshotKey) !== nextSnapshot) {
          client.removeQueries({ predicate: cached => cached.queryKey[0] === namespace && cached.queryKey[1] === 'mixed-browse-v1'
            && cached.queryKey[2] === selectedKey && cached.queryKey[3] === mature && cached.queryKey[4] !== 1 });
        }
        snapshots.set(snapshotKey, nextSnapshot);
      }
      while (snapshots.size > 16) snapshots.delete(snapshots.keys().next().value!);
      return { ...adaptListData(result), feedSnapshot: nextSnapshot,
        publicCount: owner && typeof result.data.public_count === 'number' ? result.data.public_count as number : undefined };
    },
    staleTime: 60_000, gcTime: 15 * 60_000,
    retry: (attempt, error) => attempt < 1 && temporaryCatalogFailure(error),
    retryDelay: catalogRetryDelay,
    refetchOnWindowFocus: query => Boolean(owner) || query.state.status === 'error' && temporaryCatalogFailure(query.state.error),
    refetchInterval: query => {
      if (query.state.status === 'error') {
        const attempts = query.state.errorUpdateCount;
        return temporaryCatalogFailure(query.state.error) && attempts <= 3
          ? Math.max(catalogRetryDelay(attempts, query.state.error), 1000) : false;
      }
      if (owner.startsWith('fmp:') && page === 1 && !filters.search && filters.sort === 'latest') return 25_000;
      return owner && page === 1 && !filters.search && (onlyLibrary || filters.sort === 'latest') ? 60_000 : false;
    },
    refetchIntervalInBackground: false,
  });
}
