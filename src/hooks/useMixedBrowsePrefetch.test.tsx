import { act, cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { mangaApi } from '@/lib/api';
import * as covers from '@/lib/coverCache';
import { mixedBrowseOptions, mixedFilters } from '@/lib/mixedBrowse';
import { useMixedBrowsePrefetch } from './useMixedBrowsePrefetch';
import { nativeCoverState, warmLibraryRow } from '@/lib/nativeCoverWarmup';

let client: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: false, effectiveType: '4g' } });
  Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: 8 });
  vi.spyOn(mangaApi, 'getMixedBrowse').mockResolvedValue({ data: { feed_snapshot: 'both-sources', items: [],
    params: { pagination: { currentPage: 1, totalItemsPerPage: 24, totalItems: 0 } } } });
});
afterEach(() => { cleanup(); client.clear(); vi.useRealTimers(); vi.restoreAllMocks(); });
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

it('prepares DCN page two when the directory count arrives and reuses it on tap', async () => {
  const hook = renderHook(({ pages }) => useMixedBrowsePrefetch(true, mixedFilters(), true, pages, 'owner', true),
    { wrapper, initialProps: { pages: [] as number[] } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
  hook.rerender({ pages: [2, 3] });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledWith(expect.objectContaining({ page: 2, libraryScope: 'damconuong' }));
  act(() => hook.result.current(2));
  await client.fetchQuery(mixedBrowseOptions(client, mixedFilters(), true, 2, 'owner', true));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
});

it('starts the adjacent DCN read while unrelated requests are pending and warms only trusted thumbnails', async () => {
  vi.spyOn(client, 'isFetching').mockReturnValue(2);
  const filters = mixedFilters();
  const key = mixedBrowseOptions(client, filters, true, 2, 'owner', true).queryKey;
  const cover = 'https://zs.wtcdn.xyz/aprtw/dcn/test/cover.webp';
  const images: HTMLImageElement[] = [];
  vi.stubGlobal('Image', class {
    constructor() { const img = document.createElement('img'); images.push(img); return img; }
  });
  try {
    client.setQueryData([...key], { currentPage: 2, items: [
      { source: 'damconuong', cover }, { source: 'damconuong', cover },
      { source: 'damconuong', cover: 'https://other.example/aprtw/dcn/test/cover.webp' },
      { source: 'uploaded', cover: cover + '?other' },
    ] });
    const hook = renderHook(() => useMixedBrowsePrefetch(true, filters, true, [2, 3], 'owner', true), { wrapper });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(images).toHaveLength(1);
    expect(images[0].src).toBe(cover);
    expect(images[0].referrerPolicy).toBe('no-referrer');
    expect(images[0].fetchPriority).toBe('low');
    hook.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(images[0].hasAttribute('src')).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

it('reuses page three while moving from page one to two even during a pending API call', async () => {
  let finish!: () => void;
  const payload = (page: number) => ({ data: { items: [{slug:'book-'+page,name:'Ready',source:'truyenqq'}], params: { pagination: {
    currentPage: page, totalItemsPerPage: 24, totalItems: 240,
  } } } });
  vi.mocked(mangaApi.getMixedBrowse).mockImplementation(({ page }) => page === 3
    ? new Promise(resolve => { finish = () => resolve(payload(3)); }) : Promise.resolve(payload(page)));
  const filters = mixedFilters();
  const hook = renderHook(({ page }) => {
    useQuery({ ...mixedBrowseOptions(client, filters, true, page, 'owner', true), enabled: page > 1 });
    return useMixedBrowsePrefetch(true, filters, true, [page + 1, page + 2], 'owner', true);
  }, { wrapper, initialProps: { page: 1 } });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(vi.mocked(mangaApi.getMixedBrowse).mock.calls.map(([o]) => o.page)).toEqual([2, 3]);
  act(() => hook.result.current(2));
  hook.rerender({ page: 2 });
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(vi.mocked(mangaApi.getMixedBrowse).mock.calls[1][0].signal?.aborted).toBe(false);
  await act(async () => { finish(); await vi.advanceTimersByTimeAsync(10); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(2);
});

it('stages six native covers four at a time, decodes them and clears the handoff on exit', () => {
  const images: HTMLImageElement[] = [];
  vi.stubGlobal('Image', class {
    constructor() {
      const image = document.createElement('img');
      image.decode = vi.fn().mockResolvedValue(undefined);
      images.push(image);
      return image;
    }
  });
  const urls = Array.from({ length: 9 }, (_, i) => 'https://zs.wtcdn.xyz/aprtw/dcn/test/' + i + '.webp');
  const stop = warmLibraryRow(urls);
  try {
    expect(images).toHaveLength(4);
    expect(nativeCoverState(urls[0])).toBe('pending');
    Object.defineProperties(images[0], { complete: { value: true }, naturalWidth: { value: 120 } });
    images[0].dispatchEvent(new Event('load'));
    expect(images[0].decode).toHaveBeenCalledOnce();
    expect(nativeCoverState(urls[0])).toBe('ready');
    images[1].dispatchEvent(new Event('error'));
    images[2].dispatchEvent(new Event('error'));
    expect(images).toHaveLength(6);
    expect(nativeCoverState(urls[1])).toBeUndefined();
  } finally { stop(); vi.unstubAllGlobals(); }
  expect(nativeCoverState(urls[0])).toBeUndefined();
  expect(nativeCoverState(urls[5])).toBeUndefined();
});

it('joins a jump from the last page and drops the previous speculative request', async () => {
  const hook = renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), true, [], 'owner', true), { wrapper });
  vi.mocked(mangaApi.getMixedBrowse).mockImplementationOnce(() => new Promise(() => {}));
  act(() => hook.result.current(9));
  act(() => { hook.result.current(3); hook.result.current(3); });
  expect(vi.mocked(mangaApi.getMixedBrowse).mock.calls[0][0].signal?.aborted).toBe(true);
  await client.fetchQuery(mixedBrowseOptions(client, mixedFilters(), true, 3, 'owner', true));
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(2);
});

it('keeps a pending DCN download when the destination page subscribes', async () => {
  let finish!: () => void;
  vi.mocked(mangaApi.getMixedBrowse).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { items: [], params: { pagination: {
      currentPage: 6, totalItemsPerPage: 24, totalItems: 240,
    } } } });
  }));
  const hook = renderHook(({ page }) => {
    const options = mixedBrowseOptions(client, mixedFilters(), true, page, 'owner', true);
    const query = useQuery({ ...options, enabled: page === 6 });
    return useMixedBrowsePrefetch(page === 5 || query.isSuccess, mixedFilters(), true, [page + 1], 'owner', true);
  }, { wrapper, initialProps: { page: 5 } });
  act(() => hook.result.current(6));
  hook.rerender({ page: 6 });
  expect(vi.mocked(mangaApi.getMixedBrowse).mock.calls[0][0].signal?.aborted).toBe(false);
  await act(async () => { finish(); await vi.advanceTimersByTimeAsync(10); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
});

it('only warms the first shared grid thumbnails and skips private CDN images', async () => {
  const warm = vi.spyOn(covers, 'warmCovers').mockReturnValue(() => {});
  const options = mixedBrowseOptions(client, mixedFilters(), true, 2, 'owner');
  const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  client.setQueryData([...options.queryKey], { currentPage: 2, items: [
    { id: 'book-123', source: 'truyenqq' }, { id, source: 'mangadex' },
    { id: 'dcn-x', source: 'damconuong', cover: 'https://private.example/cover.jpg' },
    { id: 'upload', source: 'uploaded' }, { id: 'book-456', source: 'truyenqq' },
  ] });
  renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), true, [2, 3], 'owner'), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(warm).toHaveBeenCalledWith([
    expect.stringContaining('/truyenqq/cover/book-123?size=256'),
    expect.stringContaining('/mangadex-cover/' + id + '?size=256'),
  ]);
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
});

