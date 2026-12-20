import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCover, clearCoverCache } from '@/lib/coverCache';

import OptimizedImage from '@/components/ui/OptimizedImage';
import { ImageFailureContext } from './ImageFailureContext';

describe('OptimizedImage slow cover recovery', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('reports exhausted remote covers without reporting a primary failure that recovers', () => {
    const unavailable = vi.fn();
    const primary = 'https://uploads.mangadex.org/covers/test/outage.jpg';
    const fallback = 'https://api.example.com/api/manga/mangadex-cover/test';
    render(<ImageFailureContext.Provider value={unavailable}>
      <OptimizedImage src={primary} fallbackSrc={fallback} alt="Outage" priority />
    </ImageFailureContext.Provider>);
    const image = screen.getByRole('img', { name: 'Outage' });
    fireEvent.error(image);
    expect(image).toHaveAttribute('src', fallback);
    expect(unavailable).not.toHaveBeenCalled();
    fireEvent.error(image);
    expect(unavailable).toHaveBeenCalledWith(primary);
    expect(image.getAttribute('src')).toMatch(/\/no-cover(?:-dark)?\.svg$/);
    // A failed local placeholder must not restart the failed remote fallback.
    fireEvent.error(image);
    expect(unavailable).toHaveBeenCalledTimes(1);
  });

  it('reports a stalled remote fallback to its page', () => {
    vi.useFakeTimers();
    const unavailable = vi.fn();
    render(<ImageFailureContext.Provider value={unavailable}>
      <OptimizedImage src="https://uploads.mangadex.org/covers/stalled.jpg"
        fallbackSrc="https://api.example.com/stalled.jpg" fallbackDelayMs={1000} alt="Stalled" priority />
    </ImageFailureContext.Provider>);
    act(() => vi.advanceTimersByTime(1000));
    expect(unavailable).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(12000));
    expect(unavailable).toHaveBeenCalledTimes(1);
  });

  it('reports a stalled cover before switching directly to a local placeholder', () => {
    vi.useFakeTimers();
    const unavailable = vi.fn();
    render(<ImageFailureContext.Provider value={unavailable}>
      <OptimizedImage src="https://uploads.mangadex.org/covers/local-fallback.jpg"
        fallbackSrc="/no-cover.svg" fallbackDelayMs={1000} alt="Local fallback" priority />
    </ImageFailureContext.Provider>);
    act(() => vi.advanceTimersByTime(1000));
    expect(unavailable).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('img', { name: 'Local fallback' }).getAttribute('src')).toMatch(/\/no-cover(?:-dark)?\.svg$/);
  });

  it('waits before using the proxy and does not leave a stalled proxy skeleton forever', () => {
    vi.useFakeTimers();
    render(
      <OptimizedImage
        src="https://img.otruyenapi.com/uploads/comics/slow-cover.jpg"
        fallbackSrc="https://api.example.com/api/images/img?url=slow-cover"
        fallbackDelayMs={10_000}
        alt="Slow OTruyen cover"
        priority
      />,
    );

    const image = screen.getByRole('img', { name: 'Slow OTruyen cover' });
    expect(image).toHaveAttribute('src', 'https://img.otruyenapi.com/uploads/comics/slow-cover.jpg');

    act(() => vi.advanceTimersByTime(9_999));
    expect(image).toHaveAttribute('src', 'https://img.otruyenapi.com/uploads/comics/slow-cover.jpg');

    act(() => vi.advanceTimersByTime(1));
    expect(image).toHaveAttribute('src', 'https://api.example.com/api/images/img?url=slow-cover');

    act(() => vi.advanceTimersByTime(12_000));
    expect(image.getAttribute('src')).toMatch(/\/no-cover(?:-dark)?\.svg$/);
  });
});

