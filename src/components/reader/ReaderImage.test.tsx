import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReaderImage from './ReaderImage';
import * as transport from '@/lib/imageTransport';
import { clearCoverCache, acquireReaderImage } from '@/lib/coverCache';

afterEach(() => {
  cleanup();
  clearCoverCache();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['https://cdn.example/library/2.webp', 'https://a.mangadex.network/data/hash/2.jpg'])(
  'mounts an imminent native page before observers fire and retains it without advancing history for %s', src => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    const onVisible = vi.fn();
    const props = { src, index: 1, alt: 'Upcoming', imageFit: 'width' as const, pageGap: 0, onVisible };
    const view = render(<ReaderImage {...props} ahead="near" />);
    const element = screen.getByRole('img');
    expect(element).toHaveAttribute('src', src);
    expect(element).toHaveAttribute('fetchpriority', 'high');
    expect(element).toHaveAttribute('referrerpolicy', 'no-referrer');
    view.rerender(<ReaderImage {...props} />);
    expect(screen.getByRole('img')).toBe(element);
    expect(onVisible).not.toHaveBeenCalled();
  },
);

it('loads a visible page immediately if Chrome delivers viewport entries before lookahead after a jump', () => {
  let enter!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: unknown[]) => void, private options?: IntersectionObserverInit) {}
    observe(target: Element) {
      if (this.options?.rootMargin === '0px') enter = () => this.callback([{ target, isIntersecting: true }]);
    }
    unobserve() {}
    disconnect() {}
  });
  const src = 'https://cdn.example/library/22.webp';
  render(<ReaderImage src={src} index={21} alt="Jump target" imageFit="width" pageGap={0} />);
  expect(screen.queryByRole('img')).toBeNull();
  act(() => enter());
  expect(screen.getByRole('img')).toHaveAttribute('src', src);
});

it('renders a preloaded page synchronously and does not issue a second image request', async () => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:warm-page');
    static revokeObjectURL = vi.fn();
  });
  const src = (import.meta.env.VITE_API_URL || 'http://localhost:8000') + '/api/manga/truyenqq/image/warm-123/1/2';
  const fetchPage = vi.spyOn(transport, 'fetchImageResponse').mockResolvedValue(
    new Response('image', { headers: { 'Content-Type': 'image/jpeg' } }));
  const warm = acquireReaderImage(src, 'near');
  await warm.promise;
  warm.release();
  render(<ReaderImage src={src} alt="Warm" index={1} imageFit="width" pageGap={0} priority />);
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:warm-page');
  await act(async () => {});
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it('uses an already recovered MangaDex page even when a new CDN host is healthy', async () => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:recovered-first');
    static revokeObjectURL = vi.fn();
  });
  const cdn = `https://cdn-one.mangadex.network/data-saver/${'a'.repeat(32)}/1-${'b'.repeat(64)}.jpg`;
  const proxy = (import.meta.env.VITE_API_URL || 'http://localhost:8000') + '/api/images/img?url=' + encodeURIComponent(cdn);
  const fetchPage = vi.spyOn(transport, 'fetchImageResponse').mockResolvedValue(
    new Response('image', { headers: { 'Content-Type': 'image/jpeg' } }));
  const page = acquireReaderImage(proxy, 'near');
  await page.promise;
  page.release();
  const next = cdn.replace('cdn-one', 'cdn-two');
  const reader = (src: string) => <ReaderImage src={src} index={0} imageFit="width" pageGap={0} alt="Page" priority />;
  const view = render(reader(next));
  expect(screen.getByAltText('Page')).toHaveAttribute('src', 'blob:recovered-first');
  const original = next.replace('data-saver', 'data');
  view.rerender(reader(original));
  expect(screen.getByAltText('Page')).toHaveAttribute('src', original);
  view.unmount();
  clearCoverCache();
  render(reader(next));
  expect(screen.getByAltText('Page')).toHaveAttribute('src', next);
  expect(fetchPage).toHaveBeenCalledOnce();
});

it('uses the proxy for subsequent MangaDex pages after the same CDN host fails', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:recovered-mangadex-page');
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(async () =>
    new Response('image', { headers: { 'Content-Type': 'image/jpeg' } }));
  const first = render(<ReaderImage src="https://offline-reader.mangadex.network/data/hash/1.jpg" alt="First CDN page" index={0} imageFit="width" pageGap={0} priority />);
  expect(request).not.toHaveBeenCalled();
  fireEvent.error(screen.getByRole('img', { name: 'First CDN page' }));
  first.unmount();
  render(<ReaderImage src="https://offline-reader.mangadex.network/data/hash/2.jpg" alt="Next CDN page" index={1} imageFit="width" pageGap={0} priority />);
  await act(async () => {});
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toContain('/api/images/img?url=');
  expect(screen.getByRole('img', { name: 'Next CDN page' })).toHaveAttribute('src', 'blob:recovered-mangadex-page');
});