it('opens DCN from a fresh complete Home window without mixing users, widgets or sort orders', async () => {
  const items = Array.from({ length: 24 }, (_, i) => ({
    source: 'damconuong', id: 'dcn-' + i, libraryGroups: ['latest'],
  }));
  const key = ['private-library', 'owner', 'preview', ''];
  client.setQueryData(key, [{ source: 'damconuong', id: 'hot', libraryGroups: ['hot'] }, ...items]);
  const options = (owner: string, query = '') =>
    mixedBrowseOptions(client, mixedFilters(new URLSearchParams(query)), true, 1, owner, true);
  expect((await client.fetchQuery(options('owner'))).items).toEqual(items);
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
  await client.fetchQuery(options('owner', 'sort=alphabetical'));
  await client.fetchQuery(options('owner', 'genre=action'));
  await client.fetchQuery(options('other'));
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(options('owner', 'sort=latest').placeholderData).toMatchObject({ items });
  expect(options('other', 'sort=latest').placeholderData).toBeUndefined();
  expect(options('owner', 'genre=action').placeholderData).toBeUndefined();
  await client.fetchQuery(options('owner', 'sort=latest'));
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(240_000);
  expect(options('owner', 'sort=latest').placeholderData).toBeUndefined();
});

it('warms the first All page during the first idle window after Home is ready', async () => {
  renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), false, [1, 2], '', false, true), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
  await client.fetchQuery(mixedBrowseOptions(client, mixedFilters(), false, 1));
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
});

