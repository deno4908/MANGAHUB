import { afterEach, expect, it, vi } from 'vitest';
import { clearImageTiming, imageHeaderWait, imageNetworkLead, recordImageDemand, recordImageDownload, recordImagePaint, recordNativePage, withImageTiming } from './imageTiming';
import { fetchWithTimeout } from './http';

afterEach(() => { clearImageTiming();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();vi.useRealTimers(); });

it('separates final header latency from body transfer even when the transport buffers the image', async () => {
  vi.useFakeTimers();
  vi.stubEnv('PROD',true);
  const url='https://api.mangahub.art/api/manga/truyenqq/image/test-12/1/1';
  const clock = vi.spyOn(performance,'now').mockReturnValue(100);
  vi.stubGlobal('fetch',vi.fn(async () => {
    clock.mockReturnValue(1500);
    return new Response(new ReadableStream({
      start(stream) {
        setTimeout(() => {
          clock.mockReturnValue(2000);stream.enqueue(new Uint8Array([1]));stream.close();
        },500);
      }
    }),{headers:{'Content-Type':'image/jpeg'}});
  }));
  const pending=fetchWithTimeout(url, {});
  await vi.advanceTimersByTimeAsync(500);
  const response=await pending;
  expect(imageHeaderWait(response,100)).toBe(1400);
  recordImageDownload(url,20,1900,imageHeaderWait(response,100));
  recordImagePaint(url);
  expect(new URL(withImageTiming(url)).searchParams.get('mh_t')).toMatch(/^v2\.qp\.[md]\.20\.1900\.0\.1400$/);
  expect(fetch).toHaveBeenCalledOnce();
});

it('adjusts reader lookahead from direct MangaDex delivery without attaching source info or making requests', () => {
  const clock=vi.spyOn(performance,'now').mockReturnValue(4000);
  Object.defineProperty(performance,'getEntriesByName',{configurable:true,value:()=>[{duration:2750,responseEnd:3950}]});
  const page='https://a.mangadex.network/data-saver/hash/1.jpg';
  try {
    recordNativePage('https://other.example/data/hash/1.jpg');
    expect(imageNetworkLead()).toBe(0);
    recordNativePage(page);
    expect(imageNetworkLead()).toBe(8);
    expect(withImageTiming(page)).toBe(page);
    clearImageTiming();
    clock.mockReturnValue(40000);
    recordNativePage(page);
    expect(imageNetworkLead()).toBe(0);
  } finally { Reflect.deleteProperty(performance,'getEntriesByName'); }
});

it('adapts to rendered native library pages locally and ignores blob decode times', () => {
  const now = performance.now();
  const timing = vi.fn(() => [{ duration: 2800, responseEnd: now }]);
  Object.defineProperty(performance, 'getEntriesByName', { configurable: true, value: timing });
  try {
    recordNativePage('blob:local-asset', true);
    expect(timing).not.toHaveBeenCalled();
    recordNativePage('https://cdn.example/reader/page.png', true);
    expect(imageNetworkLead()).toBe(8);
    const next = 'https://example.com/api/images/img?url=cover';
    expect(withImageTiming(next)).toBe(next);
  } finally { Reflect.deleteProperty(performance, 'getEntriesByName'); }
});

it('carries only bounded numbers on an existing request and limits reports to once per 20 seconds', () => {
  vi.stubEnv('PROD', true);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const first = 'https://api.example/api/manga/truyenqq/image/private-title/1/1';
  const next = 'https://api.example/api/images/img?url=' + encodeURIComponent('https://uploads.mangadex.org/covers/id/cover.jpg');
  recordImageDownload(first, 3200, 2400);
  clock.mockReturnValue(8000);
  recordImageDemand(first);
  clock.mockReturnValue(8080);
  recordImagePaint(first);
  const sent = new URL(withImageTiming(next));
  expect(sent.searchParams.get('mh_t')).toMatch(/^v1.qp.[md].3200.2400.80$/);
  expect(sent.searchParams.get('url')).toBe('https://uploads.mangadex.org/covers/id/cover.jpg');
  expect(sent.searchParams.get('mh_t')).not.toContain('private-title');
  expect(withImageTiming(next)).toBe(next);
  recordImageDownload(first, 0, 6000);recordImagePaint(first);
  expect(withImageTiming(next)).toBe(next);
  clock.mockReturnValue(28080);
  expect(new URL(withImageTiming(next)).searchParams.get('mh_t')).toMatch(/^v1.qp.[md].0.6000.0$/);
  clearImageTiming();
  expect(withImageTiming(next)).toBe(next);
});

it('distinguishes cold page one from a slow link without reporting the title or chapter', () => {
  vi.stubEnv('PROD', true);
  vi.spyOn(performance,'now').mockReturnValue(1000);
  const url = 'https://api.mangahub.art/api/manga/truyenqq/image/private-123/22/1';
  recordImageDownload(url, 20, 3800, 3420, 'cfExtPri, app;dur=3210');
  expect(imageNetworkLead()).toBe(0);
  recordImagePaint(url);
  const stamp = new URL(withImageTiming('https://api.mangahub.art/api/images/img')).searchParams.get('mh_t');
  expect(stamp).toMatch(/^v3\.qf\.[md]\.20\.3800\.0\.3420\.3210$/);
  clearImageTiming();
  recordImageDownload(url, 0, 3800, 3420, 'app;dur=999999');
  expect(imageNetworkLead()).toBe(8);
  recordImagePaint(url);
  expect(new URL(withImageTiming(url)).searchParams.get('mh_t')).toMatch(/^v2\.qp\./);
});

it('adapts to measured network time and recovers when delivery improves', () => {
  recordImageDownload('page', 5000, 200);
  expect(imageNetworkLead()).toBe(0); // A queue wait is not a slow network.
  recordImageDownload('page', 0, 6000);
  expect(imageNetworkLead()).toBe(6);
  recordImageDownload('page', 0, 6000);
  expect(imageNetworkLead()).toBe(8);
  for (let i=0;i<20;i++) recordImageDownload('page', 0, 100);
  expect(imageNetworkLead()).toBe(0);
});