it('reuses a prepared proxy immediately on a visible MangaDex failure and leaves its healthy neighbor untouched', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:already-downloaded');
    static revokeObjectURL = vi.fn();
  });
  const fetchPage = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(async () =>
    new Response('image', { headers:{ 'Content-Type':'image/jpeg' } }));
  const base = 'https://test-sibling.mangadex.network/data-saver/hash/';
  const proxy = (import.meta.env.VITE_API_URL || 'http://localhost:8000') + '/api/images/img?url=' + encodeURIComponent(base+'1.jpg');
  const saved = acquireReaderImage(proxy,'prefetch');
  await saved.promise;
  saved.release();
  const pages = (gap:number) => <>{[1,2].map(index => <ReaderImage key={index}
    src={base+index+'.jpg'} alt={'page'+index} index={index-1} imageFit="width" pageGap={gap} priority />)}</>;
  const view = render(pages(0));
  const neighbor = screen.getByAltText('page2');
  fireEvent.load(neighbor);
  fireEvent.error(screen.getByAltText('page1'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  view.rerender(pages(2));
  expect(screen.getByAltText('page1')).toHaveAttribute('src','blob:already-downloaded');
  expect(screen.getByAltText('page2')).toBe(neighbor);
  expect(neighbor).toHaveAttribute('src',base+'2.jpg');
  expect(fetchPage).toHaveBeenCalledOnce();
});

it('retries a protected QQ download and clears its cached private blob on access loss', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:reader-private-image');
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse').mockRejectedValueOnce(new Error('temporary source error'))
    .mockResolvedValue(new Response('image', { headers: { 'Content-Type': 'image/jpeg' } }));
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  const view = render(<ReaderImage src={`${api}/api/manga/truyenqq/image/book-123/1/2`} alt="Protected page" index={1} imageFit="width" pageGap={0} priority />);
  await act(async () => {});
  expect(screen.queryByRole('button')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:reader-private-image');
  fireEvent.load(screen.getByRole('img'));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  view.unmount();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  clearCoverCache();expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:reader-private-image');
});

it('silently retries transient decode/network errors and stops after a successful page', () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  render(<ReaderImage src="https://cdn.example/page.jpg" alt="Retrying page" index={1} imageFit="width" pageGap={0} priority />);
  fireEvent.error(screen.getByRole('img'));
  expect(screen.queryByRole('button')).toBeNull();
  act(() => vi.advanceTimersByTime(1000));
  expect(screen.getByRole('img').getAttribute('src')).toContain('retry=1');
  fireEvent.error(screen.getByRole('img'));
  act(() => vi.advanceTimersByTime(2000));
  fireEvent.load(screen.getByRole('img'));
  act(() => vi.advanceTimersByTime(90_000));
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByRole('img').getAttribute('src')).toContain('retry=2');
});

it('only offers manual retry after a bounded recovery window, and manual retry gets a fresh URL', () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  render(<ReaderImage src="https://cdn.example/outage.jpg" alt="Outage page" index={0} imageFit="width" pageGap={0} priority />);
  for (const delay of [1000, 2000, 4000, 8000]) {
    fireEvent.error(screen.getByRole('img'));act(() => vi.advanceTimersByTime(delay));
    expect(screen.queryByRole('button')).toBeNull();
  }
  fireEvent.error(screen.getByRole('img'));
  act(() => vi.advanceTimersByTime(14_999));
  expect(screen.queryByRole('button')).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('img').getAttribute('src')).toContain('retry=5');
  fireEvent.load(screen.getByRole('img'));
  expect(screen.queryByRole('button')).toBeNull();
});

it('recovers a failed page automatically when the network returns', () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  render(<ReaderImage src="https://cdn.example/offline.jpg" alt="Offline page" index={0} imageFit="width" pageGap={0} priority />);
  act(() => vi.advanceTimersByTime(60_000));
  expect(screen.getByRole('button')).toBeInTheDocument();
  act(() => window.dispatchEvent(new Event('online')));
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByRole('img').getAttribute('src')).toContain('retry=5');
});

