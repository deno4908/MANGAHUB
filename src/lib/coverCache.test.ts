import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordImageDownload } from './imageTiming';
import * as hints from './cardPreviews';
import * as transport from './imageTransport';
import { acquireCover, acquireReaderImage, cachedCover, canCacheCover, clearCoverCache, invalidateCover, prioritizeReaderImages, retainCachedCover, warmCovers, warmReaderImages, watchReaderReload } from './coverCache';
const origin = import.meta.env.VITE_API_URL || 'http://localhost:8000';
const cover = (id: number) => `${origin}/api/manga/truyenqq/cover/book-${id}`;
const image = () => new Response(new Blob(['bytes'], { type: 'image/jpeg' }), { headers: { 'content-type': 'image/jpeg' } });
let sequence = 0;
beforeEach(() => {
  sequence = 0;
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => image()));
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => `blob:cover-${++sequence}`);
    static revokeObjectURL = vi.fn();
  });
});
afterEach(async () => { clearCoverCache(); await Promise.resolve(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('skips known empty batches, bounds cold mobile reads and preserves a reader slot', async () => {
  vi.stubGlobal('innerWidth', 390);
  const eligible = vi.spyOn(transport, 'batchCard').mockImplementation(key => 'q:' + key.split('/').pop());
  const miss = vi.spyOn(hints, 'knownCardMiss').mockReturnValue(true);
  const group = vi.spyOn(transport, 'fetchCachedCovers');
  const finish: (() => void)[] = [];
  const single = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(() =>
    new Promise(resolve => finish.push(() => resolve(image()))));
  try {
    const cards = Array.from({ length: 12 }, (_, i) => acquireCover(cover(i), 'visible'));
    await Promise.resolve();
    expect(finish.length).toBe(6);
    const reader = acquireReaderImage(origin + '/api/manga/truyenqq/image/book-21/3/1', 'visible');
    expect(finish.length).toBe(7);
    finish.splice(0).forEach(resolve => resolve());
    await Promise.all([...cards.slice(0, 6), reader].map(job => job.promise));
    finish.splice(0).forEach(resolve => resolve());
    await Promise.all(cards.map(job => job.promise));
    expect(group).not.toHaveBeenCalled();
    expect(single).toHaveBeenCalledTimes(13);
    for (const job of [...cards, reader]) job.release();
  } finally {
    eligible.mockRestore(); miss.mockRestore(); group.mockRestore(); single.mockRestore();
  }
});

it('returns to the first of six small galleries without fetching their covers again', async () => {
  const first: string[] = [];
  for (let page = 0; page < 6; page++) {
    const gallery = Array.from({ length: 24 }, (_, i) => acquireCover(cover(page * 24 + i), 'visible'));
    const urls = await Promise.all(gallery.map(item => item.promise));
    if (!page) first.push(...urls);
    gallery.forEach(item => item.release());
    await Promise.resolve();
  }
  expect(first.map((_, i) => cachedCover(cover(i)))).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(144);
});

it('keeps saved-library thumbnails when a long chapter fills the same bounded cache', async () => {
  const thumbs = Array.from({length:32},(_,i)=>acquireCover(cover(i),'visible'));
  const before = await Promise.all(thumbs.map(entry=>entry.promise));
  thumbs.forEach(entry=>entry.release());
  const page = (i:number)=>origin+'/api/manga/truyenqq/image/book-123/1/'+i;
  let last='';
  for(let i=0;i<100;i++){
    const entry=acquireReaderImage(page(i),'visible');
    last=await entry.promise;
    entry.release();
    await Promise.resolve();
  }
  expect(cachedCover(page(0))).toBeUndefined();
  expect(cachedCover(page(99))).toBe(last);
  const returning=Array.from({length:32},(_,i)=>acquireCover(cover(i),'visible'));
  expect(await Promise.all(returning.map(entry=>entry.promise))).toEqual(before);
  expect(fetch).toHaveBeenCalledTimes(132);
  returning.forEach(entry=>entry.release());
});

it('keeps the first upcoming reader page cached even after a large saved gallery', async()=>{
  const thumbs=Array.from({length:80},(_,i)=>acquireCover(cover(i)));
  await Promise.all(thumbs.map(entry=>entry.promise));
  thumbs.forEach(entry=>entry.release());
  const url=origin+'/api/manga/truyenqq/image/book-123/1/1';
  const stop=warmReaderImages([url]);
  await vi.waitFor(()=>expect(cachedCover(url)).toBeDefined());
  const reader=acquireReaderImage(url,'visible');
  await reader.promise;
  expect(fetch).toHaveBeenCalledTimes(81);
  reader.release();stop();
});

it('reuses the same MangaDex chapter page after host rotation without mixing quality, content or unrelated hosts', async () => {
  const page = (host: string, mode = 'data-saver', hash = 'a') =>
    origin + '/api/images/img?url=' + encodeURIComponent(`https://${host}/${mode}/${'c'.repeat(32)}/5-${hash.repeat(64)}.jpg`);
  const first = acquireReaderImage(page('one.mangadex.network'));
  const next = acquireReaderImage(page('two.mangadex.network'), 'visible');
  expect(await first.promise).toBe(await next.promise);
  first.release(); next.release();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(cachedCover(page('one.mangadex.network', 'data'))).toBeUndefined();
  expect(cachedCover(page('one.mangadex.network', 'data-saver', 'b'))).toBeUndefined();
  expect(cachedCover(page('one.mangadex.network.example'))).toBeUndefined();
  expect(cachedCover(page('one.mangadex.network') + '&retry=1')).toBeUndefined();
  clearCoverCache();
  expect(cachedCover(page('two.mangadex.network'))).toBeUndefined();
});

it('decodes two local blobs at most, without extra downloads, and releases them on access loss', async () => {
  const nodes: HTMLImageElement[] = [];
  vi.stubGlobal('navigator', { hardwareConcurrency: 8, connection: { effectiveType: '4g' } });
  vi.stubGlobal('Image', class {
    constructor() {
      const img = document.createElement('img');
      img.decode = () => new Promise(() => {});
      nodes.push(img);
      return img;
    }
  });
  const jobs = [1, 2, 3, 4].map(n => acquireCover(cover(n), 'near'));
  await Promise.all(jobs.map(job => job.promise));
  expect(nodes.map(node => node.src)).toEqual(['blob:cover-1', 'blob:cover-2']);
  expect(fetch).toHaveBeenCalledTimes(4);
  jobs.forEach(job => job.release());
  clearCoverCache();
  expect(nodes.every(node => !node.hasAttribute('src'))).toBe(true);
});

it('keeps recently viewed thumbnails and pages across a longer read but never permanently', async () => {
  vi.useFakeTimers();
  const urls = [cover(44) + '?size=256', origin + '/api/manga/truyenqq/image/book-44/2/5',
    origin + '/api/images/img?url=' + encodeURIComponent('https://uploads.mangadex.org/covers/5272da37-6c69-4ecc-a1e0-d25db7b3e80f/name.jpg.256.jpg')];
  for (const url of urls) {
    const image = acquireCover(url); await image.promise; image.release();
  }
  vi.advanceTimersByTime(4 * 60_000);
  for (const url of urls) {
    const image = acquireCover(url); await image.promise; image.release();
  }
  expect(fetch).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(6 * 60_000 + 1);
  for (const url of urls) expect(cachedCover(url)).toBeUndefined();
});

it('downloads duplicate hero/card covers once and reuses their bytes across navigation', async () => {
  const a = acquireCover(cover(1)), b = acquireCover(cover(1));
  const [first, second] = await Promise.all([a.promise, b.promise]);
  expect(first).toBe(second);
  a.release(); b.release();
  const back = acquireCover(cover(1));
  expect(await back.promise).toBe(first);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(cover(1), expect.objectContaining({ credentials: 'include' }));
  back.release();
});

it('shares a larger banner with its smaller card without crossing artwork, origins or retry URLs', async () => {
  const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const file = (name: string, size: number) => origin + '/api/images/img?url=' +
    encodeURIComponent('https://uploads.mangadex.org/covers/' + id + '/' + name + '.jpg.' + size + '.jpg');
  const pairs = [
    [cover(1), cover(1) + '?size=256'],
    [cover(2) + '?size=512', cover(2) + '?size=256'],
    [file('banner', 512), file('banner', 256)],
    [origin + '/api/manga/mangadex-cover/' + id.replace('5272', '5273'),
      origin + '/api/manga/mangadex-cover/' + id.replace('5272', '5273') + '?size=256'],
  ];
  for (const [hero, card] of pairs) {
    const a = acquireCover(hero, 'visible');
    const b = acquireCover(card);
    const [large, blob] = await Promise.all([a.promise, b.promise]);
    expect(large, card).toBe(blob);
    a.release(); b.release();
    expect(cachedCover(card)).toBe(blob);
    expect(cachedCover(card + '&retry=1')).toBeUndefined();
    expect(cachedCover(card.replace(origin, 'https://other.example'))).toBeUndefined();
  }
  expect(cachedCover(file('new', 256))).toBeUndefined();
  expect(cachedCover(origin + '/api/manga/mangadex-cover/' + id + '?size=256')).toBe(cachedCover(file('banner', 512)));
  expect(cachedCover(cover(2))).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(pairs.length);
  clearCoverCache();
  for (const [, card] of pairs) expect(cachedCover(card)).toBeUndefined();
});

it('does not upscale thumbnails, cache a failed banner or reuse expired larger bytes', async () => {
  const card = cover(4) + '?size=256';
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
  const large = acquireCover(cover(4));
  const small = acquireCover(card);
  await expect(small.promise).rejects.toThrow();
  large.release(); small.release();
  const retry = acquireCover(card);
  await retry.promise;
  expect(cachedCover(cover(4))).toBeUndefined();
  retry.release();
  vi.useFakeTimers();
  const another = acquireCover(cover(5));
  await another.promise;
  another.release();
  vi.advanceTimersByTime(121_000);
  expect(cachedCover(cover(5) + '?size=256')).toBeUndefined();
});

it('keeps an in-flight MangaDex thumbnail alive when navigation switches to a saved ID', async () => {
  const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const first = acquireCover(origin + '/api/images/img?url=' + encodeURIComponent('https://uploads.mangadex.org/covers/' + id + '/current.jpg.256.jpg'));
  first.release();
  const saved = acquireCover(origin + '/api/manga/mangadex-cover/' + id + '?size=256', 'visible');
  expect(await saved.promise).toBe(await first.promise);
  expect(fetch).toHaveBeenCalledTimes(1);
  saved.release();
});

it('reuses a known MangaDex thumbnail for an older saved by-ID cover without another request', async () => {
  const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const byFile = `${origin}/api/images/img?url=${encodeURIComponent(`https://uploads.mangadex.org/covers/${id}/current.jpg.256.jpg`)}`;
  const byId = `${origin}/api/manga/mangadex-cover/${id}?size=256`;
  const first = acquireCover(byFile);
  const bytes = await first.promise; first.release();
  expect(cachedCover(byId)).toBe(bytes);
  const saved = acquireCover(byId);
  expect(await saved.promise).toBe(bytes);
  expect(fetch).toHaveBeenCalledTimes(1);
  saved.release();
  clearCoverCache();
  expect(cachedCover(byFile)).toBeUndefined();
  expect(cachedCover(byId)).toBeUndefined();
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
});

it('does not confuse different MangaDex thumbnails, sizes, changed filenames or other origins', async () => {
  const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const byFile = (name: string) => `${origin}/api/images/img?url=${encodeURIComponent(`https://uploads.mangadex.org/covers/${id}/${name}`)}`;
  const first = acquireCover(byFile('old.jpg.256.jpg')); await first.promise; first.release();
  expect(cachedCover(`${origin}/api/manga/mangadex-cover/${id}?size=512`)).toBeUndefined();
  expect(cachedCover(`https://untrusted.example/api/manga/mangadex-cover/${id}?size=256`)).toBeUndefined();
  expect(cachedCover(byFile('changed.jpg.256.jpg'))).toBeUndefined();
  const fresh = acquireCover(byFile('changed.jpg.256.jpg')); const bytes = await fresh.promise; fresh.release();
  expect(cachedCover(`${origin}/api/manga/mangadex-cover/${id}?size=256`)).toBe(bytes);
  const saved = acquireCover(`${origin}/api/manga/mangadex-cover/${id}?size=256`);
  invalidateCover(`${origin}/api/manga/mangadex-cover/${id}?size=256`);
  saved.release();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(bytes);
});

it('never extends a borrowed MangaDex thumbnail lifetime for a saved ID', async () => {
  vi.useFakeTimers();
  const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const byFile = `${origin}/api/images/img?url=${encodeURIComponent(`https://uploads.mangadex.org/covers/${id}/cover.jpg.256.jpg`)}`;
  const byId = `${origin}/api/manga/mangadex-cover/${id}?size=256`;
  const original = acquireCover(byFile); await original.promise; original.release();
  vi.advanceTimersByTime(100_000);
  const borrowed = acquireCover(byId); await borrowed.promise; borrowed.release();
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(20_001);
  expect(cachedCover(byId)).toBeUndefined();
  const refreshed = acquireCover(byId); await refreshed.promise; refreshed.release();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('starts the same four foreground library covers with high browser priority', async () => {
  const release = warmCovers([cover(1), cover(2), cover(3), cover(4)], 'visible');
  await vi.waitFor(() => expect(cachedCover(cover(4))).toBeDefined());
  expect(fetch).toHaveBeenCalledTimes(4);
  for (const [, options] of vi.mocked(fetch).mock.calls) expect(options?.priority).toBe('high');
  release();
});

it('uses the same protected cache for MangaDex and refuses arbitrary origins or reader pages', () => {
  expect(canCacheCover(cover(1))).toBe(true);
  expect(canCacheCover(`${origin}/api/images/img?url=https%3A%2F%2Fuploads.mangadex.org%2Fcover.jpg`)).toBe(true);
  expect(canCacheCover(`${origin}/api/manga/mangadex-cover/book`)).toBe(true);
  expect(canCacheCover('https://other.example/api/images/img')).toBe(false);
  expect(canCacheCover(`${origin}/api/manga/truyenqq/image/book/1/1`)).toBe(false);
});

it('drops and revokes cached bytes when access is cleared, including an in-flight response', async () => {
  const old = acquireCover(cover(1)); const previous = await old.promise; old.release();
  clearCoverCache();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(previous);
  expect(cachedCover(cover(1))).toBeUndefined();
  const again = acquireCover(cover(1));
  expect(await again.promise).not.toBe(previous);
  again.release();
  let finish!: (value: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = acquireCover(cover(2));
  const rejected = expect(pending.promise).rejects.toMatchObject({ name: 'AbortError' });
  clearCoverCache(); finish(image()); await rejected;
  expect(cachedCover(cover(2))).toBeUndefined(); pending.release();
});

it('cancels only an unused request and never caches HTTP or non-image errors', async () => {
  const aborts: string[] = [];
  vi.mocked(fetch).mockImplementationOnce((url, options) => new Promise((_, reject) => {
    options?.signal?.addEventListener('abort', () => { aborts.push(String(url)); reject(new DOMException('cancelled', 'AbortError')); });
  }));
  const a = acquireCover(cover(1)), b = acquireCover(cover(1));
  const rejected = expect(a.promise).rejects.toMatchObject({ name: 'AbortError' });
  a.release(); expect(aborts).toHaveLength(0);
  b.release(); await rejected; expect(aborts).toHaveLength(1);
  vi.mocked(fetch).mockResolvedValueOnce(new Response('error', { status: 503 }));
  const failed = acquireCover(cover(2)); await expect(failed.promise).rejects.toThrow(); failed.release();
  expect(cachedCover(cover(2))).toBeUndefined();
  vi.mocked(fetch).mockResolvedValueOnce(new Response('<html>maintenance</html>', { headers: { 'content-type': 'text/html' } }));
  const html = acquireCover(cover(3)); await expect(html.promise).rejects.toThrow(); html.release();
});

it('holds new image jobs only during a real reload and resumes them on cancel or timeout', async () => {
  vi.useFakeTimers();
  const nav = new EventTarget();
  const controller = new AbortController();
  vi.stubGlobal('navigation', nav);
  const cleanup = watchReaderReload();
  const reload = () => nav.dispatchEvent(Object.assign(new Event('navigate'), {
    navigationType: 'reload', signal: controller.signal,
  }));
  try {
    nav.dispatchEvent(Object.assign(new Event('navigate'), { navigationType: 'push' }));
    const first = acquireCover(cover(1));
    await first.promise;
    reload();
    const next = acquireCover(cover(2));
    expect(next.queued).toBe(true);
    controller.abort();
    await next.promise;
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
    const third = acquireCover(cover(3));
    expect(third.queued).toBe(true);
    await vi.advanceTimersByTimeAsync(8000);
    await third.promise;
    expect(fetch).toHaveBeenCalledTimes(3);
    [first, next, third].forEach(job => job.release());
  } finally { cleanup?.(); }
});

it('frees sockets during reload before headers and mid-body, then resumes shared readers if cancelled', async () => {
  const navigation = new EventTarget();
  vi.stubGlobal('navigation', navigation);
  const cleanup = watchReaderReload();
  try {
    const ready = acquireCover(cover(1));
    const previous = await ready.promise;
    const signals: AbortSignal[] = [];
    vi.mocked(fetch).mockImplementationOnce((_, options) => new Promise((_, reject) => {
      const signal = options!.signal!;
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason));
    })).mockImplementationOnce(async (_, options) => {
      const signal = options!.signal!;
      signals.push(signal);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          signal.addEventListener('abort', () => controller.error(signal.reason));
        },
      }), { headers: { 'Content-Type': 'image/jpeg' } });
    });
    const qq = origin + '/api/manga/truyenqq/image/book-123/2/1';
    const first = acquireReaderImage(qq, 'visible');
    const duplicate = acquireReaderImage(qq, 'visible');
    const md = acquireReaderImage(origin + '/api/images/img?url=page', 'near');
    await new Promise(resolve => setTimeout(resolve, 0));
    window.dispatchEvent(new Event('beforeunload'));
    expect(signals).toHaveLength(2);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    const next = acquireCover(cover(2));
    await vi.waitFor(() => expect(first.queued && md.queued && next.queued).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(cachedCover(cover(1))).toBe(previous);
    navigation.dispatchEvent(new Event('navigateerror'));
    expect(await first.promise).toBe(await duplicate.promise);
    await Promise.all([md.promise, next.promise]);
    expect(fetch).toHaveBeenCalledTimes(6);
    [ready, first, duplicate, md, next].forEach(job => job.release());
  } finally { cleanup(); }
});

it('stops an in-flight batch and never restarts its orphaned members after access loss', async () => {
  const eligible = vi.spyOn(transport, 'batchCard').mockImplementation(key => 'q:' + key.split('/').pop());
  const cleanup = watchReaderReload();
  try {
    let outgoing!: AbortSignal;
    vi.mocked(fetch).mockImplementation((_, options) => new Promise((_, reject) => {
      outgoing = options!.signal!;
      outgoing.addEventListener('abort', () => reject(outgoing.reason));
    }));
    const jobs = [1, 2, 3].map(i => acquireCover(cover(i), 'near'));
    const result = Promise.allSettled(jobs.map(job => job.promise));
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('/api/images/cover-batch?');
    window.dispatchEvent(new Event('beforeunload'));
    expect(outgoing.aborted).toBe(true);
    jobs[0].release();
    clearCoverCache();
    cleanup();
    expect((await result).every(row => row.status === 'rejected')).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    jobs.forEach(job => job.release());
  } finally { cleanup(); eligible.mockRestore(); }
});

it('keeps a high-latency phone on the regular queue after two fast transfers without adding requests', async () => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('navigator', { connection: { effectiveType: '4g' } });
  recordImageDownload('one', 0, 1580, 1320, 'app;dur=200');
  recordImageDownload('two', 0, 1580, 1320, 'app;dur=200');
  const jobs = Array.from({ length: 6 }, (_, i) => acquireReaderImage(
    i % 2 ? origin + '/api/images/img?url=test' + i : origin + '/api/manga/truyenqq/image/book-123/2/' + (i+2),
    i === 0 ? 'visible' : 'near'));
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(jobs[5].queued).toBe(true);
  await Promise.all(jobs.map(job => job.promise));
  expect(fetch).toHaveBeenCalledTimes(6);
  jobs.forEach(job => job.release());
});

