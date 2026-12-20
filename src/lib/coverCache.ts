// Private, bounded, in-memory cover bytes. Never persist account assets or use a
// shared CDN cache; SiteAccessGate and logout discard this cache on access loss.
import { batchEnabled, maxBatch } from './coverBatch';
import { clearCardPreviews, knownCardMiss } from './cardPreviews';
import { batchCard, fetchCachedCovers, fetchImageResponse, isProtectedImage } from './imageTransport';
import { clearQQRecovery } from './truyenqqRelay';
import { normalizeMangaDexId } from './mangaLinks';
import { retryAfterMs } from './retryAfter';
import { clearImageTiming, hasFastImageBodies, imageHeaderWait, imageNetworkLead, recordImageDownload } from './imageTiming';
const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000';
const TTL = 2 * 60_000;
const CARD_TTL = 8 * 60_000;
const PAGE_TTL = 10 * 60_000;
const MAX_BYTES = 24 * 1024 * 1024;
const MAX_ENTRIES = 80;
const MAX_THUMBNAILS = 32;
const MAX_THUMBNAIL_BYTES = MAX_BYTES / 4;
// Up to four more 24-card pages can fit within the existing 6 MiB share.
const EXTRA_SMALL_CARDS = 96;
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
  demands: Map<symbol, CoverPriority>;
  timeout: number;
  queuedAt: number;
  reader: boolean;
  firstPage: boolean;
  leftViewport?: boolean;
  card?: string;
  coldCard?: boolean;
  thumbnailId?: string;
  borrowedUntil?: number;
  pageIdentity?: string;
};
const entries = new Map<string, Entry>();
const waiting: Entry[] = [];
const active = new Set<Entry>();
let bytes = 0;
const decoding = new Map<string, HTMLImageElement>();

// Decode only existing blob bytes. Never open another connection, pin a
// decoded chapter, or do speculative decoding on a constrained device.
async function decodeSoon(url: string) {
  if (!url.startsWith('blob:') || decoding.has(url) || decoding.size >= 2 ||
      document.hidden || navigator.hardwareConcurrency <= 2) return;
  const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (network?.saveData || network?.effectiveType?.includes('2g')) return;
  const image = new Image();
  if (typeof image.decode !== 'function') return;
  decoding.set(url, image);
  try {
    image.decoding = 'async';
    image.src = url;
    await image.decode();
  } finally {
    decoding.delete(url);
  }
}

// MangaDex rotates delivery hosts. Only share content-addressed pages with
// the same chapter hash, page hash and quality on the managed image proxy.
function mangaDexPage(value: string): string | undefined {
  if (!value.includes('/api/images/img?')) return;
  try {
    const proxy = new URL(value);
    if (proxy.origin !== new URL(API_BASE).origin || proxy.pathname !== '/api/images/img' ||
        proxy.username || proxy.password || !/^\?url=[^&]+$/.test(proxy.search)) return;
    const src = new URL(proxy.searchParams.get('url') || '');
    if (src.protocol !== 'https:' || src.port || src.username || src.password || src.search || src.hash ||
        !/^[a-z0-9-]+\.mangadex\.network$/.test(src.hostname)) return;
    if (/^\/data(?:-saver)?\/[a-f0-9]{32}\/[0-9]+-[a-f0-9]{64}\.(?:webp|png|jpe?g)$/i.test(src.pathname)) return src.pathname;
  } catch { return; }
}

function lifetime(entry: Entry): number {
  if (entry.pageIdentity || entry.key.startsWith(API_BASE + '/api/manga/truyenqq/image/')) return PAGE_TTL;
  if (entry.thumbnailId || (entry.key.startsWith(API_BASE + '/api/manga/') &&
      /\/(?:truyenqq\/cover|mangadex-cover)\/[^/?]+\?size=(?:256|512)$/.test(entry.key))) return CARD_TTL;
  return TTL;
}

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

