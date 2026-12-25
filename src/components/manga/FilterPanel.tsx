import { useFmpOwner } from '@/hooks/useFmpOwner';
import { useLibraryOwner } from '@/hooks/usePrivateLibrary';
import { useQuery } from '@tanstack/react-query';
import { useCategories } from '@/hooks/useApi';
import { useMangaStore } from '@/store/mangaStore';
import { mangaApi } from '@/lib/api';
import TagBadge from './TagBadge';
import { useSearchParams } from 'react-router-dom';
import { X, SlidersHorizontal, TrendingUp, Clock3, Star, ArrowUpAZ, Languages, ChevronDown } from 'lucide-react';
import { MANGADEX_TAG_GROUPS } from '@/lib/mangaDexTags';

const statusVi: Record<string, string> = {
  ongoing: 'Đang ra',
  completed: 'Hoàn thành',
  hiatus: 'Sắp ra mắt',
};

const translatedLanguageOptions = [
  { value: 'vi', label: 'Tiếng Việt' },
  { value: 'all', label: 'Tất cả bản dịch' },
  { value: 'en', label: 'English' },
  { value: 'id', label: 'Indonesian' },
  { value: 'ja', label: 'Japanese' },
  { value: 'ko', label: 'Korean' },
  { value: 'zh', label: 'Chinese (Simplified)' },
  { value: 'zh-hk', label: 'Chinese (Traditional)' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'it', label: 'Italian' },
  { value: 'es', label: 'Spanish' },
  { value: 'es-la', label: 'Spanish (LATAM)' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'pt-br', label: 'Portuguese (Brazil)' },
  { value: 'ru', label: 'Russian' },
  { value: 'th', label: 'Thai' },
  { value: 'tr', label: 'Turkish' },
  { value: 'uk', label: 'Ukrainian' },
  { value: 'pl', label: 'Polish' },
  { value: 'ar', label: 'Arabic' },
  { value: 'af', label: 'Afrikaans' },
  { value: 'sq', label: 'Albanian' },
  { value: 'az', label: 'Azerbaijani' },
  { value: 'eu', label: 'Basque' },
  { value: 'be', label: 'Belarusian' },
  { value: 'bn', label: 'Bengali' },
  { value: 'bg', label: 'Bulgarian' },
  { value: 'my', label: 'Burmese' },
  { value: 'ca', label: 'Catalan' },
  { value: 'cv', label: 'Chuvash' },
  { value: 'hr', label: 'Croatian' },
  { value: 'cs', label: 'Czech' },
  { value: 'da', label: 'Danish' },
  { value: 'nl', label: 'Dutch' },
  { value: 'eo', label: 'Esperanto' },
  { value: 'et', label: 'Estonian' },
  { value: 'tl', label: 'Filipino' },
  { value: 'fi', label: 'Finnish' },
  { value: 'ka', label: 'Georgian' },
  { value: 'el', label: 'Greek' },
  { value: 'he', label: 'Hebrew' },
  { value: 'hi', label: 'Hindi' },
  { value: 'hu', label: 'Hungarian' },
  { value: 'ga', label: 'Irish' },
  { value: 'jv', label: 'Javanese' },
  { value: 'kk', label: 'Kazakh' },
  { value: 'la', label: 'Latin' },
  { value: 'lt', label: 'Lithuanian' },
  { value: 'ms', label: 'Malay' },
  { value: 'mn', label: 'Mongolian' },
  { value: 'ne', label: 'Nepali' },
  { value: 'no', label: 'Norwegian' },
  { value: 'fa', label: 'Persian' },
  { value: 'ro', label: 'Romanian' },
  { value: 'sr', label: 'Serbian' },
  { value: 'sk', label: 'Slovak' },
  { value: 'sl', label: 'Slovenian' },
  { value: 'sv', label: 'Swedish' },
  { value: 'ta', label: 'Tamil' },
  { value: 'te', label: 'Telugu' },
  { value: 'ur', label: 'Urdu' },
  { value: 'uz', label: 'Uzbek' },
] as const;

