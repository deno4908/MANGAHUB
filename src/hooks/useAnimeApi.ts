import { useQuery, useQueryClient } from '@tanstack/react-query';
import { animeRequest, ratingApi } from '@/lib/api';
import { animeIdentity } from '@/lib/animeIdentity';
import { useUserStore } from '@/store/userStore';
import { useSettingsStore } from '@/store/settingsStore';
import { type Anime, type AnimeDetailData, type AnimeServer, useAnimePreferences } from '@/lib/anime';

export type SourceCard = {slug: string; title?: string; altTitle?: string; originTitle?: string; name?: string;
  poster?: string; backdrop?: string; thumb?: string; thumb_url?: string; year?: string | number; description?: string;
  genres?: {name: string; slug: string}[]; episodeLabel?: string; episodeCount?: number; status?: string;
  rating?: number | string; imdb?: number | string; quality?: string; lang?: string; directors?: string[]; authors?: string[]};
export type SourceHome = {hero: SourceCard[]; sections: {title: string; cards: SourceCard[]}[]; source?: string; offline?: boolean};
export type SourceBrowse = {items: SourceCard[]; page: number; totalPages: number; itemCount: number; source?: string; offline?: boolean};
export type SourceDetail = SourceCard & {servers: AnimeServer[]; related: SourceCard[]; defaultServerIndex: number};
type CatalogCard = SourceCard & {catalogSource?: 'anime' | 'adult'; localRating?: number; ratingCount?: number; localViews?: number};

export function useAnimeCatalog(params: string, source: 'all' | 'anime' | 'adult', includeAdult: boolean, enabled = true) {
  const owner = useUserStore(s => s.user?.id || '');
  const allowed = useAdultEnabled() && includeAdult;
  const query = new URLSearchParams(params);
  query.set('source', source);
  query.set('include_adult', allowed ? 'true' : 'false');
  const key = query.toString();
  return useQuery({queryKey: ['anime', owner, 'catalog', key], enabled: !!owner && enabled && (source !== 'adult' || allowed),
    staleTime: 60_000,
    retry: (count, error) => error.message.includes('Đang chuẩn bị danh mục phim') ? count < 8 : count < 1,
    retryDelay: (count, error) => error.message.includes('Đang chuẩn bị danh mục phim') ? 5000 : Math.min(1000 * 2 ** count, 30000),
    queryFn: async ({signal}) => {
      const data = await animeRequest<{items: CatalogCard[]; page: number; totalPages: number; totalCount: number}>('/catalog?' + key, {signal});
      return {...data, items: data.items.filter(row => row.catalogSource !== 'adult' || allowed).map(row => ({
        ...(row.catalogSource === 'adult' ? adaptAdult(row) : adaptAnime(row)),
        localRating: row.localRating, ratingCount: row.ratingCount, views: row.localViews,
      }))};
    }});
}

