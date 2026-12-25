import type { Anime } from './anime';

const ALPHABETICAL_COLLATOR = new Intl.Collator('vi', {
  sensitivity: 'base',
  numeric: true,
  ignorePunctuation: true,
});

export function interleaveItems<T>(first: T[], second: T[]): T[] {
  const out: T[] = [];
  const max = Math.max(first.length, second.length);
  for (let i = 0; i < max; i++) {
    if (i < first.length) out.push(first[i]);
    if (i < second.length) out.push(second[i]);
  }
  return out;
}

const hasLocalVotes = (item: Anime) => (Number(item.ratingCount) || 0) > 0;

export function uniqueAnime(items: Anime[], limit = Infinity): Anime[] {
  const seen = new Set<string>();
  const result: Anime[] = [];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

export function animeHomeSectionLimit(title: string): number {
  const label = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /phim\s+le/.test(label) ? 10 : 12;
}

// Standard browse order: incoming order is the latest/relevance baseline used for ties.
export function sortAnimeItems(items: Anime[], sort: string): Anime[] {
  if (items.length <= 1 || sort === 'latest' || !['popular', 'rating', 'alphabetical'].includes(sort)) {
    return items.slice();
  }
  const ranked = items.map((item, index) => ({ item, index }));
  if (sort === 'alphabetical') {
    ranked.sort((a, b) => ALPHABETICAL_COLLATOR.compare(a.item.title || '', b.item.title || '') || a.index - b.index);
  } else if (sort === 'popular') {
    ranked.sort((a, b) => (Number(b.item.views) || 0) - (Number(a.item.views) || 0) || a.index - b.index);
  } else {
    ranked.sort((a, b) => {
      const aVoted = hasLocalVotes(a.item);
      const bVoted = hasLocalVotes(b.item);
      if (aVoted !== bVoted) return bVoted ? 1 : -1;
      if (aVoted) {
        const ratingDiff = (Number(b.item.localRating) || 0) - (Number(a.item.localRating) || 0);
        if (ratingDiff !== 0) return ratingDiff;
        const countDiff = (Number(b.item.ratingCount) || 0) - (Number(a.item.ratingCount) || 0);
        if (countDiff !== 0) return countDiff;
      } else {
        const sourceDiff = (Number(b.item.rating) || 0) - (Number(a.item.rating) || 0);
        if (sourceDiff !== 0) return sourceDiff;
      }
      return a.index - b.index;
    });
  }
  return ranked.map(entry => entry.item);
}
