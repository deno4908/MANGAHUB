// Bounded performance numbers only. Carry a slow image's timings on the next
// existing image request, never a beacon, timer, source URL or account value.
type Timing = { queued: number; network: number; ready: number; kind: string; wait?: number; app?: number };
// The transport buffers the body to enforce an idle deadline. Preserve when
// the final headers arrived, including any wait for a previous failed leg.
const headerTimes = new WeakMap<Response, number>();
export function markImageHeaders(response: Response, at: number) {
  headerTimes.set(response, at);
}
export function imageHeaderWait(response: Response, sentAt: number) {
  const at = headerTimes.get(response);
  return at === undefined ? undefined : at - sentAt;
}
const recent = new Map<string, Timing>();
let pending = '';
let worst = 0;
let nextReport = 0;
let checkedReload = false;
let averageNetwork = 0;
let lead = 0;
let fastBodies = 0;
let lastFastBody = -Infinity;
const listeners = new Set<() => void>();

function changed() {
  for (const callback of listeners) {
    try { callback(); } catch { /* Optional lookahead must never fail a downloaded image. */ }
  }
}

export function imageNetworkLead() { return lead; }
// A long round trip need not mean a saturated radio. Keep the longer
// lookahead, but allow the normal queue if consecutive bodies arrived fast.
export function hasFastImageBodies() {
  if (fastBodies < 2 || performance.now() - lastFastBody > 15_000) return false;
  const connection = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string; downlink?: number };
  }).connection;
  // The browser can classify high-RTT Wi-Fi as 3G. Require independent
  // evidence of bandwidth before relaxing the cap in that case.
  return !connection?.saveData && (!connection?.effectiveType || connection.effectiveType === '4g' ||
    (connection.effectiveType === '3g' && Number(connection.downlink) >= 2));
}

function observeBody(network: number, wait: number | undefined, app: number) {
  const now = performance.now();
  if (wait === undefined || !Number.isFinite(wait) || wait > network || wait - app < 500 ||
      network - wait > Math.min(500, (network - app) * .35)) {
    fastBodies = 0;
    return;
  }
  fastBodies = now - lastFastBody > 15_000 ? 1 : Math.min(2, fastBodies + 1);
  lastFastBody = now;
}
export function subscribeImageNetwork(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

function updateLead(network: number) {
  averageNetwork = averageNetwork ? averageNetwork * .65 + network * .35 : network;
  const next = averageNetwork >= 2500 ? 8 : averageNetwork >= 1200 ? 6 : 0;
  if (next === lead) return;
  lead = next;
  changed();
}

function kind(url: string) {
  if (url.includes('/truyenqq/image/')) return 'qp';
  if (url.includes('/truyenqq/cover/')) return 'qc';
  return url.includes('data-saver') || url.includes('%2Fdata%2F') ? 'mp' : 'mc';
}
const ms = (value: number) => Math.min(999999, Math.max(0, Math.round(value)));

export function recordImageDownload(url: string, queued: number, network: number, wait?: number, serverTiming?: string | null, packet = false) {
  const raw = serverTiming?.match(/(?:^|,)\s*app;dur=(\d{1,6})(?:\s*,|$)/)?.[1];
  const app = raw && wait !== undefined && Number(raw) <= wait + 2 ? ms(Number(raw)) : undefined;
  // Slow source HTML is a one-off cost on a cold QQ chapter. It should not
  // reduce network capacity for all the pages that follow it.
  if (!document.hidden) {
    // Several covers may share the same packet. Its individual pieces
    // cannot establish the throughput of independent transfers.
    if (!packet) observeBody(network, wait, app ?? 0);
    updateLead(ms(network - (app ?? 0)));
  }
  if (!import.meta.env.PROD || document.hidden) return;
  recent.delete(url);
  const first = app !== undefined && /\/truyenqq\/image\/[^/]+\/[^/]+\/1(?:\?|$)/.test(url);
  recent.set(url, { queued: ms(queued), network: ms(network), ready: performance.now(), kind: first ? 'qf' : kind(url), app,
    wait: wait === undefined ? undefined : ms(Math.min(network, wait)) });
  while (recent.size > 32) recent.delete(recent.keys().next().value!);
}

export function recordImagePaint(url: string) {
  const value = recent.get(url);
  if (!value) return;
  recent.delete(url);
  if (document.hidden) return;
  const paint = ms(performance.now() - value.ready);
  const total = value.queued + value.network + paint;
  if (total < 1200 || total < worst) return;
  worst = total;
  const metric = `${value.kind}.${window.innerWidth <= 768 ? 'm' : 'd'}.${value.queued}.${value.network}.${paint}`;
  pending = value.wait === undefined ? 'v1.' + metric : value.app === undefined
    ? 'v2.' + metric + '.' + value.wait : 'v3.' + metric + '.' + value.wait + '.' + value.app;
}

// Native CDN images never go through fetchImageResponse. Use the browser's
// actual transfer interval, not time spent waiting for the user to scroll.
export function recordNativePage(src: string, renderedReaderPage = false) {
  // For other native providers only take a sample from the reader's own
  // successfully displayed page. Never retain or report the resource URL.
  if (document.hidden || !(renderedReaderPage ? /^https?:\/\//i.test(src)
      : /^https:\/\/[a-z0-9-]+\.mangadex\.network\/data(?:-saver)?\//i.test(src))) return;
  const rows = performance.getEntriesByName?.(src, 'resource');
  const row = rows?.[rows.length - 1] as PerformanceResourceTiming | undefined;
  if (!row || row.duration < 1 || performance.now() - row.responseEnd > 30_000) return;
  if (row.duration >= 1200) fastBodies = 0;
  updateLead(ms(row.duration));
}

// A prefetch can finish seconds before its img mounts. Do not mistake that
// intentional head start for a slow browser decode.
export function recordImageDemand(url: string) {
  const value = recent.get(url);
  if (value) value.ready = performance.now();
}

// A slow reload can occur before the new document has any JavaScript.
// Sample it once on an existing owned image GET. Navigation timings use
// the browser-to-edge protocol, which the origin's HTTP log cannot see.
function slowReload() {
  if (!import.meta.env.PROD || checkedReload || typeof document === 'undefined' || document.hidden) return;
  checkedReload = true;
  let nav: PerformanceNavigationTiming | undefined;
  try {
    nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
  } catch { return; }
  if (nav?.type !== 'reload' || nav.responseStart < 1200 || !nav.requestStart) return;
  const protocol = nav.nextHopProtocol === 'http/1.1' ? 'h1' :
    ['h2', 'h3'].includes(nav.nextHopProtocol) ? nav.nextHopProtocol : 'x';
  const times = [nav.requestStart, nav.domainLookupEnd - nav.domainLookupStart,
    nav.connectEnd - nav.connectStart, nav.responseStart - nav.requestStart];
  if (!times.every(Number.isFinite)) return;
  return ['r1', protocol, window.innerWidth <= 768 ? 'm' : 'd', ...times.map(ms)].join('.');
}

export function withImageTiming(url: string) {
  if (!pending) pending = slowReload() || '';
  if (!pending || performance.now() < nextReport) return url;
  const target = new URL(url);
  target.searchParams.set('mh_t', pending);
  pending = ''; worst = 0; nextReport = performance.now() + 20000;
  return target.href;
}

export function clearImageTiming() {
  recent.clear(); pending = ''; worst = 0; nextReport = 0;
  averageNetwork = 0;
  fastBodies = 0;
  lastFastBody = -Infinity;
  if (lead) { lead = 0; changed(); }
}
