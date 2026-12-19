import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithTimeout } from './http';
import { imageOriginRoute, rememberImageOrigin } from './imageOrigin';
import { clearImageTiming, recordImageDownload } from './imageTiming';
const url = 'https://api.mangahub.art/api/images/img?url=https%3A%2F%2Fuploads.mangadex.org%2Fpage.jpg';
const backup = url.replace('api.mangahub.art', 'standby.mangahub.art');
const image = () => new Response('bytes', { headers: { 'Content-Type': 'image/jpeg' } });
const page = 'https://api.mangahub.art/api/manga/truyenqq/image/book-123/2/1';
const standbyPage = page.replace('api.mangahub.art', 'standby.mangahub.art');
function stalled(_url: string, options: RequestInit) {
  return new Promise<Response>((_, reject) => {
    options.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  });
}
afterEach(() => { rememberImageOrigin(false);vi.unstubAllGlobals();vi.useRealTimers(); });
it('healthy reading uses one original request and preserves image bytes and headers', async () => {
  const send=vi.fn().mockResolvedValue(image());vi.stubGlobal('fetch',send);
  const r=await fetchWithTimeout(url, {headers:{Authorization:'Bearer test'}},1000);
  expect(await r.text()).toBe('bytes');expect(send).toHaveBeenCalledTimes(1);expect(send.mock.calls[0][0]).toBe(url);
});
it('fails over one image read and shares a bounded preference with the following images', async () => {
  vi.useFakeTimers();
  const send=vi.fn().mockResolvedValueOnce(new Response('down',{status:502})).mockImplementation(async()=>image());vi.stubGlobal('fetch',send);
  expect(await (await fetchWithTimeout(url, {headers:{Authorization:'Bearer test'}})).text()).toBe('bytes');
  expect(send.mock.calls.map(x=>x[0])).toEqual([url,backup]);
  expect(new Headers(send.mock.calls[1][1].headers).get('Authorization')).toBe('Bearer test');
  await fetchWithTimeout(url, {});expect(send.mock.calls[2][0]).toBe(backup);
  await vi.advanceTimersByTimeAsync(60_001);await fetchWithTimeout(url,{});expect(send.mock.calls[3][0]).toBe(url);
});
it('recovers back to the primary when the standby connection fails, with at most one retry', async () => {
  rememberImageOrigin(true);
  const send=vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(image());vi.stubGlobal('fetch',send);
  await fetchWithTimeout(url,{});expect(send.mock.calls.map(x=>x[0])).toEqual([backup,url]);
  expect(imageOriginRoute(url)?.preferBackup).toBe(false);
});
it.each([401,402,403,404,429])('keeps authorization, missing image and rate limit status %s intact', async status=>{
  const send=vi.fn().mockResolvedValue(new Response('error',{status}));vi.stubGlobal('fetch',send);
  expect((await fetchWithTimeout(url,{})).status).toBe(status);expect(send).toHaveBeenCalledTimes(1);
});
it('moves an image off a deployment disabled by Vercel without adding a health probe', async()=>{
  const send=vi.fn().mockResolvedValueOnce(new Response('paused',{status:402,headers:{'X-Vercel-Error':'DEPLOYMENT_DISABLED'}}))
    .mockResolvedValueOnce(image());vi.stubGlobal('fetch',send);
  expect(await(await fetchWithTimeout(url,{})).text()).toBe('bytes');
  expect(send.mock.calls.map(x=>x[0])).toEqual([url,backup]);
  expect(imageOriginRoute(url)?.preferBackup).toBe(true);
});
it('on standby downloads directly from the local proxy and remembers primary recovery if it fails', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { location: new URL('https://standby.mangahub.art/chapter/qq--book-1--2') });
  await vi.advanceTimersByTimeAsync(60_001);
  const send = vi.fn().mockImplementation(async () => image()); vi.stubGlobal('fetch', send);
  await fetchWithTimeout(url, {});
  expect(send.mock.calls.map(call => call[0])).toEqual([backup]);
  send.mockReset().mockResolvedValueOnce(new Response('down', { status: 502 })).mockResolvedValueOnce(image());
  await fetchWithTimeout(url, {});
  expect(send.mock.calls.map(call => call[0])).toEqual([backup, url]);
  expect(imageOriginRoute(url)?.preferBackup).toBe(false);
});
it('leaves QQ source recovery on its original host and never retries writes or external URLs', async()=>{
  const send=vi.fn().mockImplementation(async()=>new Response('blocked',{status:503,headers:{'X-TruyenQQ-Error':'http-403'}}));vi.stubGlobal('fetch',send);
  await fetchWithTimeout(url,{});expect(send).toHaveBeenCalledTimes(1);
  for(const target of ['https://external.example/api/images/img','https://api.mangahub.art/api/manga/homepage','https://api.mangahub.art.evil.example/api/images/img']) expect(imageOriginRoute(target)).toBeNull();
  expect(imageOriginRoute(url,'POST')).toBeNull();expect(imageOriginRoute(url.replace('/api/images/img','/internal/origin-status'))).toBeNull();
});
it('does not retry an aborted request or repeat a failed alternate', async()=>{
  const controller=new AbortController();
  const send=vi.fn().mockImplementation(async()=>{controller.abort();throw new DOMException('Aborted','AbortError');});vi.stubGlobal('fetch',send);
  await expect(fetchWithTimeout(url,{signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});expect(send).toHaveBeenCalledTimes(1);
  send.mockReset().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(new Response('down',{status:502}));
  expect((await fetchWithTimeout(url,{})).status).toBe(502);expect(send).toHaveBeenCalledTimes(2);
});

it('does not replace an image host failure with a successful HTML challenge', async()=>{
 const send=vi.fn().mockResolvedValueOnce(new Response('down',{status:502})).mockResolvedValueOnce(new Response('<html>challenge</html>',{headers:{'Content-Type':'text/html'}}));
 vi.stubGlobal('fetch',send);
 expect((await fetchWithTimeout(url,{})).status).toBe(502);expect(imageOriginRoute(url)?.preferBackup).toBe(false);
});


it('recovers a stalled image body at the alternate origin within the same total deadline', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementationOnce(async (_url, options) => new Response(new ReadableStream({
    start(stream) { options.signal.addEventListener('abort', () => stream.error(new DOMException('Aborted','AbortError'))); },
  }), { headers: { 'Content-Type':'image/jpeg' } })).mockResolvedValueOnce(image());
  vi.stubGlobal('fetch',send);
  const pending = fetchWithTimeout(url, {}, 25_000);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await(await pending).text()).toBe('bytes');
  expect(send.mock.calls.map(x=>x[0])).toEqual([url,backup]);
  expect(imageOriginRoute(url)?.preferBackup).toBe(true);
});

