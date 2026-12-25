import type { AnimeEpisode, AnimeServer } from './anime';
import { animeEpisodeIdentity } from './animeIdentity';

export const inlineEpisode = (episode: AnimeEpisode) => episode.canPlayInline !== false;

export function matchingEpisode(server: AnimeServer, episode: AnimeEpisode) {
  return server.episodes.find(candidate => inlineEpisode(candidate)
    && animeEpisodeIdentity(candidate.name) === animeEpisodeIdentity(episode.name));
}

export function alternativeEpisode(servers: AnimeServer[], current: AnimeServer, episode: AnimeEpisode) {
  const candidates = servers.filter(server => server.index !== current.index)
    .flatMap(server => {
      const match = matchingEpisode(server, episode);
      return match ? [{server, episode: match}] : [];
    });
  return candidates.find(candidate => candidate.episode.mode === 'hls') || candidates[0];
}

export function animeCredits(anime: {authors?: string[]; directors?: string[]}) {
  return [anime.authors?.length ? 'Tác giả: ' + anime.authors.join(', ') : '',
    anime.directors?.length ? 'Đạo diễn: ' + anime.directors.join(', ') : '']
    .filter(Boolean).join(' · ') || 'Tác giả / Đạo diễn: Chưa có thông tin từ nguồn';
}