it('warms All once even if card metadata is slow and Home has no long idle window', async () => {
  void client.fetchQuery({ queryKey: ['manga', 'card-chapter', 'sample'], queryFn: () => new Promise(() => {}) });
  vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback, options?: IdleRequestOptions) =>
    window.setTimeout(() => callback({ didTimeout: true, timeRemaining: () => 0 }), options?.timeout ?? 5000));
  try {
    renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), true, [1, 2], '', false, true), { wrapper });
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
    await client.fetchQuery(mixedBrowseOptions(client, mixedFilters(), true, 1));
    expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(mixedBrowseOptions(client, mixedFilters(), true, 1).queryKey)).toBeDefined();
  } finally { vi.unstubAllGlobals(); }
});

it('keeps the first admin All request across a lazy route transition with Home ratings pending', async () => {
  void client.fetchQuery({ queryKey: ['rating', 'batch', 'home', 'owner'], queryFn: () => new Promise(() => {}) });
  let finish!: () => void;
  vi.mocked(mangaApi.getMixedBrowse).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { items: [], feed_snapshot:'complete-selection', params: { pagination: {
      currentPage: 1, totalItemsPerPage: 24, totalItems: 0,
    } } } });
  }));
  const home = renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), true, [1, 2], 'owner', false, true), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
  home.unmount();
  const page = client.fetchQuery(mixedBrowseOptions(client, mixedFilters(), true, 1, 'owner'));
  finish();
  await page;
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
});

it('allows the all tab ranking to warm while private tags are streaming', async () => {
  void client.fetchQuery({ queryKey: ['private-library', 'owner', 'card', 'test'], queryFn: () => new Promise(() => {}) });
  renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), true, [1], 'owner'), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(1800); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledWith(expect.objectContaining({ libraryScope: 'all', page: 1 }));
});

it('waits until Home is ready and warms at most two JSON pages sequentially, reusing cache on navigation', async () => {
  const hook = renderHook(({ ready }) => useMixedBrowsePrefetch(ready, mixedFilters(), false, [1, 2, 3, 4]),
    { wrapper, initialProps: { ready: false } });
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
  hook.rerender({ ready: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(3499); });
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(15001); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(2);
  expect(mangaApi.getMixedBrowse).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, snapshot: 'both-sources' }));
  await client.fetchQuery(mixedBrowseOptions(client, mixedFilters(), false, 1));
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(2);
});

it.each([{ saveData: true, effectiveType: '4g' }, { saveData: false, effectiveType: '2g' }])('does not spend background requests on a constrained connection %j', async connection => {
  Object.defineProperty(navigator, 'connection', { configurable: true, value: connection });
  renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), false, [1, 2]), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
});

it('does not start background work while foreground requests are pending', async () => {
  vi.spyOn(client, 'isFetching').mockReturnValue(1);
  renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), false, [1, 2]), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
});

it('does not start work in a hidden tab or after leaving Home', async () => {
  const hook = renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), false, [1, 2]), { wrapper });
  hook.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), false, [1, 2]), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(mangaApi.getMixedBrowse).not.toHaveBeenCalled();
});