it('recovers only one visible blank MangaDex page early, leaving a decoding page and preloads alone', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:visible-recovery');
    static revokeObjectURL = vi.fn();
  });
  const fetchPage = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(async () =>
    new Response('image', { headers:{ 'Content-Type':'image/jpeg' } }));
  const base = 'https://stuck-visible.mangadex.network/data-saver/hash/';
  render(<>{[1, 2, 3, 4].map(i => <ReaderImage key={i} src={base+i+'.jpg'} alt={'visible'+i}
    index={i-1} imageFit="width" pageGap={0} priority={i !== 1} ahead="near" />)}</>);
  const decoding = screen.getByAltText('visible2');
  Object.defineProperty(decoding, 'naturalWidth', { value: 720 });
  await act(async () => { await vi.advanceTimersByTimeAsync(3499); });
  expect(fetchPage).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(fetchPage).toHaveBeenCalledTimes(1);
  expect(fetchPage.mock.calls[0][0]).toContain(encodeURIComponent(base+'3.jpg'));
  expect(screen.getByAltText('visible3')).toHaveAttribute('src','blob:visible-recovery');
  expect(screen.getByAltText('visible2')).toBe(decoding);
  expect(screen.getByAltText('visible1')).toHaveAttribute('src',base+'1.jpg');
  expect(screen.getByAltText('visible4')).toHaveAttribute('src',base+'4.jpg');
});

it('lets the QQ proxy finish CDN fallback before retrying an image', () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const src = 'http://localhost:8000/api/manga/truyenqq/image/truyen-123/1/1';
  render(<ReaderImage src={src} alt="Trang QQ" index={0} imageFit="width" pageGap={0} priority />);
  const image = screen.getByRole('img', { name: 'Trang QQ' });
  act(() => vi.advanceTimersByTime(20_000));
  expect(image).toHaveAttribute('src', src);
  fireEvent.load(image);
  act(() => vi.advanceTimersByTime(10_000));
  expect(image).toHaveAttribute('src', src);
  expect(screen.queryByText('Không thể tải ảnh')).not.toBeInTheDocument();
});


it('adopts an in-flight preload once and keeps downloading through visibility changes', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:shared-reader-page');
    static revokeObjectURL = vi.fn();
  });
  let finish!: (response: Response) => void;
  const request = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  const src = `${api}/api/manga/truyenqq/image/book-123/1/3`;
  const preload = acquireReaderImage(src, 'prefetch');
  render(<ReaderImage src={src} alt="Shared page" index={2} imageFit="width" pageGap={0} priority />);
  await act(async () => {});
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false);
  await act(async () => {
    finish(new Response('page', { headers: { 'Content-Type': 'image/jpeg' } }));
    await preload.promise;
  });
  preload.release();
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:shared-reader-page');
  fireEvent.load(screen.getByRole('img'));
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['truyenqq', 'mangadex'])('releases decoded %s reader blobs for bounded eviction without replacing displayed images or refetching', async source => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  let sequence = 0;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => `blob:decoded-page-${++sequence}`);
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(async () => ({
    ok: true, headers: new Headers({ 'Content-Type': 'image/jpeg' }),
    blob: async () => ({ size: 4 * 1024 * 1024 }),
  }) as Response);
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  render(<>{Array.from({ length: 7 }, (_, index) => <ReaderImage key={index}
    src={source === 'truyenqq' ? `${api}/api/manga/truyenqq/image/long-book-123/1/${index + 1}`
      : `${api}/api/images/img?url=${encodeURIComponent(`https://reader.mangadex.network/data/hash/${index + 1}.jpg`)}`}
    alt={`Decoded page ${index + 1}`} index={index} imageFit="width" pageGap={0} priority />)}</>);
  await act(async () => {});
  const images = screen.getAllByRole('img');
  expect(images).toHaveLength(7);
  const originalSources = images.map(image => image.getAttribute('src'));
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  for (const image of images) fireEvent.load(image);
  await act(async () => {});
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  expect(images.map(image => image.getAttribute('src'))).toEqual(originalSources);
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(request).toHaveBeenCalledTimes(7);
  expect(screen.queryByRole('button')).toBeNull();
});

