import { act, cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { mangaApi } from '@/lib/api';
import { mixedBrowseOptions, mixedFilters } from '@/lib/mixedBrowse';
import { useMixedBrowsePrefetch } from './useMixedBrowsePrefetch';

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
  await client.fetchQuery(options('owner', 'sort=latest'));
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(4);
});

it('warms the first All page during the first idle window after Home is ready', async () => {
  renderHook(() => useMixedBrowsePrefetch(true, mixedFilters(), false, [1, 2], '', false, true), { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
  await client.fetchQuery(mixedBrowseOptions(client, mixedFilters(), false, 1));
  expect(mangaApi.getMixedBrowse).toHaveBeenCalledTimes(1);
});

it('keeps the first admin All request across a lazy route transition with Home ratings pending', async () => {
  void client.fetchQuery({ queryKey: ['rating', 'batch', 'home', 'owner'], queryFn: () => new Promise(() => {}) });
  let finish!: () => void;
  vi.mocked(mangaApi.getMixedBrowse).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { items: [], params: { pagination: {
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