export function adaptAnime(row: SourceCard): Anime {
  const label = row.episodeLabel || row.status || '';
  const count = row.episodeCount || Number(label.match(/\((\d+)\//)?.[1] || label.match(/\d+/)?.[0]) || 0;
  const rating = Number(row.rating || row.imdb);
  return {id: row.slug, title: row.title || row.name || row.slug, originalTitle: row.altTitle || row.originTitle || '',
    description: (row.description || '').replace(/<[^>]+>/g, ''), genres: (row.genres || []).map(g => g.name),
    genreSlugs: (row.genres || []).map(g => g.slug), year: Number(row.year) || 0, episodes: count,
    status: /hoàn\s*tất|hoàn\s*thành|full/i.test(label) ? 'Hoàn thành' : 'Đang phát sóng', color: 'from-slate-800 to-slate-950',
    poster: row.poster || row.thumb || row.thumb_url, backdrop: row.backdrop, rating: rating > 0 && rating <= 10 ? rating : null,
    episodeLabel: label || 'Đang cập nhật', language: row.lang, quality: row.quality, directors: row.directors, authors: row.authors};
}

// ── Opt-in 18+ source (only rendered for admins who enable the setting) ──
export const ADULT_ID_PREFIX = 'adult--';
export const isAdultAnimeId = (id?: string | null) => String(id || '').startsWith(ADULT_ID_PREFIX);
export const adultSlugFromId = (id?: string | null) => String(id || '').slice(ADULT_ID_PREFIX.length);

export function useAdultEnabled() {
  const isAdmin = useUserStore(s => String(s.user?.role || '').toLowerCase() === 'admin');
  const showMature = useSettingsStore(s => s.settings.privacy.showMatureContent === true);
  return isAdmin && showMature;
}

export type AdultCard = SourceCard & {slug: string; episode?: string | number | null; episodeNumber?: number | null;
  duration?: number | null; views?: number | null; likes?: number | null; studios?: {name: string; slug: string}[];
  episodeCount?: number};

export function groupAdultCards(rows: AdultCard[]): AdultCard[] {
  const groups = new Map<string, {row: AdultCard; episodeCount: number; slugs: Set<string>}>();
  for (const row of rows || []) {
    if (!row || !row.slug) continue;
    const key = String(row.title || row.name || row.slug).trim().toLocaleLowerCase('vi').replace(/\s+/g, ' ');
    const ep = Number(row.episodeNumber ?? row.episode ?? 0) || 0;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {row: {...row}, episodeCount: 1, slugs: new Set([row.slug])});
      continue;
    }
    if (group.slugs.has(row.slug)) continue;
    group.slugs.add(row.slug);
    group.episodeCount += 1;
    const previousEp = Number(group.row.episodeNumber ?? group.row.episode ?? 0) || 0;
    const genres = [...new Map([...(group.row.genres || []), ...(row.genres || [])].map(genre => [genre.slug, genre])).values()];
    if (ep >= previousEp) group.row = {...group.row, ...row, poster: row.poster || group.row.poster, backdrop: row.backdrop || group.row.backdrop};
    group.row.genres = genres;
  }
  return [...groups.values()].map(({row, episodeCount}) => ({...row, episodeCount}));
}
export type AdultHome = {hero?: AdultCard[]; sections?: {title?: string; key?: string; episodes?: AdultCard[]}[]};
export type AdultBrowse = {items?: AdultCard[]; page?: number; totalPages?: number; totalCount?: number};
export type AdultVariant = {id: string; codec?: string | null; resolution?: number | null; width?: number | null;
  height?: number | null; bandwidth?: number | null; tier?: string; premium_only?: boolean};
export type AdultDetail = {
  episode?: AdultCard & {description?: string; animationType?: string; contentRating?: string; episode?: string | number | null;
    episodeNumber?: number | null; year?: number | string | null; poster?: string; backdrop?: string; views?: number | null;
    likes?: number | null; genres?: {name: string; slug: string}[]; studios?: {name: string; slug: string}[]};
  stream?: {default_variant?: string; variants?: AdultVariant[]} | null;
  series?: AdultCard[]; offline?: {served_from?: string; offline_reason?: string | null};
};

export function adaptAdult(row: AdultCard): Anime {
  const episodeNumber = Number(row.episodeNumber ?? row.episode) || 0;
  const groupCount = Math.max(1, Number(row.episodeCount) || 0);
  const label = row.episodeLabel || (row.episode !== undefined && row.episode !== null && String(row.episode) !== '' ? `Tập ${row.episode}` : '');
  return {
    id: ADULT_ID_PREFIX + row.slug, title: row.title || row.name || row.slug,
    originalTitle: row.altTitle || row.originTitle || '', description: (row.description || '').replace(/<[^>]+>/g, ''),
    genres: (row.genres || []).map(g => g.name), genreSlugs: (row.genres || []).map(g => g.slug),
    year: Number(row.year) || 0, episodes: Math.max(episodeNumber || 1, groupCount), status: 'Hoàn thành', color: 'from-rose-900 to-slate-950',
    poster: row.poster || row.thumb || row.backdrop || row.thumb_url, backdrop: row.backdrop || row.poster,
    rating: null, episodeLabel: label || 'Đang cập nhật', quality: row.quality, adult: true,
  };
}

function pickAdultVariant(variants: AdultVariant[], fallback?: string): AdultVariant | undefined {
  if (!variants.length) return undefined;
  const h264 = variants.filter(v => String(v.codec || '').toLowerCase() !== 'hevc');
  const pool = h264.length ? h264 : variants;
  const state = useAnimePreferences.getState();
  const connection = typeof navigator !== 'undefined' ? (navigator as Navigator & {connection?: {saveData?: boolean}}).connection : undefined;
  const small = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 720px)').matches;
  let target = 720;
  if (state.dataMode === 'quality') target = 1080;
  else if (state.dataMode === 'saver' || connection?.saveData || small) target = 480;
  const resolution = (variant: AdultVariant) => Number(variant.resolution || variant.height || 0);
  return pool.find(variant => resolution(variant) === target)
    || pool.slice().sort((a, b) => Math.abs(resolution(a) - target) - Math.abs(resolution(b) - target))[0]
    || pool.find(variant => variant.id === fallback) || pool[0];
}

