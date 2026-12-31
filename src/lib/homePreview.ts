import type { Manga } from '@/types/manga';
import { isMatureManga } from './contentFilter';

// One tab, one viewer and one content filter. This is a rendering hint only:
// never seed query freshness, private feeds, or personal ratings from it.
const key = 'mh:home-preview:v1';
const lifetime = 90_000;

export function clearHomePreview() {
  try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
}

function eligible(item: Manga, mature: boolean) {
  return (item?.source === 'mangadex' || item?.source === 'truyenqq')
    && !!item.id && !!item.title && Array.isArray(item.chapters) && Array.isArray(item.genres)
    && Array.isArray(item.tags) && (mature || !isMatureManga(item));
}

export function saveHomePreview(viewer: string, mature: boolean, items: Manga[], updatedAt: number) {
  if (!viewer || !updatedAt) return;
  try {
    const cards = items.filter(item => eligible(item, mature)).slice(0, 10)
      .map(item => ({ ...item, myRating: undefined }));
    if (!cards.length) return clearHomePreview();
    const json = JSON.stringify({ viewer, mature, updatedAt, cards });
    if (json.length < 100_000) sessionStorage.setItem(key, json);
    else clearHomePreview();
  } catch { /* A full cache must not block rendering. */ }
}

export function readHomePreview(viewer: string, mature: boolean): Manga[] {
  if (!viewer) return [];
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (saved?.viewer !== viewer || saved.mature !== mature) return [];
    const age = Date.now() - saved.updatedAt;
    if (age >= 0 && age < lifetime && Array.isArray(saved.cards) && saved.cards.length <= 10
      && saved.cards.every((item: Manga) => eligible(item, mature))) return saved.cards;
  } catch { /* Ignore malformed and inaccessible entries. */ }
  return [];
}
