import BrowseLayout from '@/components/manga/BrowseLayout';
import { useFmpOwner } from '@/hooks/useFmpOwner';
import { privateSource, isFmp } from '@/lib/fmp';
import { useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMangaStore } from '@/store/mangaStore';
import { useSettingsStore } from '@/store/settingsStore';
import { mangaApi } from '@/lib/api';
import { mixedFilters, mixedBrowseOptions } from '@/lib/mixedBrowse';
import { useLibraryOwner } from '@/hooks/usePrivateLibrary';
import { useMixedBrowsePrefetch } from '@/hooks/useMixedBrowsePrefetch';
import BrowseSourceTabs, { type BrowseSource } from '@/components/manga/BrowseSourceTabs';
import FilterPanel from '@/components/manga/FilterPanel';
import MangaGrid from '@/components/manga/MangaGrid';
import MangaPagination from '@/components/manga/MangaPagination';
import { MangaGridSkeleton } from '@/components/manga/Skeletons';
export default function MixedBrowseManga() {
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const filters = useMangaStore(state => state.filters);
  const mature = useSettingsStore(state => state.settings.privacy.showMatureContent);
  const dcn = useLibraryOwner();
  const fmp = useFmpOwner();
  const active: BrowseSource = dcn && params.get('source') === 'damconuong' ? 'damconuong'
    : fmp && params.get('source') === 'fapmanga' ? 'fapmanga' : 'all';
  const owner = active === 'damconuong' ? dcn : fmp || dcn;
  const onlyLibrary = active !== 'all';
  const url = params.toString();
  const selected = useMemo(() => mixedFilters(new URLSearchParams(url)), [url]);
  const selectedKey = JSON.stringify(selected);
  const storeKey = JSON.stringify({ ...filters, translatedLanguage: 'vi' });
  const last = useRef<{ url: string | null; filters: string }>({ url: null, filters: '' });
  // URL navigation (including Back/Forward) wins over persisted store state.
  // A filter click then writes its new state to the URL and resets page/order.
  useEffect(() => {
    if (last.current.url !== url) {
      last.current = { url, filters: selectedKey };
      useMangaStore.setState({ filters: selected });
    } else if (last.current.filters !== storeKey) {
      last.current.filters = storeKey;
      const next = new URLSearchParams({ source: active, sort: filters.sort });
      if (filters.genres.length) next.set('genre', filters.genres.join(','));
      if (filters.status) next.set('status', filters.status);
      if (filters.year) next.set('year', String(filters.year));
      if (filters.minRating) next.set('minRating', String(filters.minRating));
      if (filters.search) next.set('q', filters.search);
      setParams(next);
    }
  }, [url, selectedKey, storeKey, filters, selected, setParams, active]);
  const page = Math.max(1, Math.floor(Number(params.get('page')) || 1));
  const query = useQuery(mixedBrowseOptions(client, selected, mature, page, owner, onlyLibrary));
  const changePage = (number: number) => {
    const next = new URLSearchParams(params);
    if (number <= 1) next.delete('page'); else next.set('page', String(number));
    setParams(next);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };
  const changeSource = (source: BrowseSource) => {
    if (source === active) return;
    const next = new URLSearchParams(params);
    next.delete('page');
    if (onlyLibrary || privateSource(source)) next.delete('genre');
    next.set('source', source);
    setParams(next);
  };
  const data = query.data;
  const count = useQuery({
    queryKey: ['private-library', owner, 'count'],
    enabled: Boolean(owner && !isFmp(owner) && !query.isPlaceholderData && data?.publicCount !== undefined),
    queryFn: ({ signal }) => mangaApi.libraryCount(signal),
    staleTime: 15 * 60_000, gcTime: 15 * 60_000, retry: false,
  });
  const totalPages = data?.publicCount !== undefined && count.data
    ? Math.ceil((data.publicCount + count.data.count) / 24) : data?.totalPages;
  const pageIntent = useMixedBrowsePrefetch(query.isSuccess && !query.isPlaceholderData, selected, mature,
    [page + 1, page + 2].filter(number => number <= (totalPages || 0)), owner, onlyLibrary);
  return <BrowseLayout title="Khám Phá Truyện" ready={query.isSuccess}
    tabs={<BrowseSourceTabs active={active} onChange={changeSource} />} filters={<FilterPanel />}>
        {query.isPending ? <MangaGridSkeleton count={24} /> : query.isError && !data ? <div role="alert" className="py-16 text-center text-muted-foreground">
          <p>Chưa tải được danh sách truyện. Vui lòng thử lại.</p>
          <button className="mt-4 text-primary" onClick={() => query.refetch()}>Thử lại</button>
        </div> : data && <>
          <p className="text-sm text-muted-foreground mb-4">{data.items.length} kết quả trang này</p>
          <MangaGrid manga={data.items} paginated />
          {!data.items.length && <p className="py-16 text-center text-muted-foreground">Không tìm thấy truyện phù hợp.</p>}
          <div className="mt-8"><MangaPagination currentPage={data.currentPage} totalPages={totalPages || data.totalPages} onPageChange={changePage} onPageIntent={pageIntent} /></div>
        </>}
  </BrowseLayout>;
}