export function adaptAdultDetail(data: AdultDetail): AnimeDetailData {
  const episode = (data.episode || {}) as AdultDetail['episode'] & AdultCard;
  const variants = (data.stream?.variants || []).filter(variant => variant && variant.id && !variant.premium_only);
  const sorted = variants.slice().sort((a, b) => (Number(b.resolution || 0) - Number(a.resolution || 0))
    || ((String(a.codec || '').toLowerCase() === 'hevc' ? 1 : 0) - (String(b.codec || '').toLowerCase() === 'hevc' ? 1 : 0)));
  const list: AdultVariant[] = sorted.length ? sorted : [{id: data.stream?.default_variant || 'avc', codec: 'h264', resolution: null}];
  const seriesRows = (data.series && data.series.length ? data.series : [episode]).slice();
  if (episode.slug && !seriesRows.some(row => row.slug === episode.slug)) seriesRows.push(episode);
  const series = seriesRows.slice().sort((a, b) => (Number(a.episodeNumber ?? a.episode ?? 0) - Number(b.episodeNumber ?? b.episode ?? 0))
    || String(a.slug).localeCompare(String(b.slug)));
  const anime = adaptAdult(episode);
  const servers: AnimeServer[] = list.map((variant, index) => ({
    index,
    name: `${String(variant.codec || '').toLowerCase() === 'hevc' ? 'HEVC' : 'H.264'}${variant.resolution ? ' ' + variant.resolution + 'p' : ''}`,
    episodes: series.map(row => ({name: String(row.episodeNumber ?? row.episode ?? 1), slug: row.slug, mode: 'hls' as const, canPlayInline: true, variant: variant.id})),
  }));
  const preferred = pickAdultVariant(list, data.stream?.default_variant);
  const defaultServer = Math.max(0, list.findIndex(variant => variant.id === preferred?.id));
  return {anime, servers, related: series.filter(row => row.slug !== episode.slug).map(adaptAdult), defaultServer};
}

export type AnimeStats = Record<string, {average: number; count: number; views?: number}>;
export function useAnimeStats(items: Anime[]) {
  const owner = useUserStore(s => s.user?.id || '');
  const ids = [...new Set(items.map(a=>a.id))].sort();
  return useQuery<AnimeStats>({queryKey:['anime',owner,'stats',ids.join(',')],enabled:!!owner && ids.length>0,staleTime:60_000,retry:false,
    queryFn:async()=>{
      const result=await ratingApi.getBatchRatings(ids.map(animeIdentity),undefined,true);
      return Object.fromEntries(ids.map(id=>[id,{...(result.ratings?.[animeIdentity(id)] || {average:0,count:0}),views:result.views?.[animeIdentity(id)]}]));
    }});
}
export const withAnimeStats = (items: Anime[], stats?: AnimeStats) => items.map(a=>({...a,
  localRating:stats?.[a.id]?.average ?? a.localRating,ratingCount:stats?.[a.id]?.count ?? a.ratingCount,views:stats?.[a.id]?.views ?? a.views}));
export const animeStars = (a: Anime) => a.ratingCount ? (a.localRating || 0) : 0;

