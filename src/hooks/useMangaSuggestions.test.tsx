import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mangaApi } from '@/lib/api';
import { useMangaSuggestions } from './useMangaSuggestions';
import { QueryClient } from '@tanstack/react-query';
import { librarySearchOptions } from '@/lib/librarySearch';

const requests = vi.hoisted(() => ({ qq: vi.fn(), mdx: vi.fn() }));
vi.mock('@/lib/api', () => ({ mangaApi: { searchSuggestions: vi.fn(), librarySearch: vi.fn() } }));
vi.mock('@/lib/adapters', () => ({
  adaptMangaItem: (item: any) => ({ ...item, id: item.slug }),
  adaptListData: (response: any) => response.data,
}));
vi.mock('@/lib/contentFilter', () => ({ isMatureManga: (item: any) => item.mature === true }));
const page = (...items: any[]) => ({ data: { items } });
const qq = (slug = 'qq-123') => ({ slug, source: 'truyenqq' });
const mdx = { slug: 'mdx-id', source: 'mangadex' };
function pending<T = any>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function debounce() { await act(async () => { vi.advanceTimersByTime(200); }); }

describe('independent source suggestions', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks();
    vi.mocked(mangaApi.searchSuggestions).mockImplementation((q, source, options) =>
      source === 'uploaded' ? Promise.resolve(page()) : (source === 'truyenqq' ? requests.qq : requests.mdx)(q, options));
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  function privateLookup() {
    const client = new QueryClient();
    requests.qq.mockResolvedValue(page());
    requests.mdx.mockResolvedValue(page());
    return { client, ...renderHook(q => useMangaSuggestions(q, {
      client, library: true, showMature: true, viewerKey: 'admin',
    }), { initialProps: 'sample' }) };
  }

  it('recovers a missing private title without retrying public sources or reloading', async () => {
    const one = { id: 'dcn-one', slug: 'dcn-one', source: 'damconuong' };
    const two = { id: 'dcn-two', slug: 'dcn-two', source: 'damconuong' };
    vi.mocked(mangaApi.librarySearch)
      .mockResolvedValueOnce({ data: { items: [one], sourceUnavailable: true } })
      .mockResolvedValueOnce(page(one, two));
    const { result, client } = privateLookup();
    await debounce();
    expect(result.current.items.map(item => item.slug)).toEqual(['dcn-one']);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(result.current.items.map(item => item.slug)).toEqual(['dcn-one', 'dcn-two']);
    expect(mangaApi.librarySearch).toHaveBeenCalledTimes(2);
    expect(mangaApi.searchSuggestions).toHaveBeenCalledTimes(3);
    client.clear();
  });

  it('keeps received matches after two interruptions without caching an unfinished page', async () => {
    vi.mocked(mangaApi.librarySearch).mockImplementation(async (_q, _page, _signal, emit) => {
      emit?.([{ id: 'dcn-a', name: 'Sample', cover_url: '', slug: 'dcn-a', source: 'damconuong' }]);
      throw new Error('Incomplete search response');
    });
    const { result, client } = privateLookup();
    await debounce();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(result.current.items[0]?.id).toBe('dcn-a');
    expect(client.getQueryData(librarySearchOptions('admin', 'sample', 1).queryKey)).toBeUndefined();
    expect(mangaApi.librarySearch).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('does not retry forbidden requests or a transient failure after clearing the input', async () => {
    vi.mocked(mangaApi.librarySearch)
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }))
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }));
    const { rerender, client } = privateLookup();
    await debounce();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(mangaApi.librarySearch).toHaveBeenCalledTimes(1);
    rerender('changed');
    await debounce();
    rerender('');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(mangaApi.librarySearch).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('rechecks an empty private search when the same query is entered again', async () => {
    vi.mocked(mangaApi.librarySearch).mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page({ id: 'dcn-new', source: 'damconuong' }));
    const { result, rerender, client } = privateLookup();
    await debounce();
    expect(result.current.items).toEqual([]);
    rerender('');
    rerender('sample');
    await debounce();
    expect(result.current.items[0]?.id).toBe('dcn-new');
    client.clear();
  });

  it('shows same-viewer matches immediately while typing and replaces them with the ranked results', async () => {
    const client = new QueryClient();
    const home = { id: 'dcn-a', title: 'Đường về', source: 'damconuong' };
    client.setQueryData(['private-library', 'owner', 'preview', ''], [home]);
    const slow = pending();
    let emit!: (rows: any[]) => void;
    vi.mocked(mangaApi.librarySearch).mockImplementation((_q, _page, _signal, onItems) => {
      emit = onItems!;
      return slow.promise;
    });
    requests.qq.mockResolvedValue(page());
    requests.mdx.mockResolvedValue(page());
    const { result, rerender } = renderHook(({ q, owner }) => useMangaSuggestions(q, {
      client, library: true, showMature: true, viewerKey: owner,
    }), { initialProps: { q: 'duong', owner: 'owner' } });
    expect(result.current.items).toEqual([home]);
    expect(mangaApi.librarySearch).not.toHaveBeenCalled();
    await debounce();
    const other = { id: 'dcn-b', slug: 'dcn-b', title: 'Đường phố', source: 'damconuong' };
    act(() => emit([other]));
    expect(result.current.items).toEqual([other]);
    expect(client.getQueryData(librarySearchOptions('owner', 'duong', 1).queryKey)).toBeUndefined();
    await act(async () => slow.resolve(page(home, other)));
    expect(result.current.items).toEqual([home, other]);
    rerender({ q: 'duong ph', owner: 'owner' });
    expect(result.current.items).toEqual([other]);
    rerender({ q: 'duong ph', owner: 'different' });
    expect(result.current.items).toEqual([]);
    expect(mangaApi.librarySearch).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('ignores late suggestions from the previous keyword', async () => {
    const client = new QueryClient();
    let emit!: (rows: any[]) => void;
    const slow = pending();
    vi.mocked(mangaApi.librarySearch).mockImplementation((_q, _page, _signal, onItems) => {
      emit = onItems!;
      return slow.promise;
    });
    const { result, rerender } = renderHook(q => useMangaSuggestions(q, {
      client, library: true, showMature: true, viewerKey: 'admin',
    }), { initialProps: 'before' });
    await debounce();
    rerender('after');
    act(() => emit([{ slug: 'dcn-before', source: 'damconuong' }]));
    await act(async () => slow.resolve(page({ id: 'dcn-before' })));
    expect(result.current.items).toEqual([]);
    client.clear();
  });

  it('reuses the first private page for search, scoped to the same viewer and page', async () => {
    const client = new QueryClient();
    const resultPage = { items: [{ id: 'dcn-test', source: 'damconuong' }], totalItems: 24 };
    vi.mocked(mangaApi.librarySearch).mockResolvedValue({ data: resultPage });
    const { result } = renderHook(() => useMangaSuggestions('Test', {
      client, library: true, showMature: true, viewerKey: 'admin',
    }));
    await debounce();
    expect(result.current.items).toEqual(resultPage.items);
    expect(await client.fetchQuery(librarySearchOptions('admin', 'Test', 1))).toEqual(resultPage);
    expect(mangaApi.librarySearch).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(librarySearchOptions('admin', 'Test', 2).queryKey)).toBeUndefined();
    expect(client.getQueryData(librarySearchOptions('other', 'Test', 1).queryKey)).toBeUndefined();
    client.clear();
  });

  it('shows MangaDex while QQ is pending, then shows results from both sources', async () => {
    const slow = pending();
    requests.qq.mockReturnValue(slow.promise);
    requests.mdx.mockResolvedValue(page(mdx));
    const { result } = renderHook(() => useMangaSuggestions('one piece'));
    await debounce();
    expect(result.current.items.map(item => item.id)).toEqual(['mdx-id']);
    expect(result.current.loading).toBe(true);
    await act(async () => slow.resolve(page(...Array.from({ length: 8 }, (_, i) => qq(`qq-${i}`)))));
    expect(result.current.items).toHaveLength(6);
    expect(result.current.items[1].source).toBe('mangadex');
    expect(result.current.loading).toBe(false);
    expect(requests.qq).toHaveBeenCalledTimes(1);
    expect(requests.mdx).toHaveBeenCalledTimes(1);
    expect(mangaApi.searchSuggestions).toHaveBeenCalledWith('one piece', 'truyenqq', expect.objectContaining({ showMature: false }));
  });

  it('keeps successful QQ results when MangaDex fails and does not cache the failure', async () => {
    requests.qq.mockResolvedValue(page(qq()));
    requests.mdx.mockRejectedValue(new Error('upstream unavailable'));
    const { result, rerender } = renderHook(({ q }) => useMangaSuggestions(q), { initialProps: { q: 'one piece' } });
    await debounce();
    expect(result.current.items.map(item => item.id)).toEqual(['qq-123']);
    rerender({ q: '' }); rerender({ q: 'one piece' }); await debounce();
    expect(requests.qq).toHaveBeenCalledTimes(1);
    expect(requests.mdx).toHaveBeenCalledTimes(2);
  });

  it('cancels old searches and never publishes a late result for an earlier keyword', async () => {
    const old = pending();
    requests.qq.mockReturnValueOnce(old.promise).mockResolvedValue(page(qq('new-123')));
    requests.mdx.mockResolvedValue(page());
    const { result, rerender } = renderHook(({ q }) => useMangaSuggestions(q), { initialProps: { q: 'older' } });
    await debounce();
    const signal = requests.qq.mock.calls[0][1]!.signal!;
    rerender({ q: 'newer' }); await debounce();
    expect(signal.aborted).toBe(true);
    await act(async () => old.resolve(page(qq('old-999'))));
    expect(result.current.items.map(item => item.id)).toEqual(['new-123']);
  });

  it('applies mature settings, clears results below two characters and isolates viewers', async () => {
    requests.qq.mockResolvedValue(page(qq(), { ...qq('adult-1'), mature: true }));
    requests.mdx.mockResolvedValue(page(mdx));
    const { result, rerender } = renderHook(({ q, viewer }) => useMangaSuggestions(q, { viewerKey: viewer }),
      { initialProps: { q: 'one piece', viewer: 'one' } });
    await debounce();
    expect(result.current.items.map(item => item.id)).toEqual(['qq-123', 'mdx-id']);
    rerender({ q: 'o', viewer: 'one' }); expect(result.current.items).toEqual([]);
    rerender({ q: 'one piece', viewer: 'two' }); await debounce();
    expect(requests.qq).toHaveBeenCalledTimes(2);
  });

  it('distinguishes failed sources from a successful empty search', async () => {
    requests.qq.mockRejectedValue(new Error('timeout'));
    requests.mdx.mockRejectedValue(new Error('timeout'));
    const { result } = renderHook(() => useMangaSuggestions('unavailable'));
    await debounce();
    expect(result.current).toMatchObject({ failed: true, loading: false, settled: true, items: [] });
  });

  it('starts at 120 ms and reopens cached results immediately without another network request', async () => {
    requests.qq.mockResolvedValue(page(qq()));
    requests.mdx.mockResolvedValue(page(mdx));
    const { result, rerender } = renderHook(({ q }) => useMangaSuggestions(q), { initialProps: { q: 'one piece' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(119); });
    expect(mangaApi.searchSuggestions).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result.current.items).toHaveLength(2);
    rerender({ q: '' });
    rerender({ q: 'ONE PIECE' });
    expect(result.current.items).toHaveLength(2);
    expect(result.current.loading).toBe(false);
    await debounce();
    expect(mangaApi.searchSuggestions).toHaveBeenCalledTimes(3);
  });

  it('shows uploaded suggestions while both external sources are still pending', async () => {
    requests.qq.mockReturnValue(new Promise(() => {}));
    requests.mdx.mockReturnValue(new Promise(() => {}));
    vi.mocked(mangaApi.searchSuggestions).mockImplementation((q, source, options) => source === 'uploaded'
      ? Promise.resolve(page({ slug: 'upload-1', source: 'uploaded' })) : (source === 'truyenqq' ? requests.qq : requests.mdx)(q, options));
    const { result } = renderHook(() => useMangaSuggestions('one piece'));
    await debounce();
    expect(result.current.items.map(item => item.id)).toEqual(['upload-1']);
    expect(result.current.loading).toBe(true);
  });
});