it.each(['qq','md'])('keeps the upcoming %s pages moving while previous pages finish after scrolling', async source => {
  vi.stubGlobal('innerWidth', 390);
  const page = (i: number) => origin + (source === 'qq'
    ? '/api/manga/truyenqq/image/book-123/2/' + i
    : '/api/images/img?url=page-' + i);
  const jobs = [2,3,4,5].map(i => acquireReaderImage(page(i), 'visible'));
  jobs.forEach(job => job.setVisible(false));
  const near = [6,7,8,9,10].map(i => acquireReaderImage(page(i), 'near'));
  const distant = acquireReaderImage(page(11), 'prefetch');
  const all = [...jobs, ...near, distant];
  const immediate = near.map(job => job.queued);
  const held = distant.queued;
  await Promise.all(all.map(job => job.promise));
  all.forEach(job => job.release());
  expect(immediate).toEqual([false, false, false, false, true]);
  expect(held).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(all.length);
});

it.each([false, true])('allows only the regular reader queue to reuse trailing slots for prefetch (slow=%s)', async slow => {
  vi.stubGlobal('innerWidth', 390);
  if (slow) recordImageDownload('slow', 0, 3400);
  const page = (i: number) => origin + '/api/manga/truyenqq/image/book-123/2/' + i;
  const previous = [2,3].map(i => acquireReaderImage(page(i), 'visible'));
  previous.forEach(job => job.setVisible(false));
  const next = [4,5,6,7,8].map(i => acquireReaderImage(page(i), 'prefetch'));
  const queued = next.map(job => job.queued);
  const jobs = [...previous, ...next];
  await Promise.all(jobs.map(job => job.promise));
  jobs.forEach(job => job.release());
  expect(queued).toEqual(slow ? [true, true, true, true, true] : [false, false, false, false, true]);
  expect(fetch).toHaveBeenCalledTimes(jobs.length);
});