const FilterPanel = () => {
  const { filters, setFilter, resetFilters } = useMangaStore();
  const [searchParams] = useSearchParams();
  const isMangaDexSource = searchParams.get('source') === 'mangadex';
  const isAllSources = !isMangaDexSource && searchParams.get('source') !== 'truyenqq';
  const owner = useLibraryOwner();
  const fmp = useFmpOwner();
  const onlyFmp = !!fmp && searchParams.get('source') === 'fapmanga';
  const isLibrary = Boolean(owner) && searchParams.get('source') === 'damconuong';
  const { data: publicCategories = [] } = useCategories(isAllSources ? 'all' : isMangaDexSource ? 'mangadex' : 'truyenqq', !isLibrary && !onlyFmp);
  const genres = useQuery({
    queryKey: ['private-library', owner, 'genres'], enabled: Boolean(owner && isAllSources && !onlyFmp),
    queryFn: ({ signal }) => mangaApi.libraryGenres(signal), staleTime: 30 * 60_000, retry: 1,
  });
  const includeFmp = !!fmp && isAllSources && !isLibrary;
  const extra = useQuery({
    queryKey: ['private-library', fmp, 'genres'], enabled: includeFmp,
    queryFn: ({signal}) => mangaApi.libraryGenres(signal, fmp), staleTime: 30 * 60_000, retry: 1,
  });
  // Keep private tags in the owner's query only. Missing/slow private data
  // must never hold up either public source or leak across a role change.
  const categoryMap = new Map(publicCategories.map(tag => [tag.slug, tag]));
  if (owner && isAllSources && !isLibrary) {
    for (const tag of genres.data || []) {
      if (tag.slug && tag.name && !categoryMap.has(tag.slug)) categoryMap.set(tag.slug, tag);
    }
  }
  if (includeFmp) for (const tag of extra.data || []) {
    if (tag.slug && tag.name && !categoryMap.has(tag.slug)) categoryMap.set(tag.slug, tag);
  }
  const categories = isLibrary ? genres.data || [] : onlyFmp ? extra.data || [] : [...categoryMap.values()];
  const toggleGenre = (slug: string) => {
    if (isLibrary) return setFilter('genres', filters.genres.includes(slug) ? [] : [slug]);
    const genres = filters.genres.includes(slug)
      ? filters.genres.filter(g => g !== slug)
      : [...filters.genres, slug];
    setFilter('genres', genres);
  };

  const statuses = isMangaDexSource || isAllSources
    ? ['ongoing', 'completed', 'hiatus', 'cancelled'] as const
    : ['ongoing', 'completed'] as const;
  return <FilterPanelView filters={filters} setFilter={setFilter} resetFilters={resetFilters}
    categories={categories} toggleGenre={toggleGenre} statuses={statuses} isMangaDexSource={isMangaDexSource}
    genreError={isLibrary && genres.isError && <button className="text-sm text-primary" onClick={() => genres.refetch()}>Tải lại thể loại</button>} />;
};

