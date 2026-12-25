import { describe, expect, it } from 'vitest';
import type { Anime } from './anime';
import { interleaveItems, sortAnimeItems } from './animeSort';
import { groupAdultCards } from '@/hooks/useAnimeApi';

const item = (id: string, title: string, extra: Partial<Anime> = {}): Anime => ({
  id, title, originalTitle: '', description: '', genres: [], year: 2026, episodes: 1,
  status: 'Hoàn thành', color: '', ...extra,
});

describe('adult browse ordering', () => {
  it('interleaves the newest coianime and 18+ lists alternately', () => {
    expect(interleaveItems(['c1', 'c2', 'c3'], ['a1', 'a2'])).toEqual(['c1', 'a1', 'c2', 'a2', 'c3']);
  });

  it('sorts latest by keeping the newest-ranked input order', () => {
    const rows = [item('b', 'B'), item('a', 'A')];
    expect(sortAnimeItems(rows, 'latest').map(r => r.id)).toEqual(['b', 'a']);
  });

  it('sorts A-Z using Vietnamese collation as the primary key only', () => {
    const rows = [item('z', 'Zeta'), item('d', 'Đại'), item('a', 'Anime'), item('b', 'Bí Ẩn')];
    expect(sortAnimeItems(rows, 'alphabetical').map(r => r.id)).toEqual(['a', 'b', 'd', 'z']);
  });

  it('sorts popular by highest views first and keeps input order for ties', () => {
    const rows = [item('a', 'A', { views: 10 }), item('b', 'B', { views: 500 }), item('c', 'C', { views: 10 })];
    expect(sortAnimeItems(rows, 'popular').map(r => r.id)).toEqual(['b', 'a', 'c']);
  });

  it('sorts rating by highest average then most votes, then views', () => {
    const rows = [
      item('a', 'A', { localRating: 4.5, ratingCount: 2, views: 100 }),
      item('b', 'B', { localRating: 4.8, ratingCount: 1, views: 10 }),
      item('c', 'C', { localRating: 4.5, ratingCount: 9, views: 5 }),
      item('d', 'D', { rating: 7.1, views: 900 }),
    ];
    expect(sortAnimeItems(rows, 'rating').map(r => r.id)).toEqual(['b', 'c', 'a', 'd']);
  });

  it('groups episodes that share the same title into one series card', () => {
    const groups = groupAdultCards([
      { slug: 'series-2', title: 'Otonari no Nie', episodeNumber: 2 },
      { slug: 'series-1', title: 'Otonari no Nie', episodeNumber: 1 },
      { slug: 'other-1', title: 'Other', episodeNumber: 1 },
    ]);
    expect(groups.map(g => [g.slug, g.episodeCount])).toEqual([['series-2', 2], ['other-1', 1]]);
  });

  it('retains genres supplied by older episodes when the newest card omits them', () => {
    const groups = groupAdultCards([
      {slug:'series-1', title:'Sample series', episodeNumber:1, genres:[{name:'Action',slug:'action'}]},
      {slug:'series-2', title:'Sample series', episodeNumber:2, genres:[]},
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].slug).toBe('series-2');
    expect(groups[0].genres).toEqual([{name:'Action',slug:'action'}]);
  });
});