it('does not serialize a chapter on a high-RTT phone when consecutive bodies arrive fast', async () => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('navigator', { connection: { effectiveType: '4g' } });
  recordImageDownload('one', 0, 3100, 3000, 'app;dur=220');
  recordImageDownload('two', 0, 2950, 2830, 'app;dur=240');
  const jobs = [2,3,4,5,6,7].map(i => acquireReaderImage(
    origin + '/api/manga/truyenqq/image/book-123/2/' + i, i === 2 ? 'visible' : 'near'));
  const immediate = jobs.map(job => job.queued);
  await Promise.all(jobs.map(job => job.promise));
  jobs.forEach(job => job.release());
  expect(immediate).toEqual([false, false, false, false, false, true]);
  expect(fetch).toHaveBeenCalledTimes(6);
});

it.each(['save-data', 'slow-body', 'cover-grid'])('retains the reduced queue for %s despite high latency', async setting => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: setting === 'save-data' } });
  recordImageDownload('one', 0, 3100, 3000, 'app;dur=220');
  recordImageDownload('two', 0, 2950, setting === 'slow-body' ? 1300 : 2830, 'app;dur=240');
  const jobs = [2,3,4,5].map(i => setting === 'cover-grid'
    ? acquireCover(cover(i), 'near')
    : acquireReaderImage(origin + '/api/manga/truyenqq/image/book-123/2/' + i, 'near'));
  const immediate = jobs.map(job => job.queued);
  await Promise.all(jobs.map(job => job.promise));
  jobs.forEach(job => job.release());
  expect(immediate).toEqual([false, false, true, true]);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('limits competing work while opening the first QQ page on a slow phone and restores normal capacity', async () => {
  vi.stubGlobal('innerWidth', 390);
  recordImageDownload('slow',0,3600);
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const page = (n: number) => origin + '/api/manga/truyenqq/image/book-123/2/' + n;
  const first = acquireReaderImage(page(1), 'visible');
  const background = [2,3,4,5].map(n => acquireReaderImage(page(n), 'near'));
  expect(vi.mocked(fetch).mock.calls.map(call => call[1]?.priority)).toEqual(['high','low']);
  const visible = [6,7,8,9].map(n => acquireReaderImage(page(n), 'visible'));
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(visible[3].queued).toBe(true);
  vi.mocked(fetch).mockImplementation(async () => image());
  finish.forEach(done => done());
  const jobs = [first, ...background, ...visible];
  await Promise.all(jobs.map(job => job.promise));
  expect(fetch).toHaveBeenCalledTimes(jobs.length);
  jobs.forEach(job => job.release());
});

