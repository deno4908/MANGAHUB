import { siteHosts } from '@/lib/siteHosts';
import { repairMojibakeText, thumbUrl } from './adapters';
import type { Manga } from '@/types/manga';
import { getMangaDetailPath, normalizeMangaDexId, normalizeOTruyenObjectId } from './mangaLinks';

const API_BASE = siteHosts.apiBase;
const PLACEHOLDER = '/no-cover.svg';
type SavedRecord = Record<string, any>;

/** Old saves may concatenate several titles. Only send the alias matching the stored slug. */
export function savedMangaTitleHint(record: SavedRecord): string | undefined {
  const title = repairMojibakeText(record.manga_title || record.title || record.name).trim();
  const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const lookup = savedMangaLookupId(record);
  return [title, ...title.split(/\s+[–—-]\s+|\s*;\s*/)].find(alias =>
    alias.length > 0 && alias.length <= 200 && normalize(alias) === lookup);
}

export function savedMangaId(record: SavedRecord): string {
  const raw = String(record.manga_slug || record.slug || record.manga_id || record.id || '').trim().toLowerCase();
  return normalizeMangaDexId(raw) || raw;
}

/** A Mongo ID has no meaning on QQ; resolve its saved title through exact source matching. */
export function savedMangaLookupId(record: SavedRecord): string {
  const id = savedMangaId(record);
  if (!normalizeOTruyenObjectId(id) || record.source === 'uploaded' || record.is_user_upload) return id;
  const title = repairMojibakeText(record.manga_title || record.title || record.name).trim();
  if (!title || normalizeOTruyenObjectId(title) || normalizeMangaDexId(title)
      || /^(?:unknown|untitled|mangadex|chưa có tiêu đề|đang cập nhật)$/i.test(title)) return '';
  const primaryTitle = title.split(/\s+[–—-]\s+|\s*;\s*/)[0];
  const slug = primaryTitle.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug.length <= 200 ? slug : '';
}

