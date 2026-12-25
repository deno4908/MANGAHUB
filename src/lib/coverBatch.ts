import { siteHosts } from '@/lib/siteHosts';
import { markImageHeaders, withImageTiming } from './imageTiming';
import { imageBytesArrived } from './imageOrigin';

// Compact, lossless keys for the two 256px card formats. Never group chapter
// images, full-size artwork, retries or arbitrary proxy URLs.
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const mdFilename = new RegExp('^' + uuid + '/' + uuid + '\\.(?:png|webp|jpe?g)\\.256\\.jpg$');
const mdPrefix = 'https://uploads.mangadex.org/covers/';
export function mangaDexCardKey(filename: string) {
  if (mdFilename.test(filename)) return 'm:' + filename;
}
const qqCard = /^\/api\/manga\/truyenqq\/cover\/([a-z0-9][a-z0-9-]{0,219}-[0-9]{1,12})$/;
const types: Record<string, string> = { j: 'image/jpeg', p: 'image/png', w: 'image/webp', g: 'image/gif' };

export function coverBatchKey(url: URL) {
  if (url.username || url.password || url.hash) return;
  if (url.search === '?size=256') {
    const slug = qqCard.exec(url.pathname)?.[1];
    if (slug) return 'q:' + slug;
  }
  if (url.pathname !== '/api/images/img' || !/^\?url=[^&]+$/.test(url.search)) return;
  const source = url.searchParams.get('url');
  if (source?.startsWith(mdPrefix)) return mangaDexCardKey(source.slice(mdPrefix.length));
}

export type CoverJob = {
  key: string;
  signal: AbortSignal;
  priority: RequestInit['priority'];
  resolve: (response: Response | null) => void;
  reject: (error: unknown) => void;
};
export const maxBatch = 6;
let pauseUntil = 0;

export function batchEnabled() { return Date.now() >= pauseUntil; }

// The sizes arrive in the headers. Release each card as its bytes arrive and
// start misses immediately, even if a later part is still in transit.
export async function deliverCovers(jobs: CoverJob[], auth: string) {
  if (jobs.length < 2 || jobs.length > maxBatch || !batchEnabled() ||
      new Set(jobs.map(job => job.key)).size !== jobs.length) {
    for (const job of jobs) job.resolve(null);
    return;
  }
  const controller = new AbortController();
  const waiting = new Set(jobs);
  const cancel = () => {
    for (const job of waiting) {
      if (!job.signal.aborted) continue;
      waiting.delete(job);
      job.reject(job.signal.reason);
    }
    if (!waiting.size) controller.abort();
  };
  const fallback = (job: CoverJob) => {
    if (waiting.delete(job)) job.resolve(null);
  };
  const params = new URLSearchParams();
  for (const job of jobs) {
    params.append('c', job.key);
    job.signal.addEventListener('abort', cancel, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const progress = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 3500);
  };
  progress();
  try {
    const result = await fetch(withImageTiming(siteHosts.standby + '/api/images/cover-batch?' + params), {
      headers: { Accept: 'application/octet-stream; mh-webp=1', ...(auth ? { Authorization: auth } : {}) },
      credentials: 'same-origin', redirect: 'error',
      signal: controller.signal, referrerPolicy: 'no-referrer', cache: 'no-store',
      priority: jobs.some(job => job.priority === 'high') ? 'high' : 'low',
    });
    const headersAt = performance.now();
    if ([401, 403, 429].includes(result.status)) {
      for (const job of waiting) job.resolve(new Response(null, { status: result.status, headers: result.headers }));
      waiting.clear();
      return;
    }
    const parts = (result.headers.get('X-Cover-Parts') || '').split(',');
    if (result.status !== 200 || !result.body || result.headers.get('Content-Type') !== 'application/octet-stream' ||
        parts.length !== jobs.length || parts.some(p => p !== '0' && (!/^[jpwg][1-9]\d{0,5}$/.test(p) ||
          Number(p.slice(1)) > 128 * 1024))) throw new Error('Invalid cover response');
    if (parts.filter(p => p === '0').length * 2 >= jobs.length) pauseUntil = Date.now() + 30_000;
    parts.forEach((part, i) => { if (part === '0') fallback(jobs[i]); });
    const reader = result.body.getReader();
    let chunk: Uint8Array | undefined;
    for (let i = 0; i < jobs.length && waiting.size; i++) {
      if (parts[i] === '0') continue;
      const body = new Uint8Array(Number(parts[i].slice(1)));
      let offset = 0;
      while (offset < body.length) {
        if (!chunk?.length) {
          const next = await reader.read();
          if (next.done) throw new Error('Incomplete cover response');
          chunk = next.value;
          if (chunk.byteLength) imageBytesArrived(true);
          progress();
        }
        const length = Math.min(body.length - offset, chunk.length);
        body.set(chunk.subarray(0, length), offset);
        chunk = chunk.subarray(length);
        offset += length;
      }
      const job = jobs[i];
      if (!waiting.delete(job)) continue;
      const headers = new Headers({ 'Content-Type': types[parts[i][0]] });
      const timing = result.headers.get('Server-Timing');
      if (timing) headers.set('Server-Timing', timing);
      const response = new Response(body, { headers });
      markImageHeaders(response, headersAt);
      job.resolve(response);
    }
  } catch {
    if (waiting.size) pauseUntil = Date.now() + 60_000;
    for (const job of waiting) fallback(job);
  } finally {
    clearTimeout(timer);
    controller.abort();
    for (const job of jobs) job.signal.removeEventListener('abort', cancel);
  }
}