it('lets an imminent page pass slow background covers, leaving room for a chapter jump', async () => {
  vi.stubGlobal('innerWidth', 390);
  recordImageDownload('slow', 0, 3400);
  const covers = [1, 2, 3].map(i => acquireCover(cover(i), 'prefetch'));
  const pages = [2, 3].map(i => acquireReaderImage(origin + '/api/manga/truyenqq/image/book-123/1/' + i, 'near'));
  expect(covers[2].queued).toBe(true);
  expect(pages[0].queued).toBe(false);
  expect(pages[1].queued).toBe(true);
  const first = acquireReaderImage(origin + '/api/manga/truyenqq/image/book-123/2/1', 'visible');
  expect(first.queued).toBe(false);
  const jobs = [...covers, ...pages, first];
  await Promise.all(jobs.map(job => job.promise));
  expect(fetch).toHaveBeenCalledTimes(jobs.length);
  jobs.forEach(job => job.release());
});

it('still starts a visible reader page when slow cover timing cuts the queue limit in half', async () => {
  vi.stubGlobal('innerWidth', 390);
  const thumbs = Array.from({length: 8}, (_, i) => acquireCover(cover(i), 'visible'));
  recordImageDownload('slow',0,4000);
  const chapter = acquireReaderImage(origin + '/api/images/img?url=mdx-page', 'visible');
  const next = acquireReaderImage(origin + '/api/images/img?url=mdx-next', 'near');
  expect(chapter.queued).toBe(false);
  expect(next.queued).toBe(true);
  const jobs = [...thumbs, chapter, next];
  await Promise.all(jobs.map(job => job.promise));
  expect(fetch).toHaveBeenCalledTimes(jobs.length);
  jobs.forEach(job => job.release());
});

