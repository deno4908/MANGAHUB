import { act, renderHook, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bookmarkApi, followApi, historyApi, mangaApi } from '@/lib/api';
import { useBookmarks, useFollows, useHistory, useToggleBookmark, useToggleFollow } from './useApi';
import * as covers from '@/lib/coverCache';
import { getSavedMangaDetailPath } from '@/lib/savedManga';
import { useReaderStore } from '@/store/readerStore';
vi.mock('@/store/userStore', () => ({ useUserStore: (select: (value: any) => any) =>
  select({ isLoggedIn: true, isRestoringSession: false, user: { id: 'library-reader' } }) }));
beforeEach(() => { vi.spyOn(covers, 'warmCovers').mockReturnValue(() => {}); });
afterEach(() => { cleanup(); useReaderStore.setState({ readingProgress: {} }); vi.restoreAllMocks(); });
const mdx = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
const legacy = 'toi-tro-thanh-nguoi-duoc-nu-phan-dien-yeu-thich-nhat';

it('reuses a recently opened library on return, while mutations can still refresh it immediately', async () => {
  const client = new QueryClient();
  const row = { manga_slug: 'native-library-123', manga_title: 'Library title', manga_thumb: '/api/manga/truyenqq/cover/native-library-123' };
  const books = vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: [row] });
  const follows = vi.spyOn(followApi, 'getAll').mockResolvedValue({ follows: [row] });
  const history = vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: [row] });
  vi.spyOn(mangaApi, 'getCardMetadata').mockResolvedValue({ items: { [row.manga_slug]: null } });
  const mount = () => renderHook(() => [useBookmarks(), useFollows(), useHistory()], {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  const first = mount();
  await waitFor(() => { for (const query of first.result.current) expect(query.data).toHaveLength(1); });
  first.unmount();
  const second = mount();
  for (const query of second.result.current) {
    expect(query.data).toHaveLength(1);
    expect(query.isLoading).toBe(false);
    expect(query.isFetching).toBe(false);
  }
  for (const request of [books, follows, history]) expect(request).toHaveBeenCalledTimes(1);
  await act(async () => {
    await Promise.all([['bookmarks'], ['follows'], ['history']].map(queryKey => client.invalidateQueries({ queryKey })));
  });
  for (const request of [books, follows, history]) expect(request).toHaveBeenCalledTimes(2);
  second.unmount(); client.clear();
});

