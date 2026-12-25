import type { Manga, Chapter } from '@/types/manga';
import type { Anime } from './anime';

export function animeCover(anime: Anime) {
  const escape = (s: string) => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]!));
  const palettes = ['#164e63', '#881337', '#4c1d95', '#78350f', '#134e4a', '#701a75'];
  const color = palettes[[...anime.id].reduce((n, c) => n + c.charCodeAt(0), 0) % palettes.length];
  const words = anime.originalTitle.split(' ');
  const lines: string[] = [];
  for (const word of words) {
    if (lines.length && lines[lines.length - 1].length + word.length < 23) lines[lines.length - 1] += ' ' + word;
    else lines.push(word);
  }
  const text = lines.map((line, i) => `<text x="44" y="${620 + i * 44}" font-family="Georgia,serif" font-size="35" fill="#f8fafc">${escape(line)}</text>`).join('');
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="850" viewBox="0 0 600 850"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="${color}"/><stop offset="1" stop-color="#0f172a"/></linearGradient></defs><rect width="600" height="850" fill="url(#g)"/><circle cx="450" cy="200" r="260" fill="none" stroke="#ffffff" stroke-opacity=".09"/><circle cx="470" cy="170" r="190" fill="none" stroke="#ffffff" stroke-opacity=".1"/><path d="M220 280l140 80-140 80z" fill="#fff" opacity=".15"/><text x="44" y="570" font-family="sans-serif" font-size="14" letter-spacing="5" fill="#94a3b8">MANGAHUB ANIME · UI PREVIEW</text>${text}</svg>`);
}

export function animeChapters(anime: Anime): Chapter[] {
  return Array.from({length: anime.episodes}, (_, i) => ({
    id: `${anime.id}:${i + 1}`, mangaId: anime.id, number: i + 1,
    title: `Tập ${i + 1}`, pages: [], uploadDate: '', scanlationGroup: 'Dữ liệu mẫu',
  }));
}

export function animePresentation(anime: Anime): Manga {
  return {
    id: anime.id, title: anime.title, altTitle: anime.originalTitle,
    author: 'Chưa kết nối API', artist: '', description: anime.description,
    cover: animeCover(anime), status: anime.status === 'Hoàn thành' ? 'completed' : 'ongoing',
    type: 'manga', genres: anime.genres, tags: anime.genres, year: anime.year,
    rating: 0, ratingCount: 0, views: 0, follows: 0, chapters: animeChapters(anime), lastUpdated: '',
  };
}