it.each(['qq', 'md'])('starts the first %s page while earlier reader requests fill the reduced mobile limit', async source => {
  vi.stubGlobal('innerWidth', 390);
  recordImageDownload('slow', 0, 3600);
  const old = Array.from({length: 5}, (_, i) =>
    acquireReaderImage(origin + '/api/manga/truyenqq/image/book-123/2/' + (i + 2), 'visible'));
  const nextUrl = source === 'qq'
    ? origin + '/api/manga/truyenqq/image/book-123/3/1?retry=1'
    : origin + '/api/images/img?url=first-md-page';
  const second = acquireReaderImage(origin + '/api/images/img?url=second-page', 'visible');
  const first = acquireReaderImage(nextUrl, 'visible', source === 'md');
  const joined = acquireReaderImage(nextUrl, 'visible', true);
  expect(second.queued).toBe(true);
  expect(first.queued).toBe(false);
  expect(first.promise).toBe(joined.promise);
  expect(vi.mocked(fetch).mock.calls[5][0]).toBe(nextUrl);
  const jobs = [...old, second, first, joined];
  await Promise.all(jobs.map(job => job.promise));
  expect(fetch).toHaveBeenCalledTimes(7);
  jobs.forEach(job => job.release());
});

it('limits active downloads and aborts queued covers after leaving a page', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation((_, options) => new Promise((resolve, reject) => {
    finish.push(() => resolve(image()));
    options?.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
  }));
  const jobs = Array.from({ length: 14 }, (_, n) => acquireCover(cover(n)));
  const results = Promise.allSettled(jobs.map(job => job.promise));
  expect(fetch).toHaveBeenCalledTimes(10);
  jobs.slice(10).forEach(job => job.release());
  finish.forEach(done => done()); await results;
  jobs.slice(0,10).forEach(job => job.release());
  expect(fetch).toHaveBeenCalledTimes(10);
});