it('shows local reading progress immediately with a small protected cover while the history server is slow', async () => {
  const client = new QueryClient();
  useReaderStore.getState().saveProgress('library-reader', { manga_slug: mdx, manga_title: 'Local MangaDex',
    manga_thumb: `https://uploads.mangadex.org/covers/${mdx}/original.png`, chapter_id: 'saved-chapter',
    progress: 73, page: 8, read_at: '2026-12-13T08:00:00Z' });
  let complete!: (value: any) => void;
  vi.spyOn(historyApi, 'getAll').mockReturnValue(new Promise(resolve => { complete = resolve; }));
  vi.spyOn(mangaApi, 'getCardMetadata').mockResolvedValue({ items: { [mdx]: null } });
  const { result, unmount } = renderHook(() => useHistory(), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  expect(result.current.isLoading).toBe(false);
  expect(result.current.data?.[0]).toMatchObject({ manga_slug: mdx, progress: 73, page: 8 });
  const cover = new URL(result.current.data![0].manga_thumb);
  expect(cover.pathname).toBe('/api/images/img');
  expect(cover.searchParams.get('url')).toContain('original.png.256.jpg');
  await act(async () => complete({ history: [] }));
  expect(result.current.data).toHaveLength(1);
  unmount(); client.clear();
});

it('keeps a known title and cover when a newer local checkpoint has empty metadata', async () => {
  const client = new QueryClient();
  client.setQueryData(['history', 'enriched'], [{ manga_slug: mdx, manga_title: 'Saved title',
    manga_thumb: `https://uploads.mangadex.org/covers/${mdx}/saved.jpg`, chapter_id: 'old-chapter',
    progress: 20, page: 2, read_at: '2026-12-12T08:00:00Z' }]);
  useReaderStore.getState().saveProgress('library-reader', { manga_slug: mdx, chapter_id: 'new-chapter',
    manga_title: '', manga_thumb: '', progress: 80, page: 10, read_at: '2026-12-13T08:00:00Z' });
  vi.spyOn(mangaApi, 'getCardMetadata').mockResolvedValue({ items: { [mdx]: null } });
  const { result, unmount } = renderHook(() => useHistory(), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  expect(result.current.data?.[0]).toMatchObject({ manga_title: 'Saved title', chapter_id: 'new-chapter', progress: 80, page: 10 });
  expect(new URL(result.current.data![0].manga_thumb).searchParams.get('url')).toContain('saved.jpg.256.jpg');
  unmount(); client.clear();
});

it('does not restart a MangaDex cover by ID when background library metadata arrives', async () => {
  const client = new QueryClient();
  const rows = [{ manga_slug: mdx, manga_title: 'Saved title', manga_thumb: `/api/manga/mangadex-cover/${mdx}`,
    chapter_id: 'saved-chapter', progress: 62 }];
  vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: rows });
  vi.spyOn(followApi, 'getAll').mockResolvedValue({ follows: rows });
  vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: rows });
  let finish!: (value: Awaited<ReturnType<typeof mangaApi.getCardMetadata>>) => void;
  vi.spyOn(mangaApi, 'getCardMetadata').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { result, unmount } = renderHook(() => [useBookmarks(), useFollows(), useHistory()], {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => { for (const query of result.current) expect(query.data).toHaveLength(1); });
  const initial = result.current.map(query => query.data![0].manga_thumb);
  for (const url of initial) expect(new URL(url).searchParams.get('size')).toBe('256');
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await act(async () => finish({ items: { [mdx]: { id: mdx, slug: mdx, source: 'mangadex', title: 'Source title',
    cover_url: `https://uploads.mangadex.org/covers/${mdx}/fresh.jpg.512.jpg` } } }));
  await waitFor(() => {
    for (const [index, query] of result.current.entries()) {
      expect(query.data![0].manga_thumb).toBe(initial[index]);
      expect(new URL(query.data![0].manga_thumb_fallback).searchParams.get('url')).toContain('fresh.jpg.256.jpg');
      expect(query.data![0]).toMatchObject({ manga_slug: mdx, chapter_id: 'saved-chapter', progress: 62 });
    }
  });
  // Neither the raw shared query cache nor the displayed rows change the active download URL.
  for (const key of [['bookmarks'], ['follows'], ['history', 'enriched']]) {
    expect(client.getQueryData<Array<{ manga_thumb: string }>>(key)?.[0].manga_thumb).toBe(initial[0]);
  }
  unmount(); client.clear();
});

it('refreshes stale covers with valid titles across bookmarks, follows and history in shared source batches', async () => {
  const client = new QueryClient();
  const rows = [
    { id: 'row-mdx', manga_slug: `mdx-${mdx}`, manga_title: 'A valid saved title', manga_thumb: `https://uploads.mangadex.org/covers/${mdx}/old.jpg`, chapter_id: 'saved-chapter', progress: 62 },
    { id: mdx, manga_slug: legacy, manga_title: 'Tên truyện đã lưu', manga_thumb: 'https://img.otruyenapi.com/uploads/comics/old.jpg' },
    { id: 'row-object', manga_slug: '65b1234567890abcdef12345', manga_title: 'Đảo Hải Tặc', manga_thumb: 'old-thumb.jpg' },
  ];
  vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: rows });
  vi.spyOn(followApi, 'getAll').mockResolvedValue({ follows: rows });
  vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: rows });
  const metadata: Record<string, any> = {
    [mdx]: { id: mdx, slug: mdx, source: 'mangadex', title: 'Source title', cover_url: `https://uploads.mangadex.org/covers/${mdx}/fresh.jpg` },
    [legacy]: { id: legacy+'-23163', slug: legacy+'-23163', source: 'truyenqq', title: 'Source QQ title', cover_url: `/api/manga/truyenqq/cover/${legacy}-23163` },
    'dao-hai-tac': { id: 'one-piece-1-128', slug: 'one-piece-1-128', source: 'truyenqq', title: 'Đảo Hải Tặc', cover_url: '/api/manga/truyenqq/cover/one-piece-1-128' },
  };
  const request = vi.spyOn(mangaApi, 'getCardMetadata').mockImplementation(async ids => ({ items: Object.fromEntries(ids.map(id => [id, metadata[id]])) }));
  const { result } = renderHook(() => [useBookmarks(), useFollows(), useHistory()], {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => {
    for (const query of result.current) {
      expect(decodeURIComponent(query.data?.[0].manga_thumb || '')).toContain('/fresh.jpg');
      expect(query.data?.[1].manga_thumb).toContain(`${legacy}-23163`);
      expect(query.data?.[2].manga_thumb).toContain('one-piece-1-128');
    }
  });
  for (const query of result.current) {
    expect(query.data?.[0]).toMatchObject({ manga_slug: `mdx-${mdx}`, chapter_id: 'saved-chapter', progress: 62, manga_title: 'A valid saved title' });
    expect(getSavedMangaDetailPath(query.data![1])).toBe('/manga/'+legacy+'-23163');
    expect(getSavedMangaDetailPath(query.data![2])).toBe('/manga/one-piece-1-128');
    expect(query.data?.[0].manga_thumb_fallback).toContain(`/api/manga/mangadex-cover/${mdx}`);
  }
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith(expect.arrayContaining(['dao-hai-tac']), expect.objectContaining({ 'dao-hai-tac': 'Đảo Hải Tặc' }));
  expect(decodeURIComponent(rows[0].manga_thumb)).toContain('/old.jpg');
  expect(rows[2].manga_slug).toBe('65b1234567890abcdef12345');
  client.clear();
});

