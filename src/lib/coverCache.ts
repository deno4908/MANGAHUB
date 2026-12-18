// Private, bounded, in-memory cover bytes. Never persist account assets or use a
// shared CDN cache; SiteAccessGate and logout discard this cache on access loss.
import { fetchImageResponse, isProtectedImage } from './imageTransport';
import { clearQQRecovery } from './truyenqqRelay';
import { normalizeMangaDexId } from './mangaLinks';
import { retryAfterMs } from './retryAfter';
const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000';
const TTL = 2 * 60_000;
const MAX_BYTES = 24 * 1024 * 1024;
const MAX_ENTRIES = 80;
const MAX_ACTIVE = 10;
// Give visible grids more capacity without starting more speculative work.
const MAX_PREFETCH_ACTIVE = 4;

type CoverPriority = 'visible' | 'normal' | 'near' | 'prefetch';
const priorityOrder: Record<CoverPriority, number> = { visible: 0, normal: 1, near: 2, prefetch: 3 };
// A pending hero or next page can get an early browser priority hint,
// but still has to fit inside the same four background slots.
const background = (priority: CoverPriority) => priority === 'near' || priority === 'prefetch';
type Entry = {
  key: string; users: number; controller: AbortController; started: boolean;
  promise: Promise<string>; resolve: (value: string) => void; reject: (reason: unknown) => void;
  objectUrl?: string; bytes: number; expires: number;
  priority: CoverPriority;
  timeout: number;
  thumbnailId?: string;
};
const entries = new Map<string, Entry>();
const waiting: Entry[] = [];
const active = new Set<Entry>();
let bytes = 0;

function mangaDexThumbnail(value: string, byId: boolean): string | undefined {
  try {
    const url = new URL(value);
    if (url.origin !== new URL(API_BASE).origin) return;
    if (byId) {
      const match = url.pathname.match(/^\/api\/manga\/mangadex-cover\/([^/]+)$/);
      const id = match && normalizeMangaDexId(match[1]);
      const size = url.searchParams.get('size') || '512';
      return id && ['256', '512'].includes(size) ? `${id}:${size}` : undefined;
    }
    if (url.pathname !== '/api/images/img') return;
    const source = new URL(url.searchParams.get('url') || '');
    if (source.origin !== 'https://uploads.mangadex.org') return;
    const match = source.pathname.match(/^\/covers\/([^/]+)\/[^/]+\.(256|512)\.jpg$/i);
    const id = match && normalizeMangaDexId(match[1]);
    return id && match ? `${id}:${match[2]}` : undefined;
  } catch { return; }
}

function sharedEntry(key: string): Entry | undefined {
  const exact = entries.get(key);
  if (exact) return exact;
  const identity = mangaDexThumbnail(key, true);
  if (!identity) return;
  // A saved record may have only the manga ID. Prefer a ready thumbnail,
  // otherwise join the existing download for the same ID and size.
  // Explicit changed filenames always retain their separate cache identity.
  const candidates = [...entries.values()].reverse().filter(entry => entry.thumbnailId === identity);
  return candidates.find(entry => entry.objectUrl && entry.expires > Date.now())
    ?? candidates.find(entry => !entry.objectUrl && !entry.controller.signal.aborted);
}

export function canCacheCover(value: string): boolean {
  if (typeof URL.createObjectURL !== 'function') return false;
  try {
    const url = new URL(value, window.location.origin);
    return url.origin === new URL(API_BASE).origin && (
      url.pathname === '/api/images/img' ||
      /^\/api\/manga\/(?:mangadex-cover|truyenqq\/cover)\//.test(url.pathname)
    );
  } catch { return false; }
}

function discard(entry: Entry) {
  if (entries.get(entry.key) === entry) entries.delete(entry.key);
  if (entry.objectUrl) {
    URL.revokeObjectURL(entry.objectUrl);
    bytes -= entry.bytes;
    entry.objectUrl = undefined;
  }
}

function prune() {
  for (const entry of entries.values()) {
    if (!entry.users && entry.objectUrl && (entry.expires <= Date.now() || bytes > MAX_BYTES || entries.size > MAX_ENTRIES)) discard(entry);
  }
}