it('keeps a chapter slot on a slow link, then drains every queued cover without a duplicate request', async () => {
  recordImageDownload('fixture',0,2300);
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const thumbs = Array.from({length:13},(_,i)=>acquireCover(cover(i),'visible'));
  expect(fetch).toHaveBeenCalledTimes(9);
  const url = origin + '/api/manga/truyenqq/image/reader-123/2/1';
  const first = acquireReaderImage(url,'visible');
  expect(vi.mocked(fetch).mock.calls[9][0]).toBe(url);
  vi.mocked(fetch).mockImplementation(async () => image());
  finish.forEach(done => done());
  await Promise.all([...thumbs,first].map(job => job.promise));
  expect(fetch).toHaveBeenCalledTimes(14);
  [...thumbs,first].forEach(job=>job.release());
});

it('shows a larger reader batch without downloading preloaded, duplicate or revisited images again', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const urls = Array.from({ length: 12 }, (_, index) => `${origin}/api/images/img?url=${encodeURIComponent(`https://uploads.mangadex.org/data/chapter/${index}.jpg`)}`);
  const stopWarming = warmReaderImages(urls);
  expect(fetch).toHaveBeenCalledTimes(4);

  const visible = urls.map(url => acquireReaderImage(url, 'visible'));
  const duplicate = acquireReaderImage(urls[0], 'visible');
  // Visible pages start together instead of waiting for the four preloads.
  expect(fetch).toHaveBeenCalledTimes(10);
  finish.splice(0).forEach(done => done());
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(12));
  finish.splice(0).forEach(done => done());
  const objects = await Promise.all(visible.map(resource => resource.promise));
  expect(await duplicate.promise).toBe(objects[0]);
  visible.forEach(resource => resource.release()); duplicate.release(); stopWarming();

  const revisited = urls.map(url => acquireReaderImage(url, 'visible'));
  expect(await Promise.all(revisited.map(resource => resource.promise))).toEqual(objects);
  revisited.forEach(resource => resource.release());
  expect(fetch).toHaveBeenCalledTimes(12);
  expect(new Set(vi.mocked(fetch).mock.calls.map(([url]) => url)).size).toBe(12);
});

it('prioritizes imminent pages without adding background slots or repeating their downloads', async () => {
  const urls = [1, 2, 3, 4, 5].map(cover);
  const stop = warmReaderImages(urls, 'near');
  expect(fetch).toHaveBeenCalledTimes(4);
  for (const [, options] of vi.mocked(fetch).mock.calls) expect(options?.priority).toBe('high');
  const first = acquireReaderImage(urls[0], 'visible');
  const fifth = acquireReaderImage(urls[4], 'visible');
  await Promise.all([first.promise, fifth.promise]);
  expect(fetch).toHaveBeenCalledTimes(5);
  first.release(); fifth.release(); stop();
});

it('starts the first navigated reader page while four background downloads are still active', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const oldPage = warmCovers([0, 1, 2, 3].map(cover));
  expect(fetch).toHaveBeenCalledTimes(4);
  const firstUrl = origin + '/api/manga/truyenqq/image/book-123/1/1';
  const followingUrl = origin + '/api/manga/truyenqq/image/book-123/1/2';
  const first = warmReaderImages([firstUrl], 'visible');
  const following = warmReaderImages([followingUrl], 'prefetch');
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(vi.mocked(fetch).mock.calls[4][0]).toBe(firstUrl);
  expect(vi.mocked(fetch).mock.calls[4][1]?.priority).toBe('high');
  finish.splice(0).forEach(done => done());
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(6));
  finish.splice(0).forEach(done => done());
  await vi.waitFor(() => expect(cachedCover(followingUrl)).toBeDefined());
  const reader = acquireReaderImage(firstUrl, 'visible');
  await reader.promise;
  expect(fetch).toHaveBeenCalledTimes(6);
  reader.release(); first(); following(); oldPage();
});