it('shows migrated saves only after an exact QQ match across all private libraries without deleting saved records', async () => {
  const client = new QueryClient();
  const rows = [
    { manga_slug: 'hundred', manga_title: 'Chưa có tiêu đề', progress: 1, manga_thumb: 'old.jpg' },
    { manga_slug: 'old-otruyen-volume-2', manga_title: 'Old volume', progress: 15, manga_thumb: 'old.jpg' },
    { manga_slug: 'ma-kiem-si', manga_title: 'Ma Kiếm Sĩ - An English Alternative', progress: 81, manga_thumb: 'old.jpg' },
    { manga_slug: '65b1234567890abcdef12345', manga_title: 'Chưa có tiêu đề', progress: 50 },
    { manga_slug: mdx, manga_title: 'A MangaDex title', manga_thumb: 'old.jpg' },
  ];
  vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: rows });
  vi.spyOn(followApi, 'getAll').mockResolvedValue({ follows: rows });
  vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: rows });
  const request = vi.spyOn(mangaApi, 'getCardMetadata').mockImplementation(async ids => ({ items:
    Object.fromEntries(ids.map(id => [id, ['hundred', 'old-otruyen-volume-2'].includes(id) ? null : { id: id === mdx ? mdx : 'ma-kiem-si-123',
      slug: id === mdx ? mdx : 'ma-kiem-si-123', source: id === mdx ? 'mangadex' : 'truyenqq', title: 'Source title',
      cover_url: id === mdx ? `https://uploads.mangadex.org/covers/${mdx}/fresh.jpg` : '/api/manga/truyenqq/cover/ma-kiem-si-123' }])) }));
  const { result } = renderHook(() => [useBookmarks(), useFollows(), useHistory()], {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => {
    for (const query of result.current) expect(query.data?.map(row => row.manga_slug)).toEqual([rows[2], rows[4]].map(row => row.manga_slug));
  });
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.arrayContaining(['ma-kiem-si']), { 'ma-kiem-si': 'Ma Kiếm Sĩ' }));
  expect(rows).toHaveLength(5);
  expect(rows[0].progress).toBe(1);
  for (const query of result.current) expect(query.data?.[0]).toMatchObject({ progress: 81, manga_slug: 'ma-kiem-si' });
  client.clear();
});

it('rechecks an earlier negative lookup when the saved library supplies a verified title hint', async () => {
  const client = new QueryClient();
  client.setQueryData(['manga', 'card-metadata', 'dao-hai-tac'], null);
  vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: [{ manga_slug: 'dao-hai-tac',
    manga_title: 'Đảo Hải Tặc - One Piece', manga_thumb: 'old.jpg' }] });
  const request = vi.spyOn(mangaApi, 'getCardMetadata').mockResolvedValue({ items: { 'dao-hai-tac': {
    id: 'one-piece-1-128', slug: 'one-piece-1-128', source: 'truyenqq', title: 'One Piece',
    cover_url: '/api/manga/truyenqq/cover/one-piece-1-128',
  } } });
  const { result } = renderHook(() => useBookmarks(), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => expect(result.current.data?.[0].manga_thumb).toContain('one-piece-1-128'));
  expect(request).toHaveBeenCalledWith(['dao-hai-tac'], { 'dao-hai-tac': 'Đảo Hải Tặc' });
  client.clear();
});


