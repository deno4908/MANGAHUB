import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface Anime {
  id: string; title: string; originalTitle: string; description: string;
  genres: string[]; year: number; episodes: number; status: string; color: string;
  poster?: string; backdrop?: string; genreSlugs?: string[]; rating?: number | null;
  episodeLabel?: string; language?: string; quality?: string; directors?: string[]; authors?: string[];
  localRating?: number; ratingCount?: number; views?: number; adult?: boolean;
}

export interface AnimeEpisode { name: string; slug: string; mode: 'hls' | 'embed'; canPlayInline?: boolean; variant?: string; }
export interface AnimeServer { index: number; name: string; episodes: AnimeEpisode[]; }
export interface AnimeDetailData { anime: Anime; servers: AnimeServer[]; related: Anime[]; defaultServer: number; }
export interface AnimeProgress { anime: Anime; episode: string; episodeName: string; server: number; seconds: number; duration: number; updated: number; }

interface AnimePreferences {
  autoNext: boolean; rememberPosition: boolean; defaultMuted: boolean; speed: string;
  dataMode: 'balanced' | 'quality' | 'saver'; showAdult: boolean;
  bookmarks: Record<string, string[]>; follows: Record<string, string[]>;
  records: Record<string, Record<string, Anime>>; history: Record<string, Record<string, AnimeProgress>>;
  remember: (owner: string, anime: Anime) => void;
  progress: (owner: string, row: AnimeProgress) => void;
  removeProgress: (owner: string, id?: string) => void;
  configure: (values: Partial<Pick<AnimePreferences, 'autoNext' | 'rememberPosition' | 'defaultMuted' | 'speed' | 'dataMode' | 'showAdult'>>) => void;
  toggle: (owner: string, kind: 'bookmarks' | 'follows', id: string) => void;
}
export const useAnimePreferences = create<AnimePreferences>()(persist((set) => ({
  autoNext: true, rememberPosition: true, defaultMuted: false, speed: '1', dataMode: 'balanced', showAdult: false, bookmarks: {}, follows: {}, records: {}, history: {},
  remember: (owner, anime) => set(state => ({records: {...state.records, [owner]: {...state.records[owner], [anime.id]: anime}}})),
  progress: (owner, row) => set(state => {
    if (!owner || row.seconds < 0 || !Number.isFinite(row.seconds)) return {};
    const rows = Object.values({...state.history[owner], [row.anime.id]: row}).sort((a,b) => b.updated - a.updated).slice(0, 200);
    return {history: {...state.history, [owner]: Object.fromEntries(rows.map(r => [r.anime.id, r]))}};
  }),
  removeProgress: (owner, id) => set(state => ({history: {...state.history, [owner]: Object.fromEntries(Object.entries(state.history[owner] || {}).filter(([key]) => id !== undefined && key !== id))}})),
  configure: values => set(values),
  toggle: (owner, kind, id) => set(state => {
    if (!owner) return {};
    const current = state[kind][owner] || [];
    return { [kind]: { ...state[kind], [owner]: current.includes(id) ? current.filter(x => x !== id) : [...current, id] } };
  }),
}), { name: 'mh-anime-interface-v1' }));