it('allows an in-flight image to transfer from a preload to its reader without restarting', async () => {
  const url = cover(7);
  const warm = acquireReaderImage(url, 'prefetch');
  warm.release();
  const reader = acquireReaderImage(url, 'visible');
  expect(reader.promise).toBe(warm.promise);
  expect(await reader.promise).toMatch(/^blob:/);
  expect(fetch).toHaveBeenCalledTimes(1);
  reader.release();
});

it.each([false, true])('prioritizes the current viewport after a fling without demoting a shared image (reader=%s)', async reader => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => finish.push(() => resolve(image()))));
  const open = (i: number) => reader ? acquireReaderImage(cover(i), 'visible') : acquireCover(cover(i), 'visible');
  const resources = Array.from({ length: 14 }, (_, i) => open(i));
  const shared = open(11);
  expect(fetch).toHaveBeenCalledTimes(10);
  for (const resource of resources.slice(0, 13)) resource.setVisible(false);
  expect(resources[10].queued).toBe(true);
  finish[0](); await resources[0].promise;
  expect(vi.mocked(fetch).mock.calls[10][0]).toBe(cover(11));
  finish[1](); await resources[1].promise;
  expect(vi.mocked(fetch).mock.calls[11][0]).toBe(cover(13));
  expect(resources[13].queued).toBe(false);
  vi.mocked(fetch).mockImplementation(async () => image());
  finish.slice(2).forEach(done => done());
  await Promise.all(resources.map(resource => resource.promise));
  expect(fetch).toHaveBeenCalledTimes(14);
  for (const resource of [...resources, shared]) resource.release();
});

it('gives QQ page one the first slot after a chapter change without restarting a download', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => finish.push(() => resolve(image()))));
  const url = origin + '/api/manga/truyenqq/image/book-123/';
  const old = Array.from({ length: 11 }, (_, i) => acquireReaderImage(url + '2/' + (i + 2), 'visible'));
  const next = acquireReaderImage(url + '3/1', 'visible');
  expect(fetch).toHaveBeenCalledTimes(10);
  finish[0](); await old[0].promise;
  expect(vi.mocked(fetch).mock.calls[10][0]).toBe(url + '3/1');
  vi.mocked(fetch).mockImplementation(async () => image());
  finish.slice(1).forEach(done => done());
  await Promise.all([...old, next].map(page => page.promise));
  expect(fetch).toHaveBeenCalledTimes(12);
  [...old, next].forEach(page => page.release());
});

it('keeps the leading cover independent and lets a chapter start through queued cover groups', async () => {
  const eligible = vi.spyOn(transport, 'batchCard').mockImplementation(key => 'q:' + key.split('/').pop());
  const packets: Array<Parameters<typeof transport.fetchCachedCovers>[0]> = [];
  const finish: Array<() => void> = [];
  const grouped = vi.spyOn(transport, 'fetchCachedCovers').mockImplementation(jobs =>
    new Promise(resolve => {
      packets.push(jobs);
      finish.push(() => { for (const job of jobs) job.resolve(image()); resolve(); });
    }));
  try {
    const goods = Array.from({ length: 12 }, (_, i) => acquireCover(cover(i), i < 6 ? 'visible' : 'prefetch'));
    expect(fetch).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(packets.map(p => p.length)).toEqual([5, 6]);
    const first = acquireReaderImage(origin + '/api/manga/truyenqq/image/book-123/1/1', 'visible');
    expect(fetch).toHaveBeenCalledTimes(2);
    await first.promise;
    finish.forEach(done => done());
    await Promise.all(goods.map(g => g.promise));
    expect(fetch).toHaveBeenCalledTimes(2);
    [...goods, first].forEach(r => r.release());
  } finally { grouped.mockRestore(); eligible.mockRestore(); }
});

it('fits 24 visible covers into five transfers instead of splitting the third packet into single reads', async () => {
  vi.stubGlobal('innerWidth', 390);
  const eligible = vi.spyOn(transport, 'batchCard').mockImplementation(key => 'q:' + key.split('/').pop());
  const grouped = vi.spyOn(transport, 'fetchCachedCovers').mockImplementation(async jobs => {
    jobs.forEach(job => job.resolve(image()));
  });
  try {
    const cards = Array.from({ length: 24 }, (_, i) => acquireCover(cover(i), 'visible'));
    await Promise.all(cards.map(card => card.promise));
    expect(grouped.mock.calls.map(([jobs]) => jobs.length)).toEqual([6, 6, 6, 5]);
    expect(fetch).toHaveBeenCalledTimes(1);
    cards.forEach(card => card.release());
  } finally { grouped.mockRestore(); eligible.mockRestore(); }
});

it('moves the next pages ahead of skipped pages without creating downloads', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const pages = Array.from({ length: 9 }, (_, index) => acquireReaderImage(cover(index), index < 7 ? 'near' : 'prefetch'));
  prioritizeReaderImages([cover(7), cover(8), cover(99)]);
  expect(fetch).toHaveBeenCalledTimes(4);
  pages[0].promote('visible');
  pages[1].promote('visible');
  expect(vi.mocked(fetch).mock.calls.slice(4).map(call => call[0])).toEqual([cover(7), cover(8)]);
  vi.mocked(fetch).mockImplementation(async () => image());
  finish.forEach(done => done());
  await Promise.all(pages.map(page => page.promise));
  expect(fetch).toHaveBeenCalledTimes(9);
  pages.forEach(page => page.release());
});