it('starts bounded small-cover downloads while exact QQ matching and stale cover refresh remain pending', async () => {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const client = new QueryClient();
  const rows = [
    { manga_slug: `mdx-${mdx}`, manga_title: 'Saved MangaDex', manga_thumb: `https://uploads.mangadex.org/covers/${mdx}/original.png`, chapter_id: 'chapter', page: 7, progress: 62 },
    ...Array.from({ length: 6 }, (_, index) => ({ manga_slug: `native-book-${index + 100}`, manga_title: `Native ${index}`, manga_thumb: `/api/manga/truyenqq/cover/native-book-${index + 100}` })),
    { manga_slug: 'old-legacy-slug', manga_title: 'Legacy', manga_thumb: 'old.jpg' },
  ];
  vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: rows });
  vi.spyOn(followApi, 'getAll').mockResolvedValue({ follows: rows });
  vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: rows });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const metadata = vi.spyOn(mangaApi, 'getCardMetadata').mockImplementation(async ids => {
    await pending;
    return { items: Object.fromEntries(ids.map(id => [id, id === 'old-legacy-slug' ? null : {
      id, slug: id, title: 'Source title', source: id === mdx ? 'mangadex' : 'truyenqq',
      cover_url: id === mdx ? `https://uploads.mangadex.org/covers/${mdx}/fresh.jpg` : `/api/manga/truyenqq/cover/${id}`,
    }])) };
  });
  const { result } = renderHook(() => [useBookmarks(), useFollows(), useHistory()], {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => expect(metadata).toHaveBeenCalledTimes(2));
  expect(covers.warmCovers).toHaveBeenCalledTimes(3);
  for (const [urls] of vi.mocked(covers.warmCovers).mock.calls) {
    expect(urls).toHaveLength(4);
    expect(new URL(urls[0]).searchParams.get('url')).toContain('original.png.256.jpg');
    expect(urls).not.toContain(expect.stringContaining('old-legacy-slug'));
  }
  // Native saved rows remain visible immediately; migrated rows need an exact match.
  for (const query of result.current) {
    expect(query.data).toHaveLength(7);
    expect(query.data?.[0]).toMatchObject({ manga_slug: `mdx-${mdx}`, chapter_id: 'chapter', page: 7, progress: 62 });
  }
  await act(async () => finish());
  await waitFor(() => { for (const query of result.current) expect(query.data).toHaveLength(7); });
  for (const query of result.current) expect(new URL(query.data![0].manga_thumb).searchParams.get('url')).toContain('fresh.jpg.256.jpg');
  expect(rows[0].manga_thumb).toContain('original.png');
  client.clear();
});

it('new QQ bookmarks, follows and saved reading progress stay visible through metadata outages and a fresh library load', async () => {
  const row = { manga_slug: 'native-qq-book-123', manga_title: 'Saved QQ book',
    manga_thumb: '/api/manga/truyenqq/cover/native-qq-book-123', chapter_id: 'qq--native-qq-book-123--12',
    chapter_name: '12', page: 8, progress: 73, read_at: '2026-11-14T08:00:00Z' };
  let bookmarks: any[] = [], follows: any[] = [];
  vi.spyOn(bookmarkApi, 'getAll').mockImplementation(async () => ({ bookmarks }));
  vi.spyOn(followApi, 'getAll').mockImplementation(async () => ({ follows }));
  vi.spyOn(bookmarkApi, 'add').mockImplementation(async () => { bookmarks = [row]; return { message: 'saved' }; });
  vi.spyOn(followApi, 'add').mockImplementation(async () => { follows = [row]; return { message: 'followed' }; });
  vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: [row] });
  const metadata = vi.spyOn(mangaApi, 'getCardMetadata').mockRejectedValue(new Error('QQ source offline'));
  const mount = (client: QueryClient) => renderHook(() => ({ books: useBookmarks(), follows: useFollows(), history: useHistory(),
    bookmark: useToggleBookmark(), follow: useToggleFollow() }), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  const client = new QueryClient();
  const first = mount(client);
  await waitFor(() => expect(first.result.current.history.data).toHaveLength(1));
  await act(async () => {
    await first.result.current.bookmark.mutateAsync({ slug: row.manga_slug, title: row.manga_title, thumb: row.manga_thumb, isBookmarked: false });
    await first.result.current.follow.mutateAsync({ slug: row.manga_slug, title: row.manga_title, thumb: row.manga_thumb, isFollowing: false });
  });
  await waitFor(() => {
    expect(first.result.current.books.data?.[0].manga_slug).toBe(row.manga_slug);
    expect(first.result.current.follows.data?.[0].manga_slug).toBe(row.manga_slug);
  });
  await waitFor(() => expect(metadata).toHaveBeenCalled());
  first.unmount();client.clear();
  const freshClient = new QueryClient();
  const second = mount(freshClient);
  await waitFor(() => {
    expect(second.result.current.books.data?.[0].manga_slug).toBe(row.manga_slug);
    expect(second.result.current.follows.data?.[0].manga_slug).toBe(row.manga_slug);
    expect(second.result.current.history.data?.[0]).toMatchObject({ chapter_id: row.chapter_id, page: 8, progress: 73 });
  });
  second.unmount();freshClient.clear();
});