function usable(value: string): boolean {
  return Boolean(value) && !/(?:^|\/)(?:no-cover(?:-dark)?\.svg)(?:[?#]|$)/i.test(value);
}

function legacyCover(value: string, depth = 0): boolean {
  if (depth > 4) return true;
  if (/^(?:\/?uploads\/|\/?comics\/|[^/?]+\.(?:jpe?g|png|webp|avif)(?:[?#]|$))/i.test(value)) return true;
  try {
    const url = new URL(value, API_BASE);
    if (url.pathname === '/api/images/img') return legacyCover(url.searchParams.get('url') || '', depth + 1);
    return /(?:^|\.)(?:otruyenapi\.com|otruyencdn\.com)$/i.test(url.hostname);
  } catch { return false; }
}

export function needsSavedCover(value: unknown): boolean {
  const raw = String(value || '').trim();
  return !usable(raw) || legacyCover(raw);
}

/** A migrated OTruyen save needs an exact QQ match before its old card is usable. */
export function isLegacySavedManga(record: SavedRecord): boolean {
  const id = savedMangaId(record);
  if (normalizeMangaDexId(id) || record.source === 'uploaded' || record.is_user_upload) return false;
  return record.legacy_source_record === true || record.source === 'otruyen' || Boolean(normalizeOTruyenObjectId(id))
    || !/-\d+$/.test(id)
    || legacyCover(String(record.manga_thumb || record.cover || record.cover_url || record.thumb || '').trim());
}

/** Prefetch and display must use the same URL, including migrated QQ records. */
export function resolveCardCover(item: Pick<Manga, 'id' | 'slug' | 'source' | 'cover' | 'coverProxy'>) {
  const id = item.source === 'truyenqq' && item.slug && /^[a-z0-9-]+-\d+$/i.test(item.slug)
    ? item.slug : item.id;
  return resolveSavedMangaCover(id, item.cover, item.coverProxy, 256);
}

/** Use sized card covers; recover stale MangaDex filenames by ID. */
export function resolveSavedMangaCover(identifier: string, cover?: string, storedFallback?: string, coverSize?: 256 | 512): { primary: string; fallback: string } {
  const mangaDexId = normalizeMangaDexId(identifier);
  const id = mangaDexId || String(identifier || '').trim();
  const sized = coverSize === 256 || !mangaDexId && coverSize === 512;
  const current = id ? thumbUrl('', id) + (sized ? `?size=${coverSize}` : '') : PLACEHOLDER;
  const raw = String(cover || '').trim();
  let primary = usable(raw) && !legacyCover(raw) ? raw : current;
  if (!usable(primary)) return { primary: PLACEHOLDER, fallback: PLACEHOLDER };
  if (primary.startsWith('//')) primary = `https:${primary}`;
  try {
    const url = new URL(primary, API_BASE);
    // Rebase stored backend URLs and let an outdated MDX filename recover by manga ID.
    if (/^\/api\/manga\/(?:mangadex-cover|truyenqq\/cover)\//.test(url.pathname)) primary = current;
    else if (url.pathname === '/api/images/img') {
      const target = url.searchParams.get('url') || '';
      primary = /^https?:\/\//i.test(target) && /^(?:uploads\.mangadex\.org|.+\.mangadex\.network)$/i.test(new URL(target).hostname)
        ? target : `${API_BASE}${url.pathname}${url.search}`;
    } else if (/^\/[^/]/.test(primary) && /\.(?:avif|webp|png|jpe?g)$/i.test(url.pathname)) {
      // An API-root image is already a path, not a filename on the old CDN.
      primary = url.href;
    } else if (!/^https?:\/\//i.test(primary)) primary = thumbUrl(primary, id);
    const source = new URL(primary, API_BASE);
    if (/^https?:$/.test(source.protocol) && /^(?:uploads\.mangadex\.org|.+\.mangadex\.network)$/i.test(source.hostname)) {
      if (coverSize && source.hostname === 'uploads.mangadex.org' && source.pathname.startsWith('/covers/')) {
        // Older saved records can contain the original multi-megabyte PNG/JPG,
        // rather than an already sized thumbnail. Request the display size
        // consistently for both prefetching and rendering.
        source.pathname = source.pathname.replace(/\.(?:256|512)\.jpg$/i, '') + `.${coverSize}.jpg`;
      }
      // A browser can be redirected to an interactive challenge by the CDN.
      // Use the authenticated proxy immediately, sharing coverCache downloads.
      primary = `${API_BASE}/api/images/img?url=${encodeURIComponent(source.href)}`;
    }
  } catch { primary = current; }
  const previous = String(storedFallback || '').trim();
  return { primary, fallback: current !== primary ? current : (usable(previous) && !legacyCover(previous) && previous !== primary ? previous : PLACEHOLDER) };
}

/** Metadata must not replace a by-ID download already resolving the current cover. */
export function refreshSavedMangaCover(identifier: string, cover: string | undefined,
  previousCover: string | undefined, previousFallback?: string, coverSize?: 256 | 512): { primary: string; fallback: string } {
  const next = resolveSavedMangaCover(identifier, cover, previousFallback, coverSize);
  const mdx = normalizeMangaDexId(identifier);
  if (mdx && previousCover) {
    const previous = resolveSavedMangaCover(identifier, previousCover, previousFallback, coverSize);
    if (new URL(previous.primary, API_BASE).pathname === `/api/manga/mangadex-cover/${mdx}`) {
      return { primary: previous.primary, fallback: next.primary !== previous.primary ? next.primary : previous.fallback };
    }
  }
  return next;
}

export function getSavedMangaDetailPath(record: SavedRecord): string {
  const original = savedMangaId(record);
  const matched = String(record.manga_source_slug || '').trim().toLowerCase();
  // Keep the database key for follow/bookmark/history mutations, but open the
  // exact source identity already verified by metadata (including old slugs).
  return getMangaDetailPath(!normalizeMangaDexId(original) && record.source !== 'uploaded' && !record.is_user_upload &&
    /^[a-z0-9]+(?:-+[a-z0-9]+)*-\d+$/.test(matched) ? matched : original);
}