it.each(['online', 'visibilitychange'])('only resumes nearby failed images after %s, and automatically resumes a distant page when read again', async event => {
  vi.useFakeTimers();
  const observers: Array<{ callback: IntersectionObserverCallback }> = [];
  vi.stubGlobal('IntersectionObserver', class {
    observe() {} unobserve() {} disconnect() {}
    constructor(public callback: IntersectionObserverCallback) { observers.push(this); }
  });
  let farAway = true;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    const top = this.getAttribute('data-reader-page') === '1' && farAway ? 5000 : 0;
    return { x: 0, y: top, top, left: 0, right: 390, bottom: top + 600,
      width: 390, height: 600, toJSON: () => ({}) };
  });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:resumed-nearby-page');
    static revokeObjectURL = vi.fn();
  });
  let healthy = false;
  const request = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(async () => {
    if (!healthy) throw new Error('temporary source failure');
    return new Response('page', { headers: { 'Content-Type': 'image/jpeg' } });
  });
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  const view = render(<>{[0, 1].map(index => <ReaderImage key={index}
    src={`${api}/api/manga/truyenqq/image/resume-book-123/1/${index + 1}`}
    alt={`Resumed page ${index + 1}`} index={index} imageFit="width" pageGap={0} priority />)}</>);
  await act(async () => {});
  expect(request).toHaveBeenCalledTimes(2);
  const distant = view.container.querySelector('[data-reader-page="1"]')!;
  act(() => observers[1].callback([{ target: distant, isIntersecting: false }] as IntersectionObserverEntry[], {} as IntersectionObserver));
  healthy = true;
  await act(async () => (event === 'online' ? window : document).dispatchEvent(new Event(event)));
  expect(request).toHaveBeenCalledTimes(3);
  fireEvent.load(screen.getByRole('img', { name: 'Resumed page 1' }));
  expect(screen.queryByRole('img', { name: 'Resumed page 2' })).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(request).toHaveBeenCalledTimes(3);
  farAway = false;
  await act(async () => observers[1].callback([{ target: distant, isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver));
  expect(request).toHaveBeenCalledTimes(4);
  expect(screen.getByRole('img', { name: 'Resumed page 2' })).toHaveAttribute('src', 'blob:resumed-nearby-page');
});

it('preserves the original retry delay when a waiting image crosses the viewport edge', () => {
  vi.useFakeTimers();
  const observers: Array<{ callback: IntersectionObserverCallback }> = [];
  vi.stubGlobal('IntersectionObserver', class {
    observe() {} unobserve() {} disconnect() {}
    constructor(public callback: IntersectionObserverCallback) { observers.push(this); }
  });
  const view = render(<ReaderImage src="https://cdn.example/viewport-retry.jpg" alt="Viewport retry" index={0} imageFit="width" pageGap={0} priority />);
  const target = view.container.querySelector('[data-reader-page]')!;
  fireEvent.error(screen.getByRole('img'));
  act(() => vi.advanceTimersByTime(750));
  for (const isIntersecting of [false, true]) act(() => observers[1].callback(
    [{ target, isIntersecting }] as IntersectionObserverEntry[], {} as IntersectionObserver));
  act(() => vi.advanceTimersByTime(249));
  expect(screen.queryByRole('img')).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByRole('img')).toHaveAttribute('src', 'https://cdn.example/viewport-retry.jpg?retry=1');
});

it('waits out a shared QQ relay failure and then recovers once without premature API retries or reload', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:after-relay-cooldown');
    static revokeObjectURL = vi.fn();
  });
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  let relayCalls = 0;
  const request = vi.fn(async (url: string, options: RequestInit) => {
    if (url.includes('workers.dev')) return ++relayCalls === 1
      ? new Response('Temporary source failure', { status: 503 })
      : new Response('chapter_content', { headers: { 'X-TruyenQQ-Proof': 'fixture-proof' } });
    if (options.method === 'POST') return new Response('page', { headers: { 'Content-Type': 'image/jpeg' } });
    return new Response('{}', { status: 503, headers: { 'X-TruyenQQ-Error': 'http-403',
      'X-TruyenQQ-Source-Path': '/truyen-tranh/cooldown-book-123-chap-1', 'X-TruyenQQ-Recovery': '1' } });
  });
  vi.stubGlobal('fetch', request);
  render(<ReaderImage src={`${api}/api/manga/truyenqq/image/cooldown-book-123/1/1`}
    alt="Relay cooldown page" index={0} imageFit="width" pageGap={0} priority />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(relayCalls).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
  expect(request).toHaveBeenCalledTimes(2); // one authorized API read and one relay failure
  expect(screen.queryByRole('button')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(relayCalls).toBe(2);
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:after-relay-cooldown');
  fireEvent.load(screen.getByRole('img'));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(request).toHaveBeenCalledTimes(5); // two API reads, two relay attempts and one signed handoff
  expect(screen.queryByRole('button')).toBeNull();
});

