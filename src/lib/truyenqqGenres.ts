// Names and slugs in the 19 Dec 2026 QQ catalog. Keep the filter usable on
// the first render, including after the server's category cache is evicted.
export const QQ_GENRES = [
  'Action', 'Adult', 'Adventure', 'Anime', 'Chuyển Sinh', 'Cổ Đại', 'Comedy', 'Comic',
  'Đam Mỹ', 'Demons', 'Detective', 'Doujinshi', 'Drama', 'Ecchi', 'Fantasy', 'Gender Bender',
  'Harem', 'Historical', 'Horror', 'Huyền Huyễn', 'Isekai', 'Josei', 'Mafia', 'Magic',
  'Manga', 'Manhua', 'Manhwa', 'Martial Arts', 'Mature', 'Military', 'Mystery', 'Ngôn Tình',
  'One Shot', 'Psychological', 'Romance', 'School Life', 'Sci-Fi', 'Seinen', 'Shoujo',
  'Shoujo Ai', 'Shounen', 'Shounen Ai', 'Slice Of Life', 'Sports', 'Supernatural',
  'Tragedy', 'Trọng Sinh', 'Truyện Màu', 'Webtoon', 'Xuyên Không', 'Yaoi', 'Yuri',
].map(name => ({
  name,
  slug: name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/ +/g, '-'),
  source: 'truyenqq' as const,
}));

type Category = { name: string; slug: string; source?: string };

export function mergeQQGenres(live: Category[]) {
  const bySlug = new Map<string, Category>(QQ_GENRES.map(tag => [tag.slug, tag]));
  for (const tag of live) {
    if (typeof tag.slug !== 'string' || typeof tag.name !== 'string') continue;
    const slug = tag.slug.trim().toLowerCase();
    if (slug && slug !== 'di-gioi' && tag.name.trim()) bySlug.set(slug, { ...tag, slug });
  }
  // Retain the existing alias path for source menus that only expose Xuyên Không.
  if (live.some(tag => tag.slug === 'xuyen-khong') && !live.some(tag => tag.slug === 'isekai')) {
    bySlug.delete('isekai');
  }
  return [...bySlug.values()];
}
