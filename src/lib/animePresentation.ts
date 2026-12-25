import type { Manga, Chapter } from '@/types/manga';
import type { Anime } from './anime';

export function animeCover(anime: Anime) {
  return anime.poster || '/no-cover.svg';
}

export function animeChapters(anime: Anime): Chapter[] {
  return Array.from({length: anime.episodes}, (_, i) => ({
    id: `${anime.id}:${i + 1}`, mangaId: anime.id, number: i + 1,
    title: `Tập ${i + 1}`, pages: [], uploadDate: '', scanlationGroup: 'CoiAnime',
  }));
}

export function animePresentation(anime: Anime): Manga {
  return {
    id: anime.id, title: anime.title, altTitle: anime.originalTitle,
    author: anime.directors?.join(', ') || 'Đang cập nhật', artist: '', description: anime.description,
    cover: animeCover(anime), status: anime.status === 'Hoàn thành' ? 'completed' : 'ongoing',
    type: 'manga', genres: anime.genres, tags: anime.genreSlugs || anime.genres, year: anime.year,
    rating: anime.ratingCount ? (anime.localRating || 0) : (anime.rating || 0)/2, ratingCount: anime.ratingCount || 0, views: anime.views || 0, follows: 0, chapters: animeChapters(anime), lastUpdated: '',
  };
}
