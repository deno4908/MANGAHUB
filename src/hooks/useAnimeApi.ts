import { useQuery } from '@tanstack/react-query';
import { animeRequest, ratingApi } from '@/lib/api';
import { animeIdentity } from '@/lib/animeIdentity';
import { useUserStore } from '@/store/userStore';
import type { Anime, AnimeDetailData, AnimeServer } from '@/lib/anime';

export type SourceCard = {slug: string; title?: string; altTitle?: string; originTitle?: string; name?: string;
  poster?: string; backdrop?: string; thumb?: string; thumb_url?: string; year?: string | number; description?: string;
  genres?: {name: string; slug: string}[]; episodeLabel?: string; episodeCount?: number; status?: string;
  rating?: number | string; imdb?: number | string; quality?: string; lang?: string; directors?: string[]; authors?: string[]};
export type SourceHome = {hero: SourceCard[]; sections: {title: string; cards: SourceCard[]}[]; source?: string; offline?: boolean};
export type SourceBrowse = {items: SourceCard[]; page: number; totalPages: number; itemCount: number; source?: string; offline?: boolean};
export type SourceDetail = SourceCard & {servers: AnimeServer[]; related: SourceCard[]; defaultServerIndex: number};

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
  localRating:stats?.[a.id]?.average,ratingCount:stats?.[a.id]?.count,views:stats?.[a.id]?.views}));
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
export function useAnimeDetail(slug: string) {
  const owner = useUserStore(s => s.user?.id || '');
  return useQuery<AnimeDetailData>({queryKey: ['anime', owner, 'detail', slug], enabled: !!owner && !!slug, staleTime: 120_000, retry: 1,
    queryFn: async ({signal}) => {
      const data = await animeRequest<SourceDetail>('/detail/' + encodeURIComponent(slug), {signal});
      return {anime: adaptAnime(data), servers: data.servers || [], related: (data.related || []).map(adaptAnime), defaultServer: data.defaultServerIndex || 0};
    }});
}
export interface Playback {mode: 'hls' | 'embed'; url: string; episode: string; server: number; externalOnly: boolean;}
export const resolveAnimePlayback = (slug: string, server: number, episode: string, signal: AbortSignal) =>
  animeRequest<Playback>('/play/' + encodeURIComponent(slug), {method: 'POST', body: JSON.stringify({server, episode}), signal, cache: 'no-store'});
