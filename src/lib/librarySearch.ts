import { queryOptions } from '@tanstack/react-query';
import { adaptListData } from './adapters';
import { mangaApi } from './api';

// Suggestions and the search screen use the same six private results per page.
// Keep pagination and the viewer ID together, including for in-flight requests.
export function librarySearchOptions(owner: string, keyword: string, page: number) {
  const normalized = keyword.trim().toLowerCase();
  return queryOptions({
    queryKey: ['private-library', owner, 'search', normalized, page],
    queryFn: async ({ signal }) => adaptListData(await mangaApi.librarySearch(keyword.trim(), page, signal)),
    staleTime: 60_000, gcTime: 120_000, retry: false,
  });
}
