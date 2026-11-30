import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { mangaApi } from '@/lib/api';
import { adaptListData } from '@/lib/adapters';
import type { MangaStatus, SortOption } from '@/types/manga';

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

export function mixedBrowseOptions(client: QueryClient, filters: MixedBrowseFilters, mature: boolean, page: number) {
  let snapshots = selections.get(client);
  if (!snapshots) { snapshots = new Map(); selections.set(client, snapshots); }
  const selectedKey = JSON.stringify(filters);
  const snapshotKey = JSON.stringify([selectedKey, mature]);
  return queryOptions({
    queryKey: ['manga', 'mixed-browse-v1', selectedKey, mature, page],
    queryFn: async ({ signal }) => {
      const result = await mangaApi.getMixedBrowse({ page, sort: filters.sort, genreSlugs: filters.genres,
        status: filters.status || '', year: filters.year, minRating: filters.minRating,
        keyword: filters.search, showMature: mature, signal,
        snapshot: page > 1 ? snapshots.get(snapshotKey) : '' });
      if (result?.data?.index_pending) throw new Error('Danh sách đang được chuẩn bị. Vui lòng thử lại sau.');
      if (!Array.isArray(result?.data?.items)) throw new Error('Chưa tải được danh sách truyện.');
      const nextSnapshot = result.data.feed_snapshot;
      if (nextSnapshot) {
        if (page === 1 && snapshots.get(snapshotKey) !== nextSnapshot) {
          client.removeQueries({ predicate: cached => cached.queryKey[0] === 'manga' && cached.queryKey[1] === 'mixed-browse-v1'
            && cached.queryKey[2] === selectedKey && cached.queryKey[3] === mature && cached.queryKey[4] !== 1 });
        }
        snapshots.set(snapshotKey, nextSnapshot);
      }
      while (snapshots.size > 16) snapshots.delete(snapshots.keys().next().value!);
      return { ...adaptListData(result), feedSnapshot: nextSnapshot };
    },
    staleTime: 60_000, gcTime: 15 * 60_000, retry: 1, refetchOnWindowFocus: false,
  });
}