it('never retries an authorization response whose body stalls', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementation(async (_url, options) => new Response(new ReadableStream({
    start(stream) { options.signal.addEventListener('abort', () => stream.error(new DOMException('Aborted','AbortError'))); },
  }), { status:403 }));
  vi.stubGlobal('fetch',send);
  const pending = expect(fetchWithTimeout(url, {}, 25_000)).rejects.toMatchObject({name:'AbortError'});
  await vi.advanceTimersByTimeAsync(6_000);await pending;
  expect(send).toHaveBeenCalledTimes(1);
});

it('finishes a slow but progressing image without restarting it at another origin', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementation(async (_url, options) => new Response(new ReadableStream({
    start(stream) {
      let chunks = 0;
      const timer = setInterval(() => {
        stream.enqueue(new TextEncoder().encode('part'));
        if (++chunks === 4) { clearInterval(timer);stream.close(); }
      }, 5_000);
      options.signal.addEventListener('abort', () => { clearInterval(timer);stream.error(new DOMException('Aborted','AbortError')); });
    },
  }), { headers: { 'Content-Type':'image/jpeg' } }));
  vi.stubGlobal('fetch',send);
  const pending = fetchWithTimeout(url, {}, 25_000);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await(await pending).text()).toBe('partpartpartpart');
  expect(send).toHaveBeenCalledTimes(1);
  expect(imageOriginRoute(url)?.preferBackup).toBe(false);
});

it('keeps the total image deadline even when bytes continue arriving', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementation(async (_url, options) => new Response(new ReadableStream({
    start(stream) {
      const timer = setInterval(() => stream.enqueue(new Uint8Array([1])), 5_000);
      options.signal.addEventListener('abort', () => { clearInterval(timer);stream.error(new DOMException('Aborted','AbortError')); });
    },
  }), { headers: { 'Content-Type':'image/jpeg' } }));
  vi.stubGlobal('fetch',send);
  const pending = expect(fetchWithTimeout(url, {}, 25_000)).rejects.toMatchObject({name:'AbortError'});
  await vi.advanceTimersByTimeAsync(25_000);await pending;
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not restart a 3.4s mobile image on a measured slow path and still recovers a stalled one', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('innerWidth', 390);
  recordImageDownload('fixture', 0, 3200);
  const send = vi.fn().mockImplementationOnce(async (_url, options) => {
    await new Promise(resolve => setTimeout(resolve, 3400));
    if (options.signal.aborted) throw options.signal.reason;
    return image();
  }).mockImplementationOnce(stalled).mockImplementation(async () => image());
  vi.stubGlobal('fetch', send);
  try {
    const first = fetchWithTimeout(page, {priority:'high'});
    await vi.advanceTimersByTimeAsync(3400);
    expect((await first).ok).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    const second = fetchWithTimeout(url, {priority:'high'});
    await vi.advanceTimersByTimeAsync(4500);
    expect((await second).ok).toBe(true);
    expect(send.mock.calls.map(v => v[0])).toEqual([page,url,backup]);
  } finally { clearImageTiming(); }
});