// A banner and a card can show the same artwork in the same render. Reuse
// larger bytes in that direction only. Keep changed filenames, retry URLs,
// unknown parameters and third-party origins completely independent.
function largerCover(key: string): Entry | undefined {
  const usable = (candidate: string) => {
    const item = entries.get(candidate);
    return item && !item.controller.signal.aborted && (!item.objectUrl || item.expires > Date.now()) ? item : undefined;
  };
  if (key.endsWith('?size=256') || key.endsWith('?size=512')) {
    const original = key.slice(0, -9);
    const qq = original.startsWith(API_BASE + '/api/manga/truyenqq/cover/');
    const md = original.startsWith(API_BASE + '/api/manga/mangadex-cover/');
    if ((!qq && !md) || !/^\/api\/manga\/(?:truyenqq\/cover|mangadex-cover)\/[\w-]+$/.test(original.slice(API_BASE.length))) return;
    return (key.endsWith('256') && usable(original + '?size=512')) || usable(original);
  }
  if (!key.endsWith('.256.jpg') || !key.startsWith(API_BASE + '/api/images/img?url=') ||
      key.includes('&') || !mangaDexThumbnail(key, false)) return;
  return usable(key.slice(0, -8) + '.512.jpg');
}

function sharedEntry(key: string): Entry | undefined {
  if (!key || typeof key !== 'string') return;
  const exact = entries.get(key);
  if (exact) return exact;
  const larger = largerCover(key);
  if (larger) return larger;
  const page = mangaDexPage(key);
  if (page) {
    for (const entry of entries.values()) {
      if (entry.pageIdentity === page && !entry.controller.signal.aborted) return entry;
    }
    return;
  }
  if (!/\/api\/manga\/mangadex-cover\/[\w-]+(?:\?size=(?:256|512))?$/.test(key)) return;
  const identity = mangaDexThumbnail(key, true);
  if (!identity) return;
  // A saved record may have only the manga ID. Prefer a ready thumbnail,
  // otherwise join a download for the same ID at or above the target size.
  // Explicit changed filenames always retain their separate cache identity.
  const largerId = identity.endsWith(':256') ? identity.slice(0, -3) + '512' : identity;
  const candidates = [...entries.values()].reverse().filter(entry =>
    entry.thumbnailId === identity || entry.thumbnailId === largerId);
  // A lookup by bare ID does not know whether a newer cover was published.
  return candidates.find(entry => entry.objectUrl && (entry.borrowedUntil ?? 0) > Date.now())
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
    decoding.get(entry.objectUrl)?.removeAttribute('src');
    decoding.delete(entry.objectUrl);
    URL.revokeObjectURL(entry.objectUrl);
    bytes -= entry.bytes;
    entry.objectUrl = undefined;
  }
}

function prune() {
  for (const entry of entries.values()) {
    if (!entry.users && entry.objectUrl && entry.expires <= Date.now()) discard(entry);
  }
  // Count only bytes we have, not an entire queue of upcoming images. Extra
  // slots are for small thumbnails only, never for additional reader pages.
  while (bytes > MAX_BYTES || entries.size > MAX_ENTRIES) {
    let ready = 0, thumbnails = 0, thumbnailBytes = 0;
    let oldestThumbnail: Entry | undefined, oldestPage: Entry | undefined;
    for (const entry of entries.values()) {
      if (!entry.objectUrl) continue;
      ready++;
      const thumbnail = !!entry.thumbnailId || entry.key.startsWith(API_BASE + '/api/manga/') &&
        /\/(?:mangadex-cover|truyenqq\/cover)\//.test(entry.key);
      if (thumbnail) { thumbnails++; thumbnailBytes += entry.bytes; }
      if (entry.users) continue;
      if (thumbnail) oldestThumbnail ??= entry;
      else oldestPage ??= entry;
    }
    const extra = thumbnailBytes <= MAX_THUMBNAIL_BYTES
      ? Math.min(EXTRA_SMALL_CARDS, Math.max(0, thumbnails - MAX_THUMBNAILS)) : 0;
    if (bytes <= MAX_BYTES && ready <= MAX_ENTRIES + extra) break;
    const victim = thumbnails > MAX_THUMBNAILS + EXTRA_SMALL_CARDS || thumbnailBytes > MAX_THUMBNAIL_BYTES
      ? oldestThumbnail || oldestPage : oldestPage || oldestThumbnail;
    if (!victim) break; // Never revoke an image that a mounted consumer owns.
    discard(victim);
  }
}