export function useAnimeHome(enabled = true) {
  const owner = useUserStore(s => s.user?.id || '');
  return useQuery({queryKey: ['anime', owner, 'home'], enabled: !!owner && enabled, staleTime: 60_000, retry: 1,
    queryFn: async ({signal}) => {
      const data = await animeRequest<SourceHome>('/home', {signal});
      return {hero: data.hero.map(adaptAnime), sections: data.sections.map(s => ({title: s.title, items: s.cards.map(adaptAnime)})), offline: data.offline};
    }});
}
export function useAnimeGenres(enabled = true) {
  const owner = useUserStore(s => s.user?.id || '');
  return useQuery({queryKey: ['anime', owner, 'genres'], enabled: !!owner && enabled, staleTime: 30 * 60_000, retry: 1,
    queryFn: ({signal}) => animeRequest<{genres: {slug: string; name: string}[]}>('/genres', {signal})});
}
export function useAnimeBrowse(params: string, enabled = true) {
  const owner = useUserStore(s => s.user?.id || '');
  return useQuery({queryKey: ['anime', owner, 'browse', params], enabled: !!owner && enabled, staleTime: 60_000, retry: 1,
    queryFn: async ({signal}) => {
      const data = await animeRequest<SourceBrowse>('/browse?' + params, {signal});
      return {items: data.items.map(adaptAnime), page: data.page, totalPages: data.totalPages, offline: data.offline};
    }});
}
export function useAdultHome(enabled = true) {
  const owner = useUserStore(s => s.user?.id || '');
  const allowed = useAdultEnabled();
  return useQuery({queryKey: ['anime', owner, 'adult', 'home'], enabled: !!owner && enabled && allowed, staleTime: 60_000, retry: 1,
    queryFn: async ({signal}) => {
      const data = await animeRequest<AdultHome>('/adult/home', {signal});
      return {hero: groupAdultCards(data.hero || []).map(adaptAdult),
        sections: (data.sections || []).map(s => ({title: s.title || 'Mới cập nhật', items: groupAdultCards(s.episodes || []).map(adaptAdult)}))};
    }});
}
export function useAdultBrowse(params: string, enabled = true) {
  const owner = useUserStore(s => s.user?.id || '');
  const allowed = useAdultEnabled();
  return useQuery({queryKey: ['anime', owner, 'adult', 'browse', params], enabled: !!owner && enabled && allowed, staleTime: 60_000, retry: 1,
    queryFn: async ({signal}) => {
      const data = await animeRequest<AdultBrowse>('/adult/browse?' + params, {signal});
      return {items: groupAdultCards(data.items || []).map(adaptAdult), page: data.page || 1, totalPages: data.totalPages || 1, offline: false};
    }});
}
export function useAdultGenres(enabled = true) {
  const owner = useUserStore(s => s.user?.id || '');
  const allowed = useAdultEnabled();
  return useQuery({queryKey: ['anime', owner, 'adult', 'genres'], enabled: !!owner && enabled && allowed, staleTime: 30 * 60_000, retry: 1,
    queryFn: ({signal}) => animeRequest<{genres: {slug: string; name: string}[]}>('/adult/genres', {signal})});
}
type FilmListing = {items?: Anime[]; hero?: Anime[]; sections?: {items: Anime[]}[]};

export function useAnimeDetail(slug: string, preview = false) {
  const client = useQueryClient();
  const owner = useUserStore(s => s.user?.id || '');
  const adult = isAdultAnimeId(slug);
  const allowed = useAdultEnabled();
  const enabled = !!owner && !!slug && (!adult || allowed);
  return useQuery<AnimeDetailData>({queryKey: ['anime', owner, adult ? 'adult-detail' : 'detail', slug], enabled, staleTime: 120_000,
    // Observer-only placeholder. Never put incomplete episode data in the player cache.
    placeholderData: () => {
      if (!preview || !enabled) return;
      const listings = client.getQueriesData<FilmListing>({queryKey: ['anime', owner], predicate: ({queryKey: key}) =>
        key[2] === 'catalog' || key[2] === 'home' || (adult && key[2] === 'adult' && key[3] === 'home')});
      const matches = (item: Anime) => item.id === slug && !!item.adult === adult;
      for (const [, list] of listings.reverse()) {
        const anime = list?.items?.find(matches) || list?.hero?.find(matches)
          || list?.sections?.flatMap(section => section.items).find(matches);
        if (anime) return {anime, servers: [], related: [], defaultServer: 0};
      }
      const prefs = useAnimePreferences.getState();
      const anime = prefs.records[owner]?.[slug] || prefs.history[owner]?.[slug]?.anime;
      if (anime && matches(anime)) return {anime, servers: [], related: [], defaultServer: 0};
    },
    retry: (count, error) => {
      const status = (error as {status?: number}).status;
      return count < 1 && (!status || status === 408 || status >= 500);
    },
    retryDelay: 450,
    queryFn: async ({signal}) => {
      if (adult) {
        const data = await animeRequest<AdultDetail>('/adult/detail/' + encodeURIComponent(adultSlugFromId(slug)), {signal, priority:'high', timeoutMs:16_000});
        return adaptAdultDetail(data);
      }
      const data = await animeRequest<SourceDetail>('/detail/' + encodeURIComponent(slug), {signal, priority:'high', timeoutMs:16_000});
      return {anime: adaptAnime(data), servers: data.servers || [], related: (data.related || []).map(adaptAnime), defaultServer: data.defaultServerIndex || 0};
    }});
}
export interface Playback {mode: 'hls' | 'embed'; url: string; playlist?: string; audioPlaylist?: string | null; host?: string; episode: string; server: number; variant?: string; externalOnly: boolean;}
export const resolveAnimePlayback = (slug: string, server: number, episode: string, signal: AbortSignal, variant?: string) =>
  isAdultAnimeId(slug)
    ? animeRequest<Playback>('/adult/play/' + encodeURIComponent(episode), {method: 'POST', body: JSON.stringify({variant: variant || ''}), signal, cache: 'no-store'})
    : animeRequest<Playback>('/play/' + encodeURIComponent(slug), {method: 'POST', body: JSON.stringify({server, episode}), signal, cache: 'no-store'});