it('hides unverified legacy saves while native QQ, MangaDex and uploads remain visible during a source outage', async () => {
  const client = new QueryClient();
  const rows = [
    { manga_slug: 'legacy-confirmed', manga_title: 'Legacy confirmed', progress: 80 },
    { manga_slug: 'legacy-network', manga_title: 'Legacy network', progress: 60 },
    { manga_slug: '65b1234567890abcdef12345', manga_title: 'Missing Mongo Save', progress: 40 },
    { manga_slug: 'legacy-volume-2', manga_title: 'Legacy Volume', manga_thumb: 'https://img.otruyenapi.com/uploads/comics/old.jpg', progress: 20 },
    { manga_slug: 'native-qq-123', manga_title: 'Native QQ', manga_thumb: '/api/manga/truyenqq/cover/native-qq-123' },
    { manga_slug: mdx, manga_title: 'MangaDex' },
    { manga_slug: 'my-upload', manga_title: 'Upload', source: 'uploaded' },
  ];
  vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: rows });
  vi.spyOn(followApi, 'getAll').mockResolvedValue({ follows: rows });
  vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: rows });
  let finish!: (value: any) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const metadata = vi.spyOn(mangaApi, 'getCardMetadata').mockReturnValue(pending as any);
  const { result, unmount } = renderHook(() => [useBookmarks(), useFollows(), useHistory()], {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => { for (const query of result.current) expect(query.data).toHaveLength(3); });
  await waitFor(() => expect(metadata).toHaveBeenCalled());
  // Omitted IDs represent temporary failures, rather than a confirmed absence.
  await act(async () => finish({ items: { 'legacy-confirmed': null, 'missing-mongo-save': null,
    'legacy-volume-2': null, 'native-qq-123': null, [mdx]: null } }));
  await waitFor(() => { for (const query of result.current) expect(query.data?.map(row => row.manga_slug))
    .toEqual(['native-qq-123', mdx, 'my-upload']); });
  expect(rows).toHaveLength(7);
  expect(rows[0].progress).toBe(80);
  unmount();client.clear();
});


it('resolves an old OTruyen account save in the background and shows it only when QQ confirms a match', async () => {
  const client = new QueryClient();
  const rows = [
    { manga_slug: 'kitsune-no-akuma-to-kuroi-madousho', manga_title: 'Kitsune No Akuma To Kuroi Madousho', manga_thumb: 'https://img.otruyenapi.com/uploads/comics/old.jpg' },
    { manga_slug: 'matched-legacy', manga_title: 'Matched legacy', chapter_id: 'saved-chapter', progress: 74 },
    { manga_slug: 'native-qq-123', manga_title: 'Native QQ', manga_thumb: '/api/manga/truyenqq/cover/native-qq-123' },
  ];
  vi.spyOn(bookmarkApi, 'getAll').mockResolvedValue({ bookmarks: rows });
  vi.spyOn(followApi, 'getAll').mockResolvedValue({ follows: rows });
  vi.spyOn(historyApi, 'getAll').mockResolvedValue({ history: rows });
  let finish!: (value: any) => void;
  const request = vi.spyOn(mangaApi, 'getCardMetadata').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { result, unmount } = renderHook(() => [useBookmarks(), useFollows(), useHistory()], {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => { for (const query of result.current) {
    expect(query.data?.map(row => row.manga_slug)).toEqual(['native-qq-123']);
    expect(query.isLoading).toBe(false);
  } });
  await waitFor(() => expect(request).toHaveBeenCalled());
  await act(async () => finish({ items: { 'matched-legacy': {
    id: 'matched-legacy-456', slug: 'matched-legacy-456', source: 'truyenqq', title: 'Matched legacy',
    cover_url: '/api/manga/truyenqq/cover/matched-legacy-456',
  } } }));
  await waitFor(() => { for (const query of result.current) {
    expect(query.data?.map(row => row.manga_slug)).toEqual(['matched-legacy', 'native-qq-123']);
    expect(query.data?.[0]).toMatchObject({ chapter_id: 'saved-chapter', progress: 74 });
  } });
  expect(rows).toHaveLength(3);
  unmount();client.clear();
});