it('keeps healthy mobile image requests on one connection during radio and TLS queueing', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { innerWidth: 390, location: new URL('https://mangahub.art') });
  vi.stubGlobal('navigator', { connection: { effectiveType: '4g', rtt: 600 } });
  const send = vi.fn().mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 2700));
    return image();
  });
  vi.stubGlobal('fetch', send);
  const requests = [fetchWithTimeout(url, { priority: 'high' }), fetchWithTimeout(page, { priority: 'high' })];
  await vi.advanceTimersByTimeAsync(2700);
  await Promise.all(requests);
  expect(send.mock.calls.map(call => call[0])).toEqual([url, page]);
  expect(send.mock.calls.every(call => !call[1].signal.aborted)).toBe(true);
});

it('recovers one of two stalled foreground images early and does not start parallel probes', async () => {
  vi.useFakeTimers();
  rememberImageOrigin(false);
  const send = vi.fn().mockImplementationOnce(stalled).mockImplementationOnce(stalled)
    .mockImplementation(async () => image());
  vi.stubGlobal('fetch', send);
  const first = fetchWithTimeout(url, { priority: 'high' });
  const second = fetchWithTimeout(page, { priority: 'high' });
  await vi.advanceTimersByTimeAsync(1799);
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await (await first).text()).toBe('bytes');
  expect(send.mock.calls.map(call => call[0])).toEqual([url, page, backup]);
  await vi.advanceTimersByTimeAsync(1200);
  expect(await (await second).text()).toBe('bytes');
  expect(send.mock.calls.map(call => call[0])).toEqual([url, page, backup, standbyPage]);
});

it('does not abandon a single slow visible image when its neighbor has already started downloading', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 2200));
    return image();
  }).mockImplementation(async () => image());
  vi.stubGlobal('fetch', send);
  const first = fetchWithTimeout(url, { priority: 'high' });
  await fetchWithTimeout(page, { priority: 'high' });
  await vi.advanceTimersByTimeAsync(2200);
  expect(await (await first).text()).toBe('bytes');
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][1].signal.aborted).toBe(false);
});

it('keeps two queued reads on a host that is still delivering other images', async () => {
  vi.useFakeTimers();
  rememberImageOrigin(false);
  const send = vi.fn().mockImplementation(async (target, options) => {
    await new Promise(resolve => setTimeout(resolve, target === url ? 1250 : 2200));
    if (options.signal.aborted) throw options.signal.reason;
    return image();
  });
  vi.stubGlobal('fetch', send);
  const reads = [page, page.replace('/2/1', '/2/2'), url].map(target =>
    fetchWithTimeout(target, {priority:'high'}));
  await vi.advanceTimersByTimeAsync(2300);
  expect((await Promise.all(reads)).every(result => result.ok)).toBe(true);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls.every(([, opts]) => !opts.signal.aborted)).toBe(true);
  expect(imageOriginRoute(page)?.preferBackup).toBe(false);
});

it('shares the early recovery slot between visible MangaDex and QQ images', async () => {
  vi.useFakeTimers();
  rememberImageOrigin(false);
  const send = vi.fn().mockImplementationOnce(stalled).mockImplementationOnce(stalled)
    .mockImplementation(async () => image());
  vi.stubGlobal('fetch', send);
  const visible = fetchWithTimeout(url, { priority: 'high' });
  const background = fetchWithTimeout(page, { priority: 'low' });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await (await visible).text()).toBe('bytes');
  expect(send.mock.calls.map(call => call[0])).toEqual([url, page, backup]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await (await background).text()).toBe('bytes');
  expect(send.mock.calls.map(call => call[0])).toEqual([url, page, backup, standbyPage]);
});