it('honors a full QQ Retry-After window and still retries automatically when it expires', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:after-long-source-cooldown');
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse')
    .mockRejectedValueOnce(Object.assign(new Error('source cooldown'), { retryAfterMs: 60000 }))
    .mockResolvedValue(new Response('page', { headers: { 'Content-Type': 'image/jpeg' } }));
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  render(<ReaderImage src={`${api}/api/manga/truyenqq/image/cooldown-123/1/1`}
    alt="Long cooldown" index={0} imageFit="width" pageGap={0} priority />);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(59999); });
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:after-long-source-cooldown');
});

it('does not expire a healthy managed image while it is queued behind earlier downloads', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:queued-reader-page');
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse').mockImplementation((url, options) => {
    if (url.endsWith('/41')) return Promise.resolve(new Response('page', { headers: { 'Content-Type': 'image/jpeg' } }));
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
  });
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  const holds = Array.from({ length: 40 }, (_, n) => acquireReaderImage(`${api}/api/manga/truyenqq/image/queue-123/1/${n+1}`, 'visible'));
  const settled = Promise.allSettled(holds.map(hold => hold.promise));
  render(<ReaderImage src={`${api}/api/manga/truyenqq/image/queue-123/1/41`}
    alt="Queued page" index={40} imageFit="width" pageGap={0} priority />);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(60001); });
    expect(screen.queryByRole('button')).toBeNull();
    await act(async () => { holds.forEach(hold => hold.release()); await settled; });
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:queued-reader-page');
    expect(request.mock.calls.filter(([url]) => url.endsWith('/41'))).toHaveLength(1);
  } finally {
    holds.forEach(hold => hold.release()); await settled;
  }
});

it('retries a downloaded blob that never fires load or error instead of staying blank', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  let sequence = 0;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => `blob:decode-watchdog-${++sequence}`);
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(async () => new Response('page', { headers: { 'Content-Type': 'image/jpeg' } }));
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  render(<ReaderImage src={`${api}/api/manga/truyenqq/image/decode-123/1/1`}
    alt="Decode watchdog" index={0} imageFit="width" pageGap={0} priority />);
  await act(async () => {});
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:decode-watchdog-2');
  fireEvent.load(screen.getByRole('img'));
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(request).toHaveBeenCalledTimes(2);
});

it('reveals already decoded pixels after a missed load event without downloading again', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL=vi.fn(()=> 'blob:missed-load-event'); static revokeObjectURL=vi.fn();
  });
  const request=vi.spyOn(transport,'fetchImageResponse').mockResolvedValue(new Response('page',{headers:{'Content-Type':'image/jpeg'}}));
  const api=import.meta.env.VITE_API_URL || 'http://localhost:8000';
  render(<ReaderImage src={`${api}/api/manga/truyenqq/image/missed-load-123/1/1`}
    alt="Missed load" index={0} imageFit="width" pageGap={0} priority />);
  await act(async()=>{});
  const image=screen.getByRole('img');
  Object.defineProperties(image,{complete:{value:true},naturalWidth:{value:600},naturalHeight:{value:900}});
  await act(async()=>{await vi.advanceTimersByTimeAsync(250);});
  expect(image).not.toHaveClass('invisible');
  expect(request).toHaveBeenCalledTimes(1);
});

it('reveals slow first pages on a WebView missing both decode and load events', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  const request = vi.spyOn(transport, 'fetchImageResponse');
  const src = 'https://late.mangadex.network/data-saver/late-hash/1.jpg';
  render(<ReaderImage src={src} index={0} alt="Late first" imageFit="width" pageGap={0} priority />);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_300); });
  const img = screen.getByAltText('Late first');
  expect(img).toHaveClass('invisible');
  Object.defineProperties(img, { complete:{ value:true }, naturalWidth:{ value:480 }, naturalHeight:{ value:720 } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(img).not.toHaveClass('invisible');
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(screen.getByAltText('Late first')).toBe(img);
  expect(request).not.toHaveBeenCalled();
});