describe('managed MangaDex cover recovery', () => {
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  const source = `${api}/api/manga/mangadex-cover/recovery-test`;
  const response = () => new Response(new Blob(['image'], { type: 'image/jpeg' }),
    { headers: { 'content-type': 'image/jpeg' } });
  beforeEach(() => {
    vi.useFakeTimers();
    let sequence = 0;
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => `blob:cover-${++sequence}`);
      static revokeObjectURL = vi.fn();
    });
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(async () => {
    cleanup();
    clearCoverCache();
    await Promise.resolve();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('renders a warmed blob before the first observer notification without another fetch', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.mocked(fetch).mockResolvedValue(response());
    const resource = acquireCover(source, 'prefetch');
    const url = await resource.promise;
    resource.release();
    render(<OptimizedImage src={source} alt="Already warm" />);
    const image = screen.getByRole('img');
    expect(image).toHaveAttribute('src', url);
    expect(image).toHaveAttribute('loading', 'eager');
    await act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('dispatches on-screen thumbnails ahead of those inside only the lazy margin', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: unknown[]) => void) {}
      observe(target: Element) {
        const top = target === target.parentElement?.firstElementChild ? 40 : window.innerHeight + 40;
        this.callback([{ target, isIntersecting: true, boundingClientRect: { top, bottom: top + 100, left: 10, right: 110 } }]);
      }
      unobserve() {}
      disconnect() {}
    });
    vi.mocked(fetch).mockImplementation(async () => response());
    render(<><OptimizedImage src={source + '-onscreen'} alt="Visible" />
      <OptimizedImage src={source + '-outside'} alt="Below" /></>);
    await act(async () => {});
    expect(vi.mocked(fetch).mock.calls.map(call => call[1]?.priority)).toEqual(['high', 'low']);
  });

  it('shares one lookahead observer per grid and releases all targets when leaving', () => {
    const observe = vi.fn(), unobserve = vi.fn(), disconnect = vi.fn();
    const margins: string[] = [];
    vi.stubGlobal('innerWidth', 1440);
    vi.stubGlobal('innerHeight', 900);
    vi.stubGlobal('navigator', { hardwareConcurrency: 6 });
    vi.stubGlobal('IntersectionObserver', class {
      constructor(_callback: unknown, options?: IntersectionObserverInit) { margins.push(options?.rootMargin || ''); }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    });
    const view = render(<>{Array.from({ length: 80 }, (_, i) =>
      <OptimizedImage key={i} src={'https://cdn.example/library/' + i + '.webp'} alt={'History ' + i} />)}</>);
    expect(margins).toEqual(['400px 400px 900px 400px']);
    expect(observe).toHaveBeenCalledTimes(80);
    view.unmount();
    expect(unobserve).toHaveBeenCalledTimes(79);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('starts native mobile card covers one screen early without a second fetch or remount on scroll', () => {
    vi.stubGlobal('innerHeight', 844);
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('navigator', { hardwareConcurrency: 6 });
    let scroll!: (top: number) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: unknown[]) => void, private options?: IntersectionObserverInit) {}
      observe(target: Element) {
        expect(this.options?.rootMargin).toBe('320px 320px 1266px 320px');
        scroll = top => this.callback([{ target, isIntersecting: true,
          boundingClientRect: { top, bottom: top + 220, left: 0, right: 150 } }]);
        scroll(1450);
      }
      disconnect() {}
    });
    const url = 'https://cdn.example.com/dcn/mobile-card.webp';
    render(<OptimizedImage src={url} rootMargin="320px" alt="Mobile native" />);
    const image = screen.getByRole('img', { name: 'Mobile native' });
    expect(image).toHaveAttribute('src', url);
    expect(image).toHaveAttribute('loading', 'eager');
    act(() => scroll(250));
    expect(screen.getByRole('img', { name: 'Mobile native' })).toBe(image);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('limits the expanded mobile lookahead to four background slots, reserving space for the current row', async () => {
    vi.stubGlobal('innerHeight', 844);
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('navigator', { hardwareConcurrency: 6, connection: { effectiveType: '4g' } });
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: unknown[]) => void, private options?: IntersectionObserverInit) {}
      observe(target: Element) {
        if (!this.options?.rootMargin) return;
        expect(this.options.rootMargin).toBe('320px 320px 1266px 320px');
        this.callback([{ target, isIntersecting: true, boundingClientRect: { top: 1450, bottom: 1650, left: 0, right: 130 } }]);
      }
      disconnect() {}
      unobserve() {}
    });
    const finish: Array<() => void> = [];
    vi.mocked(fetch).mockImplementation(() => new Promise(resolve => finish.push(() => resolve(response()))));
    render(<>{Array.from({ length: 8 }, (_, index) =>
      <OptimizedImage rootMargin="320px" key={index} src={source + '-mobile-' + index} alt={'Ahead ' + index} />)}</>);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(vi.mocked(fetch).mock.calls.every(call => call[1]?.priority === 'low')).toBe(true);
    render(<OptimizedImage priority rootMargin="320px" src={source + '-first'} alt="First" />);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(vi.mocked(fetch).mock.calls[4][1]?.priority).toBe('high');
    await act(async () => finish.splice(0).forEach(done => done()));
    await act(async () => finish.splice(0).forEach(done => done()));
  });

  it('adopts a pending second row before intersection and does not restart it on page change', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    let finish!: () => void;
    vi.mocked(fetch).mockImplementation(() => new Promise(resolve => { finish = () => resolve(response()); }));
    const job = acquireCover(source + '-row2', 'prefetch');
    render(<OptimizedImage src={source + '-row2'} alt="Second row" />);
    job.release();
    await act(async () => { await Promise.resolve(); finish(); await job.promise; });
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-1');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('skips unsent covers left far behind and downloads them once on return', async () => {
    let near!: (target: Element, isIntersecting: boolean) => void;
    const cards: Element[] = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: unknown[]) => void, private options?: IntersectionObserverInit) {}
      observe(target: Element) {
        if (!this.options?.rootMargin) return;
        cards.push(target);
        near = (target, isIntersecting) => this.callback([{ target, isIntersecting }]);
        near(target, true);
      }
      unobserve() {}
      disconnect() {}
    });
    const finish: Array<() => void> = [];
    vi.mocked(fetch).mockImplementation(() => new Promise(resolve => finish.push(() => resolve(response()))));
    render(<>{Array.from({ length: 6 }, (_, i) =>
      <OptimizedImage key={i} src={source + i} alt={'Cover ' + i} />)}</>);
    expect(fetch).toHaveBeenCalledTimes(4);
    act(() => { near(cards[0], false); near(cards[4], false); });
    vi.mocked(fetch).mockImplementation(async () => response());
    await act(async () => finish.forEach(done => done()));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([0,1,2,3,5].map(i => source + i));
    await act(async () => { near(cards[0], true); near(cards[4], true); });
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(vi.mocked(fetch).mock.calls[5][0]).toBe(source + '4');
    expect(screen.getByRole('img', { name: 'Cover 4' })).toHaveAttribute('src', 'blob:cover-6');
  });

  it('gives the next open slot to a visible cover ahead of offscreen cards', async () => {
    let enter!: (target: Element) => void;
    const targets: Element[] = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: unknown[]) => void, private options?: IntersectionObserverInit) {}
      observe(target: Element) {
        if (this.options?.rootMargin) this.callback([{ target, isIntersecting: true }]);
        else {
          targets.push(target);
          enter = element => this.callback([{ target: element, isIntersecting: true }]);
        }
      }
      unobserve() {}
      disconnect() {}
    });
    const finish: Array<() => void> = [];
    vi.mocked(fetch).mockImplementation(() => new Promise(resolve => finish.push(() => resolve(response()))));
    render(<>{Array.from({ length: 12 }, (_, index) =>
      <OptimizedImage key={index} src={source + index} alt={'Cover ' + index} />)}</>);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(targets).toHaveLength(12);
    enter(targets[11]);
    expect(vi.mocked(fetch).mock.calls[4]).toEqual([source + '11', expect.objectContaining({ priority: 'high' })]);
    vi.mocked(fetch).mockImplementation(async () => response());
    await act(async () => finish.forEach(done => done()));
    expect(fetch).toHaveBeenCalledTimes(12);
  });

  it('keeps a pending saved-cover download when metadata only updates its fallback', async () => {
    let complete!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const { rerender } = render(<OptimizedImage src={source} fallbackSrc="/no-cover.svg" alt="Saved cover" priority />);
    await act(async () => {});
    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
    rerender(<OptimizedImage src={source} fallbackSrc={`${api}/api/images/img?url=fresh-cover`} alt="Saved cover" priority />);
    await act(async () => {});
    expect(signal?.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => complete(response()));
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-1');
  });

  it('uses the latest fallback if the existing download fails after metadata arrives', async () => {
    let fail!: (error: Error) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce(response());
    const { rerender } = render(<OptimizedImage src={source} fallbackSrc="/no-cover.svg" alt="Saved recovery" priority />);
    await act(async () => {});
    const fallback = `${api}/api/images/img?url=latest-cover`;
    rerender(<OptimizedImage src={source} fallbackSrc={fallback} alt="Saved recovery" priority />);
    await act(async () => fail(new Error('Old cover unavailable')));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls[1][0]).toBe(fallback);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-1');
  });

  it('keeps a fallback download in flight when metadata changes the recovery URL', async () => {
    let complete!: (value: Response) => void;
    vi.mocked(fetch).mockRejectedValueOnce(new Error('Expired filename'))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const fallback = `${api}/api/images/img?url=old-recovery`;
    const { rerender } = render(<OptimizedImage src={source} fallbackSrc={fallback} alt="Fallback kept" priority />);
    await act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(2);
    const signal = vi.mocked(fetch).mock.calls[1][1]?.signal;
    rerender(<OptimizedImage src={source} fallbackSrc={`${api}/api/images/img?url=new-recovery`} alt="Fallback kept" priority />);
    await act(async () => {});
    expect(signal?.aborted).toBe(false);
    await act(async () => complete(response()));
    fireEvent.load(screen.getByRole('img'));
    expect(document.querySelector('.animate-pulse')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('honors source cooldowns even after the local placeholder loads and the tab resumes', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '30' } }))
      .mockResolvedValueOnce(response());
    render(<OptimizedImage src={source} fallbackSrc={`${api}/api/images/img?url=same-source`} alt="Cooldown" priority />);
    await act(async () => {});
    fireEvent.load(screen.getByRole('img'));
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    fireEvent(window, new Event('online'));
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => vi.advanceTimersByTimeAsync(9_999));
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-1');
  });

  it.each(['qq', 'md'])('keeps the %s card visible during the full-size detail download', async kind => {
    const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
    const md = api + '/api/images/img?url=' + encodeURIComponent('https://uploads.mangadex.org/covers/' + id + '/art.jpg.');
    const full = kind === 'md' ? md + '512.jpg' : api + '/api/manga/truyenqq/cover/book-992';
    const small = kind === 'md' ? md + '256.jpg' : full + '?size=256';
    let finish!: (value: Response) => void;
    vi.mocked(fetch).mockResolvedValueOnce(response()).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const card = acquireCover(small);
    const blob = await card.promise;
    card.release();
    const view = render(<OptimizedImage src={full} alt="Detail" priority />);
    expect(view.container.querySelector('img[aria-hidden]')).toHaveAttribute('src', blob);
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => finish(response()));
    fireEvent.load(screen.getByAltText('Detail'));
    expect(screen.getByAltText('Detail')).not.toHaveAttribute('src', blob);
    expect(view.container.querySelector('img[aria-hidden]')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['resume', 'early check'])('reveals a decoded blob after a missed load event without another download (%s)', async how => {
    vi.mocked(fetch).mockResolvedValue(response());
    render(<OptimizedImage src={source} alt="Decoded" priority />);
    await act(async () => {});
    const image = screen.getByRole('img');
    Object.defineProperties(image, { complete: { configurable: true, value: true }, naturalWidth: { configurable: true, value: 256 } });
    if (how === 'resume') fireEvent(document, new Event('visibilitychange'));
    else await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(document.querySelector('.animate-pulse')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('automatically recovers a stalled blob decode, without abandoning a queued network request', async () => {
    vi.mocked(fetch).mockImplementation(async () => response());
    render(<OptimizedImage src={source} alt="Stalled decode" priority />);
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:cover-1');
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.load(screen.getByRole('img'));
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-2');
    expect(document.querySelector('.animate-pulse')).toBeNull();
  });

  it('lets a slow recovery download finish instead of rotating sources and aborting it', async () => {
    let complete!: (value: Response) => void;
    vi.mocked(fetch).mockRejectedValueOnce(new Error('Temporary CDN error'))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    render(<OptimizedImage src={source} alt="Recovering" priority />);
    await act(async () => {});
    fireEvent.load(screen.getByRole('img'));
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetch).mock.calls[1][1]?.signal?.aborted).toBe(false);
    await act(async () => { complete(response()); });
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-1');
    fireEvent.load(screen.getByRole('img'));
    expect(document.querySelector('.animate-pulse')).toBeNull();
  });

  it('does not render an old revoked blob when retrying a decode failure', async () => {
    vi.mocked(fetch).mockImplementation(async () => response());
    render(<OptimizedImage src={source} alt="Decode" priority />);
    await act(async () => {});
    fireEvent.error(screen.getByRole('img'));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:cover-1');
    fireEvent.load(screen.getByRole('img'));
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-2');
  });

  it('recovers an exhausted placeholder after the CDN returns without navigating away', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('CDN outage'));
    render(<OptimizedImage src={source} maxRetries={0} alt="Outage recovery" priority />);
    await act(async () => {});
    fireEvent.load(screen.getByRole('img'));
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    fireEvent.load(screen.getByRole('img'));
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.mocked(fetch).mockImplementation(async () => response());
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:cover-1');
    fireEvent.load(screen.getByRole('img'));
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