async function complete(entry: Entry, response: Response, sentAt: number, packet = false) {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('image/')) {
    throw Object.assign(new Error('Cover unavailable'), {
      retryAfterMs: retryAfterMs(response),
    });
  }
  const blob = await response.blob();
  if (!blob.size || entry.controller.signal.aborted) throw new DOMException('Cover cancelled', 'AbortError');
  recordImageDownload(entry.key, sentAt - entry.queuedAt, performance.now() - sentAt,
    imageHeaderWait(response, sentAt), response.headers.get('Server-Timing'), packet);
  entry.objectUrl = URL.createObjectURL(blob);
  entry.bytes = blob.size;
  entry.expires = Date.now() + lifetime(entry);
  if (entry.thumbnailId) entry.borrowedUntil = Date.now() + TTL;
  bytes += blob.size;
  if ((background(entry.priority) || entry.firstPage) && blob.size <= 512 * 1024) {
    void decodeSoon(entry.objectUrl).catch(() => {});
  }
  return entry.objectUrl;
}

// When the browser cancels navigation, existing owners still expect the
// same promise. Only a reload interruption may resume a transport this way.
const interrupted = new WeakSet<AbortController>();
function fail(entry: Entry, error: unknown) {
  if (interrupted.has(entry.controller) && entry.users && entries.get(entry.key) === entry) {
    entry.started = false;
    entry.controller = new AbortController();
    entry.queuedAt = performance.now();
    waiting.push(entry);
    // The old transport's finally must release its slot before a retry.
    queueMicrotask(() => pump());
    return;
  }
  discard(entry);
  entry.reject(error);
}

// Count a packet as one connection. Cache misses go back through the ordinary
// scheduler once, so even an empty cache cannot fan out into unlimited GETs.
let packets = 0;
let backgroundPackets = 0;
let flushScheduled = false;
function startPacket(group: Entry[]) {
  const sentAt = performance.now();
  const speculative = background(group[0].priority);
  if (speculative) backgroundPackets++;
  packets++;
  const jobs = group.map(entry => {
    entry.started = true;
    const key = entry.card!;
    entry.card = undefined;
    return {
      key, signal: entry.controller.signal,
      priority: entry.priority === 'visible' ? 'high' as const : 'low' as const,
      reject: (error: unknown) => {
        entry.card = key;
        fail(entry, error);
      },
      resolve: (response: Response | null) => {
        if (response) {
          void complete(entry, response, sentAt, true).then(url => {
            entry.resolve(url);
            prune();
          }, error => fail(entry, error));
        } else if (entry.controller.signal.aborted || !entry.users) {
          fail(entry, new DOMException('Cover cancelled', 'AbortError'));
        } else {
          entry.started = false;
          waiting.push(entry);
          pump();
        }
      },
    };
  });
  void fetchCachedCovers(jobs).finally(() => {
    packets--;
    if (speculative) backgroundPackets--;
    pump();
  });
}

let reloadTimer: number | undefined;

// Chrome can keep the old document alive until the new response arrives.
// Browser-initiated reloads can skip the Navigation API's navigate event.
// Neither listener prevents navigation or interferes with history writes.
export function watchReaderReload() {
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  const resume = () => {
    if (reloadTimer === undefined) return;
    window.clearTimeout(reloadTimer);
    reloadTimer = undefined;
    pump();
  };
  const pause = () => {
    window.clearTimeout(reloadTimer);
    reloadTimer = window.setTimeout(resume, 8_000);
    // Stopping the queue alone leaves already-sent images occupying every
    // socket/stream. Abort just managed image reads, including packet members.
    // Leave ready blobs, caller promises, auth and progress writes intact.
    for (const entry of entries.values()) {
      if (!entry.started || entry.objectUrl || entry.controller.signal.aborted) continue;
      interrupted.add(entry.controller);
      entry.controller.abort();
    }
  };
  const navigate = (event: Event) => {
    const { navigationType, signal } = event as Event & { navigationType: string; signal?: AbortSignal };
    if (navigationType !== 'reload' || event.defaultPrevented || signal?.aborted) return;
    pause();
    signal?.addEventListener('abort', resume, { once: true });
  };
  navigation?.addEventListener('navigate', navigate);
  navigation?.addEventListener('navigateerror', resume);
  window.addEventListener('beforeunload', pause);
  window.addEventListener('pageshow', resume);
  return () => {
    navigation?.removeEventListener('navigate', navigate);
    navigation?.removeEventListener('navigateerror', resume);
    window.removeEventListener('beforeunload', pause);
    window.removeEventListener('pageshow', resume);
    resume();
  };
}