it.each([150, 2_100, 8_200, 17_850])('reveals a native page finishing after %i ms even when a WebView rejects decode and misses load', async latency => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  const request = vi.spyOn(transport, 'fetchImageResponse');
  const prototype = HTMLImageElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'decode');
  Object.defineProperty(prototype, 'decode', {
    configurable: true, value: () => Promise.reject(new Error('decode unavailable')),
  });
  try {
    const src = 'https://slow-webview.mangadex.network/data-saver/hash/1.jpg';
    render(<ReaderImage src={src} index={0} alt="WebView" imageFit="width" pageGap={0} priority />);
    const image = screen.getByAltText('WebView');
    // Slow but progressing image. The browser knows its dimensions already.
    Object.defineProperties(image, { complete:{ value:false, configurable:true }, naturalWidth:{ value:800 }, naturalHeight:{ value:1200 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(latency); });
    expect(image).toHaveClass('invisible');
    Object.defineProperty(image, 'complete', { value: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(latency === 150 ? 32 : 500); });
    expect(image).not.toHaveClass('invisible');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByAltText('WebView')).toBe(image);
    expect(request).not.toHaveBeenCalled();
  } finally {
    if (descriptor) Object.defineProperty(prototype, 'decode', descriptor);
    else Reflect.deleteProperty(prototype, 'decode');
  }
});

it('reveals the native first MangaDex page on decode and ignores the previous chapter finishing late', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  const decode = new Map<HTMLImageElement, () => void>();
  const old = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true, value(this: HTMLImageElement) {
      return new Promise<void>(resolve => decode.set(this, resolve));
    },
  });
  const request = vi.spyOn(transport, 'fetchImageResponse');
  const page = (hash: string) => <ReaderImage src={`https://fresh.mangadex.network/data-saver/${hash}/1.jpg`}
    index={0} alt="First" imageFit="width" pageGap={0} priority />;
  try {
    const view = render(page('old'));
    const first = screen.getByRole('img') as HTMLImageElement;
    view.rerender(page('new'));
    const current = screen.getByRole('img') as HTMLImageElement;
    for (const element of [first, current]) {
      Object.defineProperties(element, {complete: {value: true}, naturalWidth: {value: 640}, naturalHeight: {value: 960}});
    }
    await act(async () => decode.get(first)!());
    expect(current).toHaveClass('invisible');
    await act(async () => decode.get(current)!());
    expect(current).not.toHaveClass('invisible');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByRole('img')).toBe(current);
    expect(request).not.toHaveBeenCalled();
  } finally {
    if (old) Object.defineProperty(HTMLImageElement.prototype, 'decode', old);
    else Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
  }
});

it('resumes a paused failed page as soon as it reenters the near-view area, before it is visible', async () => {
  vi.useFakeTimers();
  const observers: Array<{ callback: IntersectionObserverCallback }> = [];
  vi.stubGlobal('IntersectionObserver', class {
    observe() {} unobserve() {} disconnect() {}
    constructor(public callback: IntersectionObserverCallback) { observers.push(this); }
  });
  let top = 0;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() =>
    ({ top, bottom: top + 600, height: 600 }) as DOMRect);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:near-view-recovered');
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse').mockRejectedValueOnce(new Error('temporary source failure'))
    .mockResolvedValue(new Response('page', { headers: { 'Content-Type': 'image/jpeg' } }));
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  const view = render(<ReaderImage src={`${api}/api/manga/truyenqq/image/near-123/1/1`}
    alt="Near-view recovery" index={0} imageFit="width" pageGap={0} priority />);
  await act(async () => {});
  const target = view.container.querySelector('[data-reader-page]')!;
  top = 5000;
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(request).toHaveBeenCalledTimes(1);
  top = 900; // Approaching, still below the viewport; visible state does not change.
  act(() => observers[2].callback([{ target, isIntersecting:true }] as IntersectionObserverEntry[], {} as IntersectionObserver));
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:near-view-recovered');
});

it('does not skip a QQ source cooldown when network or visibility events fire', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:cooldown-after-network');
    static revokeObjectURL = vi.fn();
  });
  const request = vi.spyOn(transport, 'fetchImageResponse')
    .mockRejectedValueOnce(Object.assign(new Error('source cooldown'), { retryAfterMs:30000 }))
    .mockResolvedValue(new Response('page', { headers: { 'Content-Type':'image/jpeg' } }));
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  render(<ReaderImage src={`${api}/api/manga/truyenqq/image/online-cooldown-123/1/1`}
    alt="Cooldown on reconnect" index={0} imageFit="width" pageGap={0} priority />);
  await act(async () => {});
  await act(async () => { window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); });
  await act(async () => { await vi.advanceTimersByTimeAsync(29999); });
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(request).toHaveBeenCalledTimes(2);
});