it('tries one early QQ recovery across simultaneous stalls and follows only after success', async () => {
  vi.useFakeTimers();
  rememberImageOrigin(false);
  let finish!: (value: Response) => void;
  const send = vi.fn().mockImplementationOnce(stalled).mockImplementationOnce(stalled)
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockImplementation(async () => image());
  vi.stubGlobal('fetch', send);
  const first = fetchWithTimeout(page, { priority: 'high' });
  const second = fetchWithTimeout(page + '2', {});
  await vi.advanceTimersByTimeAsync(2_999);
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_001);
  expect(send.mock.calls.map(call => call[0])).toEqual([page, page + '2', standbyPage]);
  expect(send.mock.calls[0][1].signal.aborted).toBe(true);
  expect(send.mock.calls[1][1].signal.aborted).toBe(false);
  finish(image());
  expect(await (await first).text()).toBe('bytes');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await (await second).text()).toBe('bytes');
  expect(send.mock.calls.map(call => call[0])).toEqual([page, page + '2', standbyPage, standbyPage + '2']);
  // Flush the storage event queued by the final successful route change.
  await vi.advanceTimersByTimeAsync(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps a slow QQ body on the same host even across reconnects', async () => {
  vi.useFakeTimers();
  const tab = Object.assign(new EventTarget(), { location: new URL('https://mangahub.art') });
  vi.stubGlobal('window', tab);
  const send = vi.fn(async () => new Response(new ReadableStream({
    start(stream) {
      setTimeout(() => { stream.enqueue(new Uint8Array([42])); stream.close(); }, 5_500);
    },
  }), { headers: { 'Content-Type': 'image/jpeg' } }));
  vi.stubGlobal('fetch', send);
  const pending = fetchWithTimeout(page, {});
  await vi.advanceTimersByTimeAsync(2_000);
  tab.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(3_500);
  expect(await (await pending).text()).toBe('*');
  expect(send).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
});

it('recovers once on reconnect, keeps the working route on reload, then expires it', async () => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  const tab = Object.assign(new EventTarget(), {
    location: new URL(standbyPage),
    sessionStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) },
  });
  vi.stubGlobal('window', tab);
  rememberImageOrigin(true);
  const send = vi.fn().mockImplementationOnce(stalled).mockResolvedValueOnce(image());
  vi.stubGlobal('fetch', send);
  const pending = fetchWithTimeout(page, {});
  await vi.advanceTimersByTimeAsync(1_200);
  tab.dispatchEvent(new Event('online'));
  expect(await (await pending).text()).toBe('bytes');
  expect(send.mock.calls.map(call => call[0])).toEqual([standbyPage, page]);
  expect([...storage.values()]).toEqual([String(Date.now() + 60_000)]);
  vi.resetModules();
  const reloaded = await import('./imageOrigin');
  expect(reloaded.imageOriginRoute(page)?.preferBackup).toBe(false);
  await vi.advanceTimersByTimeAsync(60_001);
  expect(reloaded.imageOriginRoute(page)?.preferBackup).toBe(true);
});

it.each([{ saveData: true }, { effectiveType: 'slow-2g' }])('keeps the normal deadline on constrained networks', async connection => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { connection });
  const send = vi.fn().mockImplementationOnce(stalled).mockResolvedValueOnce(image());
  vi.stubGlobal('fetch', send);
  const pending = fetchWithTimeout(page, {});
  await vi.advanceTimersByTimeAsync(5_999);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await (await pending).text()).toBe('bytes');
  expect(send).toHaveBeenCalledTimes(2);
});

it('reacts to Wi-Fi to cellular without an online event and ignores bandwidth changes', async () => {
  vi.useFakeTimers();
  rememberImageOrigin(false);
  const connection = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g' });
  vi.stubGlobal('navigator', { connection });
  const send = vi.fn().mockImplementationOnce(stalled).mockResolvedValueOnce(image());
  vi.stubGlobal('fetch', send);
  const pending = fetchWithTimeout(page, {});
  await vi.advanceTimersByTimeAsync(1_200);
  connection.effectiveType = '3g';
  connection.dispatchEvent(new Event('change'));
  expect(send.mock.calls[0][1].signal.aborted).toBe(false);
  connection.type = 'cellular';
  connection.dispatchEvent(new Event('change'));
  expect(await (await pending).text()).toBe('bytes');
  expect(send.mock.calls.map(call => call[0])).toEqual([page, standbyPage]);
});

it('does not remember empty alternate responses as a working image connection', async () => {
  rememberImageOrigin(false);
  const send = vi.fn().mockResolvedValueOnce(new Response('down', { status: 502 }))
    .mockResolvedValueOnce(new Response('', { headers: { 'Content-Type': 'image/jpeg' } }));
  vi.stubGlobal('fetch', send);
  expect((await fetchWithTimeout(page, {})).status).toBe(502);
  expect(imageOriginRoute(page)?.preferBackup).toBe(false);
});