function pump() {
  while (active.size < MAX_ACTIVE && waiting.length) {
    // Visible images must not queue behind a previous page's speculative work.
    // Reserve the remaining capacity when only prefetches are waiting.
    waiting.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]);
    // An image promoted into the viewport no longer occupies a background
    // slot. Count the current priorities, including active reader promotions.
    let prefetching = 0;
    for (const job of active) if (background(job.priority)) prefetching++;
    const next = waiting.findIndex(entry => entry.controller.signal.aborted || !entry.users ||
      !background(entry.priority) || prefetching < MAX_PREFETCH_ACTIVE);
    if (next < 0) break;
    const entry = waiting.splice(next, 1)[0];
    if (entry.controller.signal.aborted || !entry.users) continue;
    entry.started = true;
    active.add(entry);
    const timer = window.setTimeout(() => entry.controller.abort(), entry.timeout);
    void (async () => {
      try {
        const response = await fetchImageResponse(entry.key, { signal: entry.controller.signal,
          priority: entry.priority === 'visible' || entry.priority === 'near' ? 'high' :
            entry.priority === 'prefetch' ? 'low' : 'auto' }, entry.timeout);
        if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('image/')) {
          throw Object.assign(new Error('Cover unavailable'), {
            retryAfterMs: retryAfterMs(response),
          });
        }
        const blob = await response.blob();
        if (!blob.size || entry.controller.signal.aborted) throw new DOMException('Cover cancelled', 'AbortError');
        entry.objectUrl = URL.createObjectURL(blob);
        entry.bytes = blob.size;
        entry.expires = Date.now() + TTL;
        bytes += blob.size;
        entry.resolve(entry.objectUrl);
        prune();
      } catch (error) {
        discard(entry);
        entry.reject(error);
      } finally {
        window.clearTimeout(timer);
        active.delete(entry);
        pump();
      }
    })();
  }
}

export function cachedCover(value: string): string | undefined {
  const entry = sharedEntry(value);
  return entry?.objectUrl && (entry.expires > Date.now() || entry.users > 0) ? entry.objectUrl : undefined;
}

/** Hold an already downloaded cover while reading; never start a new fetch. */
export function retainCachedCover(key: string): () => void {
  const entry = sharedEntry(key);
  if (!entry?.objectUrl) return () => {};
  entry.users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // React cleans up the reader before the returning detail page acquires
    // its cover. Let that page adopt the same bytes before checking expiry.
    queueMicrotask(() => { entry.users--; prune(); });
  };
}

export function invalidateCover(value: string) {
  const entry = sharedEntry(value);
  if (entry?.objectUrl) discard(entry);
}

export function acquireCover(key: string, priority: CoverPriority = 'normal', timeout = 15_000) {
  let entry = sharedEntry(key);
  if (entry?.objectUrl && entry.expires <= Date.now() && !entry.users) { discard(entry); entry = sharedEntry(key); }
  if (!entry) {
    let resolve!: Entry['resolve'], reject!: Entry['reject'];
    const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
    entry = { key, users: 0, controller: new AbortController(), started: false, promise, resolve, reject,
      bytes: 0, expires: 0, priority, timeout, thumbnailId: mangaDexThumbnail(key, false) };
    entries.set(key, entry);
    waiting.push(entry);
  }
  const current = entry;
  if (priorityOrder[priority] < priorityOrder[current.priority]) current.priority = priority;
  current.users++;
  // Touch the entry so eviction favors images from older pages.
  entries.delete(current.key); entries.set(current.key, current);
  pump();
  let released = false;
  return { promise: current.promise, queued: !current.started, promote: (priority: CoverPriority) => {
    if (priorityOrder[priority] < priorityOrder[current.priority]) current.priority = priority;
    pump();
  }, release: () => {
    if (released) return;
    released = true;
    current.users--;
    if (!current.users && !current.objectUrl) {
      // Allow a route or React effect to adopt the in-flight download in
      // this commit. Explicit access loss still clears it synchronously.
      const cancelUnused = () => {
        if (current.users || current.objectUrl || entries.get(current.key) !== current) return;
        current.controller.abort();
        discard(current);
        if (!current.started) current.reject(new DOMException('Cover cancelled', 'AbortError'));
      };
      if (current.started) queueMicrotask(cancelUnused);
      else cancelUnused();
    }
    // Preserve loaded bytes through React's cleanup/setup handoff to a reader.
    if (current.objectUrl) queueMicrotask(prune);
    else prune();
  } };
}

export function clearCoverCache() {
  clearQQRecovery();
  for (const entry of entries.values()) {
    entry.controller.abort();
    if (!entry.started) entry.reject(new DOMException('Cover cancelled', 'AbortError'));
    discard(entry);
  }
  waiting.length = 0;
}

export function warmCovers(urls: string[], priority: CoverPriority = 'prefetch'): () => void {
  const resources = [...new Set(urls)].filter(canCacheCover).slice(0, 6).map(url => acquireCover(url, priority));
  resources.forEach(resource => { void resource.promise.then(resource.release, resource.release); });
  return () => resources.forEach(resource => resource.release());
}

// Reader preloads and displayed pages hold the same private blob. Native
// Image() preloads cannot reuse authenticated, no-store fetch responses.
export function canCacheReaderImage(url: string) {
  return typeof URL.createObjectURL === 'function' && isProtectedImage(url);
}

export function acquireReaderImage(url: string, priority: CoverPriority = 'normal') {
  return acquireCover(url, priority, 25_000);
}

export function warmReaderImages(urls: string[], priority: 'near' | 'prefetch' = 'prefetch'): () => void {
  const resources = [...new Set(urls)].filter(canCacheReaderImage).slice(0, 6)
    .map(url => acquireReaderImage(url, priority));
  resources.forEach(resource => { void resource.promise.then(resource.release, resource.release); });
  return () => resources.forEach(resource => resource.release());
}
