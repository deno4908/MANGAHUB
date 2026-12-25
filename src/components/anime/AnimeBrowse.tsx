import { useSearchParams, useLocation } from 'react-router-dom';
import { Search } from 'lucide-react';
import BrowseLayout from '@/components/manga/BrowseLayout';
import { FilterPanelView } from '@/components/manga/FilterPanel';
import MangaPagination from '@/components/manga/MangaPagination';
import { useMangaStore } from '@/store/mangaStore';
import { useAnimeCatalog, useAnimeGenres, useAnimeStats, withAnimeStats, useAdultEnabled, useAdultGenres } from '@/hooks/useAnimeApi';
import { MangaGridSkeleton } from '@/components/manga/Skeletons';
import AnimeLoadState from './AnimeLoadState';
import { AnimeGrid } from './AnimeGrid';

type Filters = ReturnType<typeof useMangaStore.getState>['filters'];
type Source = 'all' | 'anime' | 'adult';
const STANDARD_SORTS = ['popular', 'latest', 'rating', 'alphabetical'] as const;

export default function AnimeBrowse() {
  const [params, setParams] = useSearchParams();
  const { pathname } = useLocation();
  const adultEnabled = useAdultEnabled();
  const rawSource = params.get('source');
  const source: Source = rawSource === 'adult' && adultEnabled ? 'adult' : rawSource === 'anime' ? 'anime' : 'all';
  const selectSource = (value: Source) => {
    if (value === source) return;
    const next = new URLSearchParams(params);
    next.set('source', value);
    next.delete('page');
    next.delete('genre');
    setParams(next);
  };
  const rawSort = params.get('sort');
  const sort = (STANDARD_SORTS as readonly string[]).includes(rawSort || '') ? rawSort as Filters['sort'] : 'latest';
  const filters: Filters = {
    genres: (params.get('genre') || '').split(',').filter(Boolean),
    status: params.get('status') as Filters['status'] || null,
    year: Number(params.get('year')) || null,
    minRating: Number(params.get('min_rating')) || 0,
    sort,
    search: params.get('q') || '', translatedLanguage: 'vi',
  };
  const setFilter: ReturnType<typeof useMangaStore.getState>['setFilter'] = (key, value) => {
    const name = ({genres: 'genre', minRating: 'min_rating', search: 'q'} as Partial<Record<keyof Filters, string>>)[key] || key;
    const next = new URLSearchParams(params);
    const text = Array.isArray(value) ? value.join(',') : value == null ? '' : String(value);
    if (text && text !== '0') next.set(name, text); else next.delete(name);
    next.delete('page'); setParams(next, {replace: true});
  };
  const animeEnabled = source !== 'adult';
  const adultEnabledQuery = adultEnabled && (source === 'adult' || source === 'all');
  const animeGenres = useAnimeGenres(animeEnabled);
  const adultGenres = useAdultGenres(adultEnabledQuery);
  const animeGenreList = animeGenres.data?.genres || [];
  const adultGenreList = adultGenres.data?.genres || [];
  const categories = source === 'all' && adultEnabled
    ? [...animeGenreList, ...adultGenreList.filter(g => !animeGenreList.some(a => a.slug === g.slug))]
    : source === 'adult' ? adultGenreList : animeGenreList;
  const catalogParams = new URLSearchParams();
  for (const [key, value] of params) {
    if (['page', 'genre', 'q', 'year', 'status', 'min_rating'].includes(key)) catalogParams.set(key, value);
  }
  catalogParams.set('sort', filters.sort);
  const query = useAnimeCatalog(catalogParams.toString(), source, adultEnabledQuery);
  const stats = useAnimeStats(query.data?.items || []);
  const visible = withAnimeStats(query.data?.items || [], stats.data);
  const page = query.data?.page || Math.max(1, Math.floor(Number(params.get('page')) || 1));
  const totalPages = query.data?.totalPages || 1;
  const reset = () => { const next = new URLSearchParams(); if (filters.search) next.set('q', filters.search); next.set('source', source); setParams(next); };
  const sourceTabs: {value: Source; label: string}[] = [
    { value: 'all', label: 'Tất cả phim' }, { value: 'anime', label: 'Anime' },
    ...(adultEnabled ? [{ value: 'adult' as const, label: '18+' }] : []),
  ];
  return <BrowseLayout title="Khám Phá Anime" ready={query.isSuccess}
    tabs={<div className="mb-6 flex flex-wrap items-center gap-2" role="group" aria-label="Nguồn phim">{sourceTabs.map(({ value, label }) => <button key={value} type="button" aria-pressed={source === value} onClick={() => selectSource(value)}
      className={`px-3 py-1.5 rounded-lg text-sm font-semibold transition-all ${source === value ? 'bg-primary text-primary-foreground comic-shadow' : 'bg-secondary text-muted-foreground hover:text-foreground'}`}>{label}</button>)}<span className="text-xs text-muted-foreground">MangaHub</span></div>}
    filters={<FilterPanelView filters={filters} setFilter={setFilter} resetFilters={reset} categories={categories}
      toggleGenre={genre => setFilter('genres', filters.genres.includes(genre) ? [] : [genre])}
      statusLabels={{ongoing: 'Đang phát sóng', completed: 'Hoàn thành'}} />}>
    {pathname === '/search' && <div className="relative mb-4"><Search className="absolute left-3 top-3 w-4 h-4 text-muted-foreground" /><input aria-label="Tìm theo tên anime" placeholder="Tìm theo tên anime…" value={filters.search} onChange={e => setFilter('search', e.target.value)} className="w-full pl-9 pr-4 py-2 rounded-lg bg-muted border border-border text-sm focus:outline-none focus:ring-2 focus:ring-primary/20" /></div>}
    {query.isPending ? <MangaGridSkeleton count={24} /> : query.isError ? <AnimeLoadState error retry={() => void query.refetch()} /> : <>
      <p className="text-sm text-muted-foreground mb-4">{visible.length} kết quả trang này</p>
      <AnimeGrid items={visible} />
      <div className="mt-8"><MangaPagination currentPage={page} totalPages={totalPages} onPageChange={number => {const next = new URLSearchParams(params); next.set('page', String(number)); setParams(next); window.scrollTo({top: 0, behavior: 'instant'});}} /></div>
    </>}
  </BrowseLayout>;
}
