import { useSearchParams, useLocation } from 'react-router-dom';
import { Search } from 'lucide-react';
import BrowseLayout from '@/components/manga/BrowseLayout';
import { FilterPanelView } from '@/components/manga/FilterPanel';
import MangaPagination from '@/components/manga/MangaPagination';
import { useMangaStore } from '@/store/mangaStore';
import { useAnimeBrowse, useAnimeGenres, useAnimeStats, withAnimeStats, animeStars } from '@/hooks/useAnimeApi';
import AnimeLoadState from './AnimeLoadState';
import { AnimeGrid } from './AnimeGrid';

type Filters = ReturnType<typeof useMangaStore.getState>['filters'];


export default function AnimeBrowse() {
  const [params, setParams] = useSearchParams();
  const { pathname } = useLocation();
  const filters: Filters = {
    genres: (params.get('genre') || '').split(',').filter(Boolean),
    status: params.get('status') as Filters['status'] || null,
    year: Number(params.get('year')) || null,
    minRating: Number(params.get('min_rating')) || 0,
    sort: params.get('sort') as Filters['sort'] || 'latest',
    search: params.get('q') || '', translatedLanguage: 'vi',
  };
  const setFilter: ReturnType<typeof useMangaStore.getState>['setFilter'] = (key, value) => {
    const name = ({genres: 'genre', minRating: 'min_rating', search: 'q'} as Partial<Record<keyof Filters, string>>)[key] || key;
    const next = new URLSearchParams(params);
    const text = Array.isArray(value) ? value.join(',') : value == null ? '' : String(value);
    if (text && text !== '0') next.set(name, text); else next.delete(name);
    next.delete('page'); setParams(next, {replace: true});
  };
  const genres = useAnimeGenres();
  const sourceParams = new URLSearchParams();
  for (const [key, value] of params) if (['page','genre','q','year','sort','country','category'].includes(key)) sourceParams.set(key,value);
  const query = useAnimeBrowse(sourceParams.toString());
  const data = query.data;
  const stats = useAnimeStats(data?.items || []);
  let visible = withAnimeStats(data?.items || [],stats.data);
  if (filters.status) visible = visible.filter(a => filters.status === 'ongoing' ? a.status === 'Đang phát sóng' : a.status === 'Hoàn thành');
  if (filters.minRating) visible = visible.filter(a => animeStars(a) >= filters.minRating);
  const totalPages = data?.totalPages || 1;
  const page = data?.page || 1;
  const reset = () => { const next = new URLSearchParams(); if (filters.search) next.set('q', filters.search); setParams(next); };
  return <BrowseLayout title="Khám Phá Anime"
    tabs={<div className="mb-6 flex flex-wrap items-center gap-2" aria-label="Nguồn anime"><button type="button" aria-pressed="true" className="px-3 py-1.5 rounded-lg text-sm font-semibold transition-all bg-primary text-primary-foreground comic-shadow">Tất cả anime</button><span className="text-xs text-muted-foreground">MangaHub</span></div>}
    filters={<FilterPanelView filters={filters} setFilter={setFilter} resetFilters={reset} categories={genres.data?.genres || []}
      toggleGenre={genre => setFilter('genres', filters.genres.includes(genre) ? [] : [genre])}
      statusLabels={{ongoing: 'Đang phát sóng', completed: 'Hoàn thành'}} />}>
    {pathname === '/search' && <div className="relative mb-4"><Search className="absolute left-3 top-3 w-4 h-4 text-muted-foreground" /><input aria-label="Tìm theo tên anime" placeholder="Tìm theo tên anime…" value={filters.search} onChange={e => setFilter('search', e.target.value)} className="w-full pl-9 pr-4 py-2 rounded-lg bg-muted border border-border text-sm focus:outline-none focus:ring-2 focus:ring-primary/20" /></div>}
    <p className="text-sm text-muted-foreground mb-4">{visible.length} kết quả trang này</p>
    {(filters.status || filters.minRating > 0) && <p className="text-xs text-muted-foreground mb-3">Trạng thái và đánh giá lọc trong trang hiện tại. Nguồn chưa hỗ trợ hai bộ lọc này trên toàn danh sách.</p>}
    {filters.year && filters.genres.length > 0 && <p className="text-xs text-muted-foreground mb-3">Nguồn ưu tiên lọc năm, thể loại không được áp dụng đồng thời với năm.</p>}
    {query.isPending ? <AnimeLoadState /> : query.isError ? <AnimeLoadState error retry={() => void query.refetch()} /> : <AnimeGrid items={visible} />}
    <div className="mt-8"><MangaPagination currentPage={page} totalPages={totalPages} onPageChange={number => {const next = new URLSearchParams(params); next.set('page', String(number)); setParams(next); window.scrollTo({top: 0, behavior: 'instant'});}} /></div>
  </BrowseLayout>;
}