type FilterState = ReturnType<typeof useMangaStore.getState>['filters'];
export const FilterPanelView = ({ filters, setFilter, resetFilters, categories, toggleGenre,
  statuses = ['ongoing', 'completed'], isMangaDexSource = false, genreError, statusLabels = statusVi,
}: {
  filters: FilterState;
  setFilter: ReturnType<typeof useMangaStore.getState>['setFilter'];
  resetFilters: () => void;
  categories: { slug: string; name: string; group?: string }[];
  toggleGenre: (slug: string) => void;
  statuses?: readonly string[];
  isMangaDexSource?: boolean;
  genreError?: React.ReactNode;
  statusLabels?: Record<string, string>;
}) => {
  const years = Array.from({ length: 10 }, (_, i) => new Date().getFullYear() - i);
  const sorts = [
    { value: 'popular' as const, label: 'Phổ biến', icon: TrendingUp },
    { value: 'latest' as const, label: 'Mới nhất', icon: Clock3 },
    { value: 'rating' as const, label: 'Đánh giá', icon: Star },
    { value: 'alphabetical' as const, label: 'A-Z', icon: ArrowUpAZ },
  ];

  const hasFilters =
    filters.genres.length > 0 ||
    filters.status ||
    filters.year ||
    filters.minRating > 0 ||
    String(filters.translatedLanguage || 'vi') !== 'vi';

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2 mb-1">
        <SlidersHorizontal className="w-4 h-4 text-primary" />
        <h3 className="font-comic text-base text-gradient">Bộ lọc</h3>
      </div>

      {/* Sort */}
      <div>
        <h4 className="text-xs font-bold mb-2 text-foreground/80 uppercase tracking-wider">Sắp xếp</h4>
        <div className="flex flex-wrap gap-1.5">
          {sorts.map(s => (
            <button
              key={s.value}
              onClick={() => setFilter('sort', s.value)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                filters.sort === s.value
                  ? 'bg-primary text-primary-foreground comic-shadow'
                  : 'bg-secondary text-muted-foreground hover:text-foreground border border-border/50'
              }`}
            >
              <span className="inline-flex items-center gap-1"><s.icon className="w-3.5 h-3.5" /> {s.label}</span>
            </button>
          ))}
        </div>
      </div>

      {isMangaDexSource && (
        <div>
          <h4 className="text-xs font-bold mb-2 text-foreground/80 uppercase tracking-wider">Bản dịch MangaDex</h4>
          <label className="relative block">
            <Languages className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <select
              value={filters.translatedLanguage || 'vi'}
              onChange={(event) => setFilter('translatedLanguage', event.target.value)}
              className="w-full appearance-none rounded-lg border border-border/60 bg-secondary py-2 pl-9 pr-8 text-xs font-semibold text-foreground outline-none transition-colors hover:border-primary/50 focus:border-primary"
            >
              {translatedLanguageOptions.map((language) => (
                <option key={language.value} value={language.value}>
                  {language.label}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          </label>
        </div>
      )}

      {/* Genres */}
      <div>
        <h4 className="text-xs font-bold mb-2 text-foreground/80 uppercase tracking-wider">Thể loại</h4>
        <div className="space-y-3">
          {genreError}
          {(isMangaDexSource ? MANGADEX_TAG_GROUPS : [{ group: 'all', label: '' }]).map(section => (
            <div key={section.group}>
              {section.label && <h5 className="mb-1.5 text-xs font-semibold text-muted-foreground">{section.label}</h5>}
              <div className="flex flex-wrap gap-1.5">
                {categories.filter(cat => section.group === 'all' || ('group' in cat && cat.group === section.group)).map(cat => (
                  <TagBadge
                    key={cat.slug}
                    tag={cat.name}
                    active={filters.genres.includes(cat.slug)}
                    onClick={() => toggleGenre(cat.slug)}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Status */}
      <div>
        <h4 className="text-xs font-bold mb-2 text-foreground/80 uppercase tracking-wider">Trạng thái</h4>
        <div className="flex flex-wrap gap-1.5">
          {statuses.map(s => (
            <button
              key={s}
              onClick={() => setFilter('status', filters.status === s ? null : s as FilterState['status'])}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                filters.status === s
                  ? 'bg-primary text-primary-foreground comic-shadow'
                  : 'bg-secondary text-muted-foreground hover:text-foreground border border-border/50'
              }`}
            >
              {statusLabels[s] || (s === 'cancelled' ? 'Đã huỷ' : s)}
            </button>
          ))}
        </div>
      </div>

      {/* Year */}
      <div>
        <h4 className="text-xs font-bold mb-2 text-foreground/80 uppercase tracking-wider">Năm</h4>
        <div className="flex flex-wrap gap-1.5">
          {years.map(y => (
            <button
              key={y}
              onClick={() => setFilter('year', filters.year === y ? null : y)}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                filters.year === y
                  ? 'bg-primary text-primary-foreground comic-shadow'
                  : 'bg-secondary text-muted-foreground hover:text-foreground border border-border/50'
              }`}
            >
              {y}
            </button>
          ))}
        </div>
      </div>

      {/* Rating */}
      <div>
        <h4 className="text-xs font-bold mb-2 text-foreground/80 uppercase tracking-wider">Đánh giá tối thiểu</h4>
        <div className="flex flex-wrap gap-1.5">
          {[0, 3, 3.5, 4, 4.5].map(r => (
            <button
              key={r}
              onClick={() => setFilter('minRating', r)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                filters.minRating === r
                  ? 'bg-primary text-primary-foreground comic-shadow'
                  : 'bg-secondary text-muted-foreground hover:text-foreground border border-border/50'
              }`}
            >
              {r === 0 ? 'Tất cả' : <span className="inline-flex items-center gap-1">{r}+ <Star className="w-3.5 h-3.5" /></span>}
            </button>
          ))}
        </div>
      </div>

      {hasFilters && (
        <button
          onClick={resetFilters}
          className="flex items-center gap-1.5 text-xs font-bold text-manga-red hover:underline mt-2"
        >
          <X className="w-3 h-3" />
          Xoá bộ lọc
        </button>
      )}
    </div>
  );
};

export default FilterPanel;