it('starts the next queued page as soon as a preload becomes visible, within both caps', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const pages = Array.from({ length: 6 }, (_, index) => acquireReaderImage(cover(index), 'prefetch'));
  expect(fetch).toHaveBeenCalledTimes(4);
  pages[0].promote('visible');
  expect(fetch).toHaveBeenCalledTimes(5);
  pages[0].promote('visible');
  expect(fetch).toHaveBeenCalledTimes(5);
  pages[1].promote('visible');
  expect(fetch).toHaveBeenCalledTimes(6);
  finish.forEach(done => done());
  await Promise.all(pages.map(page => page.promise));
  pages.forEach(page => page.release());
});

it('leaves download slots available for visible covers while warming another page', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const prefetches = Array.from({ length: 6 }, (_, n) => acquireCover(cover(n), 'prefetch'));
  expect(fetch).toHaveBeenCalledTimes(4);
  const visible = acquireCover(cover(100), 'visible');
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(vi.mocked(fetch).mock.calls[4][0]).toBe(cover(100));
  expect(vi.mocked(fetch).mock.calls[4][1]).toMatchObject({ priority: 'high' });
  const results = Promise.allSettled([...prefetches, visible].map(job => job.promise));
  prefetches.forEach(job => job.release());
  finish.forEach(done => done());
  await results;
  visible.release();
});

it('warms all six adjacent-page covers while keeping at most four background downloads active', async () => {
  let active = 0, peak = 0;
  vi.mocked(fetch).mockImplementation(async () => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
    return image();
  });
  const urls = Array.from({ length: 42 }, (_, index) => cover(index));
  const release = warmCovers(urls);
  expect(fetch).toHaveBeenCalledTimes(4);
  await vi.waitFor(() => expect(urls.slice(0, 6).every(url => cachedCover(url))).toBe(true));
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(peak).toBeLessThanOrEqual(4);
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(urls.slice(0, 6));
  release();
});

it('cancels unused warmed covers without starting the remaining two queued downloads', async () => {
  let aborts = 0;
  vi.mocked(fetch).mockImplementation((_, options) => new Promise((resolve, reject) => {
    options?.signal?.addEventListener('abort', () => {
      aborts++;
      reject(new DOMException('cancelled', 'AbortError'));
    });
  }));
  const release = warmCovers(Array.from({ length: 42 }, (_, index) => cover(index)));
  expect(fetch).toHaveBeenCalledTimes(4);
  release();
  await vi.waitFor(() => expect(aborts).toBe(4));
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('promotes a queued speculative cover when that image becomes visible', async () => {
  const finish: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(image())); }));
  const prefetches = Array.from({ length: 6 }, (_, n) => acquireCover(cover(n), 'prefetch'));
  const visible = acquireCover(cover(5), 'visible');
  expect(vi.mocked(fetch).mock.calls[4][0]).toBe(cover(5));
  const results = Promise.allSettled([...prefetches, visible].map(job => job.promise));
  prefetches.forEach(job => job.release());
  finish.forEach(done => done());
  await results;
  visible.release();
  expect(vi.mocked(fetch).mock.calls.filter(call => call[0] === cover(5))).toHaveLength(1);
});

it('expires old covers instead of keeping stale bytes indefinitely', async () => {
  vi.useFakeTimers();
  const a = acquireCover(cover(1)); const first = await a.promise; a.release();
  vi.advanceTimersByTime(120_001);
  expect(cachedCover(cover(1))).toBeUndefined();
  const b = acquireCover(cover(1)); expect(await b.promise).not.toBe(first); b.release();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps an existing cover through a long chapter and the return to detail without another download', async () => {
  vi.useFakeTimers();
  const detail = acquireCover(cover(1));
  const original = await detail.promise;
  detail.release();
  const leaveReader = retainCachedCover(cover(1));
  await Promise.resolve();
  vi.advanceTimersByTime(10 * 60_000);
  expect(cachedCover(cover(1))).toBe(original);
  leaveReader();
  const returned = acquireCover(cover(1));
  expect(await returned.promise).toBe(original);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(original);
  returned.release();
  await Promise.resolve();
  expect(cachedCover(cover(1))).toBeUndefined();
});

it('never fetches a missing reader cover and clears retained bytes immediately on access loss', async () => {
  const missing = retainCachedCover(cover(1));
  expect(fetch).not.toHaveBeenCalled(); missing();
  const detail = acquireCover(cover(2)); const original = await detail.promise;
  const leaveReader = retainCachedCover(cover(2)); detail.release();
  clearCoverCache();
  expect(cachedCover(cover(2))).toBeUndefined();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(original);
  leaveReader(); await Promise.resolve();
  expect(cachedCover(cover(2))).toBeUndefined();
});

it('discards image bytes that the browser cannot decode', async () => {
  const a = acquireCover(cover(1)); const first = await a.promise;
  invalidateCover(cover(1)); a.release();
  expect(cachedCover(cover(1))).toBeUndefined();
  const b = acquireCover(cover(1)); expect(await b.promise).not.toBe(first); b.release();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('evicts older unused covers to keep the retained byte cache bounded', async () => {
  vi.mocked(fetch).mockImplementation(async () => new Response(new Uint8Array(5 * 1024 * 1024), { headers: { 'content-type': 'image/jpeg' } }));
  for (let n = 0; n < 6; n++) {
    const entry = acquireCover(cover(n)); await entry.promise; entry.release();
  }
  expect(cachedCover(cover(0))).toBeUndefined();
  expect(cachedCover(cover(5))).toBeDefined();
  expect(URL.revokeObjectURL).toHaveBeenCalled();
});