function pump(flush = false) {
  if (reloadTimer !== undefined) return;
  // A larger lookahead should queue work, not flood a slow radio. Resume
  // normal throughput automatically when recent transfers become fast again.
  const lead = imageNetworkLead();
  const phone = window.innerWidth <= 768;
  // A slow first byte alone says little about available bandwidth. Restore
  // the regular reader queue after two fast bodies, keeping grid caps intact.
  const slowGrid = lead >= 8 && (packets > 0 || waiting.some(job => !job.reader) ||
    Array.from(active).some(job => !job.reader));
  const congested = slowGrid || ((lead >= 8 || phone && lead > 0) && !hasFastImageBodies());
  const limit = congested ? (phone ? 5 : 7) : MAX_ACTIVE;
  // Keep background traffic behind foreground requests. A large grid can
  // use four packets instead of splitting later rows into individual GETs.
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  const maxPackets = connection?.saveData || connection?.effectiveType?.endsWith('2g') ? 2 : 4;
  while (active.size + packets < MAX_ACTIVE && waiting.length) {
    // An image promoted into the viewport no longer occupies a background
    // slot. Count the current priorities, including active reader promotions.
    let prefetching = backgroundPackets;
    let trailing = 0;
    let opening = false;
    let coldCards = 0;
    let nearReader = false;
    let visibleReader = false;
    for (const job of active) {
      if (job.coldCard) coldCards++;
      if (background(job.priority)) prefetching++;
      if (job.leftViewport && background(job.priority)) trailing++;
      if (job.firstPage && job.priority === 'visible' && job.users) opening = true;
      if (job.reader && job.priority === 'near' && !job.leftViewport) nearReader = true;
      if (job.reader && job.priority === 'visible' && job.users) visibleReader = true;
    }
    // If latency rises while the old grid is still in flight, the reduced
    // limit can already be exceeded. Keep one reader slot even then, without
    // exceeding the normal ceiling or cancelling work that's being delivered.
    const openingOnly = active.size + packets >= limit && visibleReader;
    if (openingOnly && opening) return;
    const backgroundLimit = opening && (phone || congested) ? 1 : congested ? 2 : MAX_PREFETCH_ACTIVE;
    // On a slow connection reserve one slot for a newly opened chapter.
    // Never interrupt an active download to make room for the first page.
    const reserve = lead > 0 && active.size + packets >= limit - 1;
    // Pick the first eligible job at the best priority in a single pass.
    // Sorting the whole queue on every viewport change costs time on phones.
    let next = -1, best = Infinity;
    for (let i = 0; i < waiting.length; i++) {
      const candidate = waiting[i];
      // A page still in flight from the last chapter can count as visible
      // during navigation. Allow only the new first page past that soft cap.
      if (openingOnly && !(candidate.firstPage && candidate.priority === 'visible')) continue;
      // An empty server cache turns packets into individual source reads.
      // Bound these alone, reserving capacity for navigation and the reader.
      if (candidate.coldCard && coldCards >= (phone ? 6 : 8)) continue;
      if (reserve && !(candidate.reader && candidate.priority === 'visible')) continue;
      // A sent page that has scrolled offscreen is still charged to the
      // connection limit. Restore the reader's forward slots, but only
      // lend them to imminent pages during startup or on a slow link.
      const imminent = candidate.reader && candidate.priority === 'near';
      const forward = imminent || (candidate.reader && !congested && !opening);
      const used = forward ? prefetching - trailing : prefetching;
      if (used >= backgroundLimit && background(candidate.priority)) {
        // A slow link can leave both reduced slots occupied by the previous
        // screen. Borrow one of the normal four slots for the next reader
        // page, retaining the final slot for a visible page or chapter jump.
        if (!congested || opening || nearReader || prefetching >= MAX_PREFETCH_ACTIVE ||
            !imminent) continue;
      }
      if (candidate.card && background(candidate.priority) && batchEnabled() &&
          (packets >= maxPackets || phone && packets >= 2 && packets > backgroundPackets)) continue;
      // A freshly opened chapter takes the first free slot even while the
      // last screen's images are still handing over. Respect background caps.
      const rank = priorityOrder[candidate.priority] * 3 +
        (candidate.firstPage ? 0 : candidate.reader ? 1 : 2);
      if (rank >= best) continue;
      next = i;
      best = rank;
      if (rank === 0) break;
    }
    if (next < 0) break;
    const entry = waiting.splice(next, 1)[0];
    if (entry.controller.signal.aborted || !entry.users) continue;
    // Start the first visible cover immediately, including on a cold VPS.
    // Gather other eligible cards from this render before opening connections.
    if (entry.card && batchEnabled() && (background(entry.priority) || active.size || packets)) {
      if (!flush) {
        waiting.splice(next, 0, entry);
        if (!flushScheduled) {
          flushScheduled = true;
          queueMicrotask(() => { flushScheduled = false; pump(true); });
        }
        return;
      }
      if (packets < maxPackets) {
        const group = [entry];
        for (let i = 0; i < waiting.length && group.length < maxBatch;) {
          const other = waiting[i];
          if (other.card && background(other.priority) === background(entry.priority)
              && !group.some(member => member.card === other.card)) {
            group.push(waiting.splice(i, 1)[0]);
          } else i++;
        }
        if (group.length > 1) { startPacket(group); continue; }
      }
    }
    entry.started = true;
    const sentAt = performance.now();
    active.add(entry);
    const timer = window.setTimeout(() => entry.controller.abort(), entry.timeout);
    void (async () => {
      try {
        const response = await fetchImageResponse(entry.key, { signal: entry.controller.signal,
          priority: entry.priority === 'visible' || entry.reader && entry.priority === 'near' && !opening ? 'high' :
            background(entry.priority) ? 'low' : 'auto' }, entry.timeout);
        const objectUrl = await complete(entry, response, sentAt);
        entry.resolve(objectUrl);
        prune();
      } catch (error) {
        fail(entry, error);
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

// A recovered At-Home page can outlive the 60s host failure cooldown.
// Accept only a validated content-addressed proxy entry, including when
// MangaDex has rotated delivery hosts. Never match other quality variants.
export function preparedMangaDexPage(proxy: string): boolean {
  if (!entries.size) return false;
  const entry = sharedEntry(proxy);
  return !!entry?.pageIdentity && !entry.controller.signal.aborted &&
    (entry.objectUrl ? entry.expires > Date.now() : entry.users > 0);
}

// A card -> detail or banner transition can display the already downloaded
// card while waiting for full resolution. Never resolve the large request
// with the small blob, and only match the exact artwork on our own origin.
export function cachedThumbnail(value: string) {
  if (!value?.startsWith(API_BASE + '/api/')) return;
  let key: string;
  if (/^\/api\/manga\/(?:truyenqq\/cover|mangadex-cover)\/[\w-]+(?:\?size=512)?$/.test(value.slice(API_BASE.length))) {
    key = value.replace(/\?size=512$/, '') + '?size=256';
  } else if (value.endsWith('.512.jpg') && value.startsWith(API_BASE + '/api/images/img?url=') &&
             !/[&#]/.test(value) && mangaDexThumbnail(value, false)) {
    key = value.slice(0, -8) + '.256.jpg';
  } else return;
  const entry = entries.get(key);
  if (entry?.objectUrl && entry.expires > Date.now()) return { key, src: entry.objectUrl };
}

// The previous grid releases its preload handles immediately after navigation.
// Subscribe in the same commit, before the new grid's first observer callback.
export function pendingCover(value: string): boolean {
  const entry = sharedEntry(value);
  return !!entry && !entry.objectUrl && !entry.controller.signal.aborted;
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

export function acquireCover(key: string, priority: CoverPriority = 'normal', timeout = 15_000, reader = false, firstPage = false) {
  let entry = sharedEntry(key);
  if (entry?.objectUrl && entry.expires <= Date.now() && !entry.users) { discard(entry); entry = sharedEntry(key); }
  if (!entry) {
    let resolve!: Entry['resolve'], reject!: Entry['reject'];
    const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
    entry = { key, users: 0, controller: new AbortController(), started: false, promise, resolve, reject,
      bytes: 0, expires: 0, priority, demands: new Map(), timeout, reader, queuedAt: performance.now(),
      firstPage: reader && (firstPage || key.startsWith(API_BASE + '/api/manga/truyenqq/image/') && /\/1(?:\?|$)/.test(key)),
      card: reader ? undefined : batchCard(key), thumbnailId: mangaDexThumbnail(key, false),
      pageIdentity: mangaDexPage(key) };
    if (entry.card && knownCardMiss(entry.card)) {
      entry.coldCard = true;
      entry.card = undefined;
    }
    entries.set(key, entry);
    waiting.push(entry);
  }
  const current = entry;
  const owner = Symbol();
  current.demands.set(owner, priority);
  if (reader) current.reader = true;
  if (reader && firstPage) current.firstPage = true;
  if (priority === 'visible') current.leftViewport = false;
  if (priorityOrder[priority] < priorityOrder[current.priority]) current.priority = priority;
  current.users++;
  // Touch the entry so eviction favors images from older pages.
  entries.delete(current.key); entries.set(current.key, current);
  pump();
  let released = false;
  // The same URL may belong to a banner, a card and a preload. Scrolling
  // one of them away must not lower the priority of another visible owner.
  function updateDemand(next?: CoverPriority) {
    if (next) current.demands.set(owner, next);
    else current.demands.delete(owner);
    if (current.objectUrl || current.controller.signal.aborted || !current.demands.size) return;
    let best: CoverPriority = 'prefetch';
    for (const value of current.demands.values()) {
      if (priorityOrder[value] < priorityOrder[best]) best = value;
    }
    // The browser keeps its sent fetch. Account for the latest viewport here
    // so an offscreen page no longer occupies the visible reader reservation.
    if (best === current.priority) return;
    if (current.started && current.reader) {
      if (best === 'visible') current.leftViewport = false;
      else if (current.priority === 'visible') current.leftViewport = true;
    }
    current.priority = best;
    pump();
  }
  function release() {
    if (released) return;
    released = true;
    current.users--;
    updateDemand();
    if (!current.users && !current.objectUrl) {
      // Allow a route or React effect to adopt the in-flight download in
      // this commit. Explicit access loss still clears it synchronously.
      const cancelUnused = () => {
        if (current.users || current.objectUrl || entries.get(current.key) !== current) return;
        current.controller.abort();
        discard(current);
        if (!current.started) {
          const queued = waiting.indexOf(current);
          if (queued >= 0) waiting.splice(queued, 1);
          current.reject(new DOMException('Cover cancelled', 'AbortError'));
        }
      };
      if (current.started) queueMicrotask(cancelUnused);
      else cancelUnused();
    }
    // Preserve loaded bytes through React's cleanup/setup handoff to a reader.
    if (current.objectUrl) queueMicrotask(prune);
    else prune();
  }
  return {
    promise: current.promise,
    get queued() { return !released && !current.started; },
    promote(next: CoverPriority) {
      const demand = current.demands.get(owner);
      if (demand && priorityOrder[next] < priorityOrder[demand]) updateDemand(next);
    },
    setVisible(visible: boolean) {
      if (!released && visible !== (current.demands.get(owner) === 'visible')) {
        updateDemand(visible ? 'visible' : 'prefetch');
      }
    },
    release,
  };
}

export function clearCoverCache() {
  clearCardPreviews();
  clearImageTiming();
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

export function acquireReaderImage(url: string, priority: CoverPriority = 'normal', firstPage = false) {
  return acquireCover(url, priority, 25_000, true, firstPage);
}

// A fast scroll can leave skipped pages in the one-shot observer queue.
// Reorder existing jobs only. Visible images stay first, and the same four
// background slots still apply.
export function prioritizeReaderImages(urls: string[]) {
  if (!waiting.length) return;
  for (let i = urls.length - 1; i >= 0; i--) {
    const entry = sharedEntry(urls[i]);
    if (!entry || entry.started || !background(entry.priority)) continue;
    const index = waiting.indexOf(entry);
    if (index < 0) continue;
    entry.priority = 'near';
    waiting.splice(index, 1);
    waiting.unshift(entry);
  }
}

export function warmReaderImages(urls: string[], priority: 'visible' | 'near' | 'prefetch' = 'prefetch'): () => void {
  const resources = [...new Set(urls)].filter(canCacheReaderImage).slice(0, 6)
    .map((url, index) => acquireReaderImage(url, priority, priority === 'visible' && index === 0));
  resources.forEach(resource => { void resource.promise.then(resource.release, resource.release); });
  return () => resources.forEach(resource => resource.release());
}
