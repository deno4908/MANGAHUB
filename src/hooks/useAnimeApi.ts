import { useQuery } from '@tanstack/react-query';
import { animeRequest } from '@/lib/api';
import { useUserStore } from '@/store/userStore';
import type { Anime, AnimeDetailData, AnimeServer } from '@/lib/anime';

export type SourceCard = {slug: string; title?: string; altTitle?: string; originTitle?: string; name?: string;
  poster?: string; backdrop?: string; thumb?: string; thumb_url?: string; year?: string | number; description?: string;
  genres?: {name: string; slug: string}[]; episodeLabel?: string; episodeCount?: number; status?: string;
  rating?: number | string; imdb?: number | string; quality?: string; lang?: string; directors?: string[]};
export type SourceHome = {hero: SourceCard[]; sections: {title: string; cards: SourceCard[]}[]; source?: string; offline?: boolean};
export type SourceBrowse = {items: SourceCard[]; page: number; totalPages: number; itemCount: number; source?: string; offline?: boolean};
export type SourceDetail = SourceCard & {servers: AnimeServer[]; related: SourceCard[]; defaultServerIndex: number};

export function adaptAnime(row: SourceCard): Anime {
  const label = row.episodeLabel || row.status || '';
  const count = row.episodeCount || Number(label.match(/\((\d+)\//)?.[1] || label.match(/\d+/)?.[0]) || 0;
  const rating = Number(row.rating ?? row.imdb);
  return {id: row.slug, title: row.title || row.name || row.slug, originalTitle: row.altTitle || row.originTitle || '',
    description: (row.description || '').replace(/<[^>]+>/g, ''), genres: (row.genres || []).map(g => g.name),
    genreSlugs: (row.genres || []).map(g => g.slug), year: Number(row.year) || 0, episodes: count,
    status: /hoàn\s*tất|hoàn\s*thành|full/i.test(label) ? 'Hoàn thành' : 'Đang phát sóng', color: 'from-slate-800 to-slate-950',
    poster: row.poster || row.thumb || row.thumb_url, backdrop: row.backdrop, rating: rating > 0 && rating <= 10 ? rating : null,
    episodeLabel: label || 'Đang cập nhật', language: row.lang, quality: row.quality, directors: row.directors};
}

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
