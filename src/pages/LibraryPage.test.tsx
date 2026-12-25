import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Suspense } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { useReaderStore } from '@/store/readerStore';
import HistoryPage from './HistoryPage';
import ReadingHistorySync from '@/components/ReadingHistorySync';
import { mangaApi } from '@/lib/api';
import { useUserStore } from '@/store/userStore';
import { useSettingsStore } from '@/store/settingsStore';
import { mixedBrowseOptions, mixedFilters } from '@/lib/mixedBrowse';
import { adaptMangaItem } from '@/lib/adapters';
import MangaGrid from '@/components/manga/MangaGrid';
import BrowseSourceTabs from '@/components/manga/BrowseSourceTabs';
import LibraryPage from './LibraryPage';
import { recoverLibraryProgress, removeLibraryHistory, saveLibraryProgress, useLibraryNotifications } from '@/hooks/usePrivateLibrary';
import { clearPendingLibrary, pendingLibraryRows, rememberLibraryRow } from '@/lib/libraryPending';
import type { User } from '@/types/manga';

const detailFixture = {
  name: 'Test book', content: 'Sample description', status: 'ongoing', cover_url: '/cover.jpg',
  chapters: [
    { token: 'dcn-ch-2', name: 'Chap 2', available: false, path: 'chap-2' },
    { token: 'dcn-ch-1', name: 'Chapter 1', available: true },
  ],
};
function Location() { return <output>{useLocation().pathname}</output>; }
function openLibrary(path: string) {
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>
    <Location />
    <Suspense fallback={null}>
      <Routes>
        <Route path="/library/:book/:token?" element={<LibraryPage />} />
        <Route path="/manga/:id" element={<LibraryPage />} />
        <Route path="/chapter/:id" element={<LibraryPage chapterRoute />} />
        <Route path="/manga" element={<p>Browse</p>} />
      </Routes>
    </Suspense>
  </MemoryRouter></QueryClientProvider>);
}
it('shows both choices during a slow write and rolls back only the failed one', async () => {
  viewer('admin');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  vi.spyOn(mangaApi, 'libraryPreferences').mockResolvedValue({ follow: [], bookmark: [] });
  let rejectFollow!: (error: Error) => void;
  const save = vi.spyOn(mangaApi, 'setLibraryPreference')
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectFollow = reject; }))
    .mockImplementationOnce(async choice => ({ follow: [], bookmark: [choice] }));
  openLibrary('/manga/dcn--test');
  await waitFor(() => expect(screen.getByText('Theo dõi').closest('button')).toBeEnabled());
  fireEvent.click(screen.getByText('Theo dõi'));
  expect(await screen.findByText('Đang theo dõi')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Lưu truyện'));
  expect(await screen.findByText('Đã lưu')).toBeInTheDocument();
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => rejectFollow(new Error('offline')));
  expect(await screen.findByText('Theo dõi')).toBeInTheDocument();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(screen.getByText('Đã lưu')).toBeInTheDocument();
});

it('redirects legacy URLs to the shared detail and reader without sending titles to public APIs', async () => {
  viewer('admin');
  const detail = vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  const chapter = vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/page.jpg'] });
  const publicChapter = vi.spyOn(mangaApi, 'getChapter');
  const publicDetail = vi.spyOn(mangaApi, 'getDetail');
  const view = vi.spyOn(mangaApi, 'startViewSession');
  const prefs = { follow: [], bookmark: [] };
  vi.spyOn(mangaApi, 'libraryPreferences').mockResolvedValue(prefs);
  const save = vi.spyOn(mangaApi, 'setLibraryPreference').mockImplementation(async c => ({
    ...prefs, [c.kind]: [c],
  }));
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  openLibrary('/library/test');
  expect(await screen.findByRole('heading', { level: 1, name: 'Test book' })).toHaveClass('font-comic');
  expect(screen.getByText('/manga/dcn--test')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Đọc ngay' })).toHaveAttribute('href', '/chapter/dcn--test.dcn-ch-1');
  expect(screen.queryByText(/tại nguồn/)).toBeNull();
  fireEvent.click(screen.getByText('Theo dõi'));
  expect(await screen.findByText('Đang theo dõi')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Lưu truyện'));
  expect(await screen.findByText('Đã lưu')).toBeInTheDocument();
  expect(save).toHaveBeenCalledTimes(2);
  const row = screen.getByText('Chương 1');
  const touch = (type: string) => Object.assign(new Event(type, { bubbles: true }), {
    pointerType: 'touch', isPrimary: true,
  });
  fireEvent(row, touch('pointerdown'));
  fireEvent(row, touch('pointercancel'));
  expect(chapter).not.toHaveBeenCalled();
  fireEvent(row, touch('pointerdown'));
  fireEvent(row, touch('pointerup'));
  expect(chapter).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Chương 1'));
  expect(await screen.findByText('/chapter/dcn--test.dcn-ch-1')).toBeInTheDocument();
  expect(await screen.findByAltText('Trang 1', {}, { timeout: 4000 })).toHaveAttribute('src', '/page.jpg');
  expect(screen.getAllByText(/^Ch\. 1/).length).toBeGreaterThan(0);
  expect(detail).toHaveBeenCalledTimes(1);
  expect(chapter).toHaveBeenCalledTimes(1);
  expect(publicDetail).not.toHaveBeenCalled();
  expect(publicChapter).not.toHaveBeenCalled();
  expect(view).not.toHaveBeenCalled();
  act(() => viewer('reader'));
  expect(screen.queryByText('Test book')).toBeNull();
});

let client: QueryClient;
const initialReader = useReaderStore.getState();
const initialUser = useUserStore.getState();
const initialSettings = useSettingsStore.getState();
const item = { id: 'dcn-test', slug: 'dcn-test', source: 'damconuong', name: 'Test book' };
function viewer(role: User['role']) {
  useUserStore.setState({ user: { role, id: role } as User, isLoggedIn: true, hasCheckedSession: true, isRestoringSession: false });
}
beforeEach(() => {
  client = new QueryClient();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.spyOn(mangaApi, 'libraryHistory').mockResolvedValue([]);
  vi.spyOn(mangaApi, 'saveLibraryProgress').mockImplementation(async row => ({ ...row, synced:true }));
  const comments = api.libraryCommentApi('test');
  vi.spyOn(api, 'libraryCommentApi').mockReturnValue({ ...comments,
    getByManga: vi.fn().mockResolvedValue({ comments: [], has_more: false }) });
  const settings = initialSettings.settings;
  useSettingsStore.setState({ loaded: true, matureViewer: 'admin', settings: { ...settings, privacy: { ...settings.privacy, showMatureContent: true } } });
});
afterEach(() => {
  cleanup(); client.clear(); vi.restoreAllMocks();
  clearPendingLibrary();
  useReaderStore.setState(initialReader);
  useUserStore.setState(initialUser); useSettingsStore.setState(initialSettings);
});

it('opens an opted-in admin’s FMP title in the shared reader and closes it when 18+ is disabled', async () => {
  viewer('admin');
  useSettingsStore.setState({ loaded: true, matureViewer: 'admin' });
  const detail = vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue({
    ...detailFixture,
    chapters: [
      { token: 'fmp-ch-test-series--chap-2', name: 'Chapter 2', available: true },
      { token: 'fmp-ch-test-series--chap-1', name: 'Chapter 1', available: true },
    ],
  });
  const chapter = vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/fixture.jpg'] });
  const prefs = vi.spyOn(mangaApi, 'libraryPreferences').mockResolvedValue({ follow: [], bookmark: [] });
  const publicChapter = vi.spyOn(mangaApi, 'getChapter');
  openLibrary('/manga/fmp--test-series');
  expect(await screen.findByRole('link', { name: 'Đọc ngay' })).toHaveAttribute('href', '/chapter/fmp--test-series.fmp-ch-test-series--chap-1');
  expect(prefs).toHaveBeenCalledWith(expect.anything(), 'fmp:admin');
  expect(detail).toHaveBeenCalledWith('fmp:test-series', expect.anything());
  fireEvent.click(screen.getByText('Chương 1'));
  expect(await screen.findByAltText('Trang 1', {}, { timeout: 4000 })).toHaveAttribute('src', '/fixture.jpg');
  expect(chapter).toHaveBeenCalledWith('fmp-ch-test-series--chap-1', expect.anything());
  expect(publicChapter).not.toHaveBeenCalled();
  act(() => useSettingsStore.setState(({ settings }) => ({
    settings: { ...settings, privacy: { ...settings.privacy, showMatureContent: false } },
  })));
  expect(await screen.findByText('Browse')).toBeInTheDocument();
  expect(screen.queryByAltText('Trang 1')).toBeNull();
});

it.each([[131, 125], [45, 22]])('keeps chapter %i separate from its position %i', async (number, count) => {
  viewer('admin');
  const chapters = Array.from({ length: count }, (_, i) => {
    const label = i ? count - i : number;
    return { token: 'fmp-ch-series--chap-' + label, name: String(label), order: count - i, available: true };
  });
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue({ ...detailFixture, chapters });
  vi.spyOn(mangaApi, 'libraryPreferences').mockResolvedValue({ follow: [], bookmark: [] });
  vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/fixture.jpg'] });
  openLibrary('/manga/fmp--series');
  expect(await screen.findByText('Mới nhất · Chương ' + number)).toBeInTheDocument();
  fireEvent.click(screen.getByText(/Cũ.*Mới/));
  expect(screen.queryByText('Chương ' + count)).toBeNull();
  fireEvent.click(screen.getByText('Chương ' + number));
  expect(await screen.findByText('/chapter/fmp--series.fmp-ch-series--chap-' + number)).toBeInTheDocument();
  expect(await screen.findByText('Ch. ' + number)).toBeInTheDocument();
});

it('shows real FMP genres or marks missing genres without querying the other sources', () => {
  viewer('admin');
  const more = vi.spyOn(mangaApi, 'libraryMetadata');
  const book = { source: 'fapmanga', id: 'fmp-sample', name: 'Sample', category: [{slug: 'drama', name: 'Drama'}] };
  render(<QueryClientProvider client={client}><MemoryRouter>
    <MangaGrid manga={[adaptMangaItem(book), adaptMangaItem({ ...book, id: 'fmp-other', name: 'Other', category: [] })]} />
  </MemoryRouter></QueryClientProvider>);
  expect(screen.getByText('Drama')).toBeInTheDocument();
  expect(screen.getByText('Chưa phân loại')).toBeInTheDocument();
  expect(more).not.toHaveBeenCalled();
});

it('rejects a direct FMP chapter link before requesting data with a different viewer’s 18+ setting', async () => {
  viewer('admin');
  useSettingsStore.setState({ loaded: true, matureViewer: 'reader' });
  const detail = vi.spyOn(mangaApi, 'libraryDetail');
  const chapter = vi.spyOn(mangaApi, 'libraryChapter');
  openLibrary('/chapter/fmp--test-series.fmp-ch-test-series--chap-1');
  expect(await screen.findByText('Browse')).toBeInTheDocument();
  expect(detail).not.toHaveBeenCalled();
  expect(chapter).not.toHaveBeenCalled();
});

it('shows private cards only to confirmed admins without public QQ metadata queries', () => {
  viewer('admin');
  const lookup = vi.spyOn(mangaApi, 'getCardMetadata');
  render(<QueryClientProvider client={client}><MemoryRouter>
    <BrowseSourceTabs active="all" onChange={() => {}} />
    <MangaGrid manga={[adaptMangaItem(item)]} />
  </MemoryRouter></QueryClientProvider>);
  expect(screen.getByText('Dâm Cô Nương')).toBeInTheDocument();
  expect(screen.getByText('Test book').closest('a')).toHaveAttribute('href', '/manga/dcn--test');
  const link = screen.getByText('Test book').closest('a')!;
  expect(link.querySelector('.ed-card')).not.toBeNull();
  const prefetch = vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  const publicLookup = vi.spyOn(mangaApi, 'getDetail');
  fireEvent.focus(link);
  expect(prefetch).toHaveBeenCalledTimes(1);
  expect(publicLookup).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  act(() => viewer('moderator'));
  expect(screen.queryByText('Test book')).toBeNull();
  expect(screen.queryByText('Dâm Cô Nương')).toBeNull();
});

it('does not request private data on a direct reader URL with a reader account', () => {
  viewer('reader');
  const detail = vi.spyOn(mangaApi, 'libraryDetail');
  const chapter = vi.spyOn(mangaApi, 'libraryChapter');
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/library/test/abc']}>
    <Routes><Route path="/library/:book/:token" element={<LibraryPage />} /><Route path="/manga" element={<p>Browse</p>} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  expect(detail).not.toHaveBeenCalled();
  expect(chapter).not.toHaveBeenCalled();
});

it('separates public, combined admin and private source pagination snapshots', async () => {
  const call = vi.spyOn(mangaApi, 'getMixedBrowse').mockImplementation(async opts => ({
    data: { items: opts.libraryScope ? [item] : [], feed_snapshot: opts.libraryScope || 'public' },
  }));
  const options = (page: number, owner = '', only = false) => mixedBrowseOptions(client, mixedFilters(), true, page, owner, only);
  expect((await client.fetchQuery(options(1, 'admin'))).items).toHaveLength(1);
  await client.fetchQuery(options(1, 'admin', true));
  expect((await client.fetchQuery(options(1))).items).toHaveLength(0);
  await client.fetchQuery(options(2, 'admin'));
  await client.fetchQuery(options(2));
  expect(call.mock.calls[3][0].snapshot).toBe('all');
  expect(call.mock.calls[4][0].snapshot).toBe('public');
});

it('keeps the publication time on oneshots and identifies the translator separately', () => {
  const card = adaptMangaItem({ ...item, latest: 'Oneshot', updatedAt: new Date(Date.now()-7200000).toISOString(),
    uploader: 'Team', translator: true, category: [{name: 'Art'}, {name: 'Comedy'}] });
  expect(card.author).toBe('DCN, Team (dịch)');
  expect(adaptMangaItem({ ...item, author: ['Author'], uploader: 'Team' }).author).toBe('DCN, Author');
  viewer('admin');
  render(<QueryClientProvider client={client}><MemoryRouter>
    <MangaGrid manga={[card]} />
  </MemoryRouter></QueryClientProvider>);
  expect(screen.getByText('Oneshot - 2 giờ trước')).toBeInTheDocument();
  expect(screen.getByText('Comedy')).toBeInTheDocument();
});

it('shows only the shared loader until the complete detail and chapter list arrive', async () => {
  viewer('admin');
  client.setQueryData(['private-library', 'admin', 'card', 'test'], adaptMangaItem(item));
  vi.spyOn(mangaApi, 'libraryPreferences').mockResolvedValue({follow: [], bookmark: []});
  let finish!: () => void;
  vi.spyOn(mangaApi, 'libraryDetail').mockImplementation(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { ...detailFixture, author: ['Author'],
    chapters: [{name:'[Chap 1] Test', token:'dcn-ch-1', available:true,
      uploadDate:new Date(Date.now()-7200000).toISOString()}] };
  });
  openLibrary('/manga/dcn--test');
  expect(screen.getByRole('status', {name:'Đang tải chi tiết truyện'})).toBeInTheDocument();
  expect(screen.queryByRole('heading', {level:1})).toBeNull();
  expect(screen.queryByText('Theo dõi')).toBeNull();
  expect(document.querySelector('.animate-pulse')).toBeNull();
  await act(async () => finish());
  expect(await screen.findByText('DCN, Author')).toBeInTheDocument();
  expect(screen.queryByRole('status', {name:'Đang tải chi tiết truyện'})).toBeNull();
  expect(screen.getByRole('heading', {level:1})).toHaveTextContent('Test book');
  expect(screen.getByText('2 giờ trước')).toBeInTheDocument();
  expect(screen.getByText('- Test')).toBeInTheDocument();
});

it('shows known genres immediately from the same admin detail without another request', async () => {
  viewer('admin');
  const batch = vi.spyOn(mangaApi, 'libraryMetadata').mockResolvedValue([]);
  client.setQueryData(['private-library', 'admin', 'detail', 'test'], {
    ...detailFixture, category: [{ name: 'Adventure' }, { name: 'Art' }],
  });
  render(<QueryClientProvider client={client}><MemoryRouter>
    <MangaGrid manga={[adaptMangaItem(item)]} />
  </MemoryRouter></QueryClientProvider>);
  expect(screen.getByText('Adventure')).toBeInTheDocument();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  expect(batch).not.toHaveBeenCalled();
});

it('reuses resolved tags when the same admin opens an older cached grid', async () => {
  viewer('admin');
  const batch = vi.spyOn(mangaApi, 'libraryMetadata').mockResolvedValue([]);
  const grid = (resolved: boolean) => <QueryClientProvider client={client}><MemoryRouter>
    <MangaGrid manga={[adaptMangaItem({ ...item, tagsResolved: resolved,
      category: resolved ? [{name: 'Adventure'}, {name: 'Art'}] : [],
    })]} />
  </MemoryRouter></QueryClientProvider>;
  const view = render(grid(true));
  expect(screen.getByText('Adventure')).toBeInTheDocument();
  view.unmount();
  render(grid(false));
  expect(screen.getByText('Adventure')).toBeInTheDocument();
  expect(screen.getByText('Art')).toBeInTheDocument();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  expect(batch).not.toHaveBeenCalled();
});

it('batches visible card tags and leaves public lookups untouched', async () => {
  viewer('admin');
  let finish!: () => void;
  const batch = vi.spyOn(mangaApi, 'libraryMetadata').mockImplementation(async (books, signal, emit) => {
    const rows = books.map(book => ({
      id:'dcn-'+book, name:book, cover_url:'', category:[{name:'Adventure'}, {name:'Art'}],
    }));
    emit?.({ ...rows[0], detail: { ...detailFixture, id: rows[0].id, ttl: 140 } });
    await new Promise<void>(resolve => { finish = resolve; });
    return rows;
  });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: (entries: {isIntersecting: boolean}[]) => void) {}
    observe() { this.notify([{ isIntersecting: true }]); }
    unobserve() {}
    disconnect() {}
  });
  try {
    render(<QueryClientProvider client={client}><MemoryRouter>
      <MangaGrid manga={[adaptMangaItem(item), adaptMangaItem({...item, id:'dcn-another', slug:'dcn-another', name:'Other'}),
        adaptMangaItem({...item, id:'dcn-tag', slug:'dcn-tag', name:'Tag only', cardTags:['Studio'], tagsResolved:true})]} />
    </MemoryRouter></QueryClientProvider>);
    expect(screen.getByText('Studio')).toBeInTheDocument();
    expect(await screen.findByText('Adventure')).toBeInTheDocument();
    expect(batch.mock.calls[0][0]).toHaveLength(2);
    const detail = vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
    const key = ['private-library', 'admin', 'detail', batch.mock.calls[0][0][0]];
    expect(client.getQueryData(key)).toMatchObject(detailFixture);
    await client.fetchQuery({ queryKey: key, staleTime: 180_000, queryFn: () => mangaApi.libraryDetail('test', new AbortController().signal) });
    expect(detail).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(screen.getAllByText('Adventure')).toHaveLength(2));
    expect(batch).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});

it('delivers visible tags while the last card in a previous batch is still pending', async () => {
  viewer('admin');
  let finish!: () => void;
  const batch = vi.spyOn(mangaApi, 'libraryMetadata').mockImplementation(async (books, signal, emit) => {
    const rows = books.map(book => ({
      id: 'dcn-' + book, name: book, cover_url: '', category: [{name: 'Art'}, {name: 'Adventure'}],
    }));
    if (books.length === 12) {
      rows.slice(0, 11).forEach(row => emit?.(row));
      await new Promise<void>(resolve => { finish = resolve; });
    }
    return rows;
  });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: (entries: {isIntersecting: boolean}[]) => void) {}
    observe() { this.notify([{ isIntersecting: true }]); }
    unobserve() {}
    disconnect() {}
  });
  try {
    const cards = Array.from({length: 14}, (_, i) =>
      adaptMangaItem({...item, id: 'dcn-book-' + i, slug: 'dcn-book-' + i, name: 'Book ' + i}));
    render(<QueryClientProvider client={client}><MemoryRouter><MangaGrid manga={cards} /></MemoryRouter></QueryClientProvider>);
    await waitFor(() => expect(screen.getAllByText('Adventure')).toHaveLength(13));
    expect(batch.mock.calls.map(([books]) => books.length)).toEqual([12, 2]);
    expect(new Set(batch.mock.calls.flatMap(([books]) => books)).size).toBe(14);
    await act(async () => finish());
    await waitFor(() => expect(screen.getAllByText('Adventure')).toHaveLength(14));
  } finally { vi.unstubAllGlobals(); }
});

it('leaves the first source slots free on Home unless the notification menu opens', async () => {
  vi.useFakeTimers();
  try {
    viewer('admin');
    const checks = vi.spyOn(mangaApi, 'libraryUpdates').mockResolvedValue([]);
    function Bell({ defer }: { defer: boolean }) {
      useLibraryNotifications(defer);
      return null;
    }
    const view = render(<QueryClientProvider client={client}><Bell defer /></QueryClientProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(checks).not.toHaveBeenCalled();
    view.rerender(<QueryClientProvider client={client}><Bell defer={false} /></QueryClientProvider>);
    expect(checks).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(checks).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it('isolates private chapter alerts and their read receipts', async () => {
  const updates = vi.spyOn(mangaApi, 'libraryUpdates').mockImplementation(async (_, owner) => owner ? [] : [{
    type:'new_chapter', id:'dcn:demo', title:'Private alert', message:'Sample', read:false,
    createdAt:new Date().toISOString(), chapterId:'dcn--test.dcn-p-demo',
  }]);
  const edit = vi.spyOn(mangaApi, 'editLibraryUpdates').mockResolvedValue([]);
  function Bell() {
    const state = useLibraryNotifications();
    return <>{state.notifications.map(n =>
      <button key={n.id} onClick={() => state.markNotificationRead(n.id)}>{n.title}</button>)}</>;
  }
  viewer('reader');
  render(<QueryClientProvider client={client}><Bell /></QueryClientProvider>);
  expect(updates).not.toHaveBeenCalled();
  act(() => viewer('admin'));
  fireEvent.click(await screen.findByText('Private alert'));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
  expect(edit.mock.calls[0][0]).toEqual({ id:'dcn:demo', op:'read' });
  expect(useUserStore.getState().notifications.some(n => n.id === 'dcn:demo')).toBe(false);
  act(() => viewer('reader'));
  expect(screen.queryByText('Private alert')).toBeNull();
});


const progress = { manga_slug: 'dcn-test', manga_title: 'Test book', chapter_id: 'dcn-ch-1',
  chapter_name: 'Chương 1', page: 1, progress: 67, read_at: '2026-01-01T01:00:00Z' };

it('orders the reader menu numerically, retains decimals, and starts history on a short visit', async () => {
  viewer('admin');
  useReaderStore.setState({ mode: 'horizontal', currentPage: 0, showControls: true });
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue({ ...detailFixture, chapters: [
    { token: 'dcn-ch-10', name: 'Chap 10', available:true }, ...detailFixture.chapters,
    { token: 'dcn-ch-half', name: 'Chap 1.5', available:true },
  ] });
  vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/1.jpg'] });
  openLibrary('/chapter/dcn--test.dcn-ch-1');
  fireEvent.click(await screen.findByRole('button', { name: 'Danh sách chương' }));
  expect(screen.getAllByRole('button', { name: /^\d+(,\d+)?$/ }).map(b => b.textContent))
    .toEqual(['1', '1,5', '2', '10']);
  await waitFor(() => expect(mangaApi.saveLibraryProgress).toHaveBeenCalledWith(
    expect.objectContaining({ chapter_id: 'dcn-ch-1', page: 0 }), false));
});

it('loads only the next DCN manifest near the end and reuses it on navigation', async () => {
  viewer('admin');
  useReaderStore.setState({ mode: 'horizontal', currentPage: 0, showControls: true });
  useSettingsStore.setState(s => ({ settings: { ...s.settings, reader: { ...s.settings.reader, imageLoading: 'preload' } } }));
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  const read = vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/1.jpg','/2.jpg','/3.jpg','/4.jpg'] });
  openLibrary('/chapter/dcn--test.dcn-ch-1');
  await screen.findByRole('button', { name: 'Danh sách chương' });
  expect(read).toHaveBeenCalledTimes(1);
  act(() => useReaderStore.getState().setCurrentPage(2));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(read.mock.calls[1][0]).toBe('dcn-ch-2');
  expect(vi.mocked(mangaApi.saveLibraryProgress).mock.calls.some(([r]) => r.chapter_id === 'dcn-ch-2')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Danh sách chương' }));
  fireEvent.click(screen.getByRole('button', {name: '2'}));
  await screen.findByText('/chapter/dcn--test.dcn-ch-2');
  await waitFor(() => expect(mangaApi.saveLibraryProgress).toHaveBeenCalledWith(
    expect.objectContaining({ chapter_id: 'dcn-ch-2' }), false));
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps new and previous books when a full history request finishes after a save', async () => {
  viewer('admin');
  vi.spyOn(api.historyApi, 'getAll').mockResolvedValue({history:[]});
  let finish!: (items: typeof progress[]) => void;
  vi.mocked(mangaApi.libraryHistory).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<QueryClientProvider client={client}><MemoryRouter><HistoryPage /></MemoryRouter></QueryClientProvider>);
  await waitFor(() => expect(mangaApi.libraryHistory).toHaveBeenCalled());
  await act(async () => saveLibraryProgress(client, 'admin', { ...progress, client_read_at:new Date().toISOString() }, false));
  await act(async () => finish([{ ...progress, manga_title:'Earlier book', manga_slug:'dcn-other' }]));
  expect(await screen.findByText('Earlier book')).toBeInTheDocument();
  expect(screen.getByText('Test book')).toBeInTheDocument();
});

it('recovers a pending checkpoint after reload only for its owner and respects explicit deletion', async () => {
  viewer('admin');
  const row = { ...progress, client_read_at:new Date().toISOString(), pageOffset:0.3 };
  vi.mocked(mangaApi.saveLibraryProgress).mockReturnValueOnce(new Promise(() => {}));
  saveLibraryProgress(client, 'admin', row, true);
  expect(pendingLibraryRows('other')).toEqual([]);
  expect(pendingLibraryRows('admin')).toEqual([row]);
  client.clear();
  client = new QueryClient();
  recoverLibraryProgress(client, 'admin');
  await waitFor(() => expect(pendingLibraryRows('admin')).toEqual([]));
  expect(mangaApi.saveLibraryProgress).toHaveBeenLastCalledWith(row, false);
  expect(client.getQueryData(['private-library','admin','history','test'])).toEqual([{ ...row, synced:true }]);
  vi.spyOn(mangaApi, 'clearLibraryHistory').mockResolvedValue({});
  await removeLibraryHistory(client, 'admin', 'test');
  expect(client.getQueryData(['private-library','admin','history','test'])).toEqual([]);
});

it('retries unconfirmed reads on reconnect only for the original admin', async () => {
  const row = { ...progress, client_read_at: new Date().toISOString() };
  rememberLibraryRow('admin', row);
  viewer('reader');
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const network = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  render(<QueryClientProvider client={client}><ReadingHistorySync /></QueryClientProvider>);
  act(() => window.dispatchEvent(new Event('online')));
  expect(mangaApi.saveLibraryProgress).not.toHaveBeenCalled();
  network.mockReturnValue(false);
  act(() => viewer('admin'));
  expect(mangaApi.saveLibraryProgress).not.toHaveBeenCalled();
  network.mockReturnValue(true);
  act(() => window.dispatchEvent(new Event('online')));
  await waitFor(() => expect(pendingLibraryRows('admin')).toEqual([]));
  expect(mangaApi.saveLibraryProgress).toHaveBeenCalledTimes(1);
});

it('restores the saved page for a migrated DCN chapter without sending a reset to page zero', async () => {
  viewer('admin');
  useReaderStore.setState({ mode:'horizontal', currentPage:0 });
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue({ ...detailFixture, chapters: [
    { token:'dcn-p-new', legacyToken:'dcn-ch-1', name:'Chương 1', available:true },
  ] });
  vi.mocked(mangaApi.libraryHistory).mockResolvedValue([progress]);
  vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/1.jpg','/2.jpg','/3.jpg'] });
  openLibrary('/chapter/dcn--test.dcn-p-new');
  await waitFor(() => expect(useReaderStore.getState().currentPage).toBe(1));
  expect(mangaApi.saveLibraryProgress).not.toHaveBeenCalled();
});

it('refreshes a fresh but incomplete DCN list before treating a new notification as missing', async () => {
  viewer('admin');
  client.setQueryData(['private-library','admin','detail','test'], detailFixture);
  const newChapter = { token:'dcn-p-new', name:'Chapter 3', available:true };
  let finish!: () => void;
  const detail = vi.spyOn(mangaApi, 'libraryDetail').mockImplementation(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { ...detailFixture, chapters:[newChapter, ...detailFixture.chapters] };
  });
  const chapter = vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({pages:['/page.jpg']});
  openLibrary('/chapter/dcn--test.dcn-p-new');
  expect(screen.getByText('Đang tải chương...')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => finish());
  expect(await screen.findByRole('button', { name:'Chương trước' })).toBeInTheDocument();
  expect(screen.getAllByText(/^Ch\. 3/).length).toBeGreaterThan(0);
  expect(detail).toHaveBeenCalledTimes(1);
  expect(chapter).toHaveBeenCalledTimes(1);
});

it('resumes a DCN page and flushes a private checkpoint on pagehide', async () => {
  viewer('admin');
  useReaderStore.setState({ mode:'horizontal', currentPage:0 });
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/1.jpg','/2.jpg','/3.jpg'] });
  vi.mocked(mangaApi.libraryHistory).mockResolvedValue([progress]);
  const publicSave = vi.spyOn(initialReader, 'saveProgress');
  openLibrary('/chapter/dcn--test.dcn-ch-1');
  await waitFor(() => expect(useReaderStore.getState().currentPage).toBe(1));
  act(() => useReaderStore.getState().setCurrentPage(2));
  act(() => window.dispatchEvent(new Event('pagehide')));
  expect(mangaApi.saveLibraryProgress).toHaveBeenCalledWith(expect.objectContaining({
    manga_slug:'dcn-test', chapter_id:'dcn-ch-1', page:2, progress:100, manga_title:'Test book',
  }), true);
  expect(publicSave).not.toHaveBeenCalled();
  expect(useReaderStore.getState().readingProgress.admin?.['dcn-test']).toBeUndefined();
});

it('keeps the vertical page and offset when Back detaches the reader', async () => {
  viewer('admin');
  useReaderStore.setState({ mode:'vertical' });
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/1.jpg','/2.jpg','/3.jpg'] });
  openLibrary('/chapter/dcn--test.dcn-ch-1');
  await waitFor(() => expect(document.querySelectorAll('[data-reader-page]')).toHaveLength(3));
  document.querySelectorAll('[data-reader-page]').forEach((node, i) => {
    const top = (i-1)*1000-320;
    vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({ top, bottom:top+1000, height:1000 } as DOMRect);
  });
  fireEvent.scroll(window);
  cleanup();
  expect(mangaApi.saveLibraryProgress).toHaveBeenLastCalledWith(expect.objectContaining({
    manga_slug:'dcn-test', chapter_id:'dcn-ch-1', page:1, pageOffset:0.32,
  }), true);
});

it('captures a final DCN fling before Back even when the browser has not emitted scroll', async () => {
  viewer('admin');
  useReaderStore.setState({ mode: 'vertical' });
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/a.jpg', '/b.jpg', '/c.jpg'] });
  openLibrary('/chapter/dcn--test.dcn-ch-1');
  await waitFor(() => expect(mangaApi.saveLibraryProgress).toHaveBeenCalled());
  document.querySelectorAll('[data-reader-page]').forEach((node, i) => {
    const top = (i - 1) * 2000 - 750;
    vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({ top, bottom: top + 2000, height: 2000 } as DOMRect);
  });
  cleanup();
  expect(mangaApi.saveLibraryProgress).toHaveBeenLastCalledWith(expect.objectContaining({
    manga_slug: 'dcn-test', page: 1, pageOffset: 0.375,
  }), true);
});

it('waits for the current DCN checkpoint instead of anchoring to a stale history list', async () => {
  viewer('admin');
  useReaderStore.setState({ mode: 'vertical' });
  client.setQueryData(['private-library', 'admin', 'history', ''], [{ ...progress, page: 0, progress: 0 }]);
  let resolve!: (rows: typeof progress[]) => void;
  vi.mocked(mangaApi.libraryHistory).mockImplementation(() => new Promise(done => { resolve = done; }));
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  vi.spyOn(mangaApi, 'libraryChapter').mockResolvedValue({ pages: ['/a.jpg', '/b.jpg', '/c.jpg'] });
  openLibrary('/chapter/dcn--test.dcn-ch-1');
  await waitFor(() => expect(document.querySelectorAll('[data-reader-page]')).toHaveLength(3));
  const target = document.querySelector('[data-reader-page="1"]')!;
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 1000, height: 2000, bottom: 3000 } as DOMRect);
  const fresh = { ...progress, page: 1, pageOffset: 0.375 };
  await act(async () => resolve([fresh]));
  await waitFor(() => expect(window.scrollTo).toHaveBeenCalledWith(0, 1750));
  expect(mangaApi.saveLibraryProgress).not.toHaveBeenCalled();
});

it('links history and the detail action to the last DCN chapter and hides it on role loss', async () => {
  viewer('admin');
  vi.mocked(mangaApi.libraryHistory).mockResolvedValue([progress]);
  vi.spyOn(api.historyApi, 'getAll').mockResolvedValue({history:[]});
  vi.spyOn(mangaApi, 'libraryPreferences').mockResolvedValue({follow:[], bookmark:[]});
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  openLibrary('/manga/dcn--test');
  const path = '/chapter/dcn--test.dcn-ch-1';
  expect(await screen.findByRole('link', { name:'Đọc tiếp' })).toHaveAttribute('href',path);
  cleanup();
  render(<QueryClientProvider client={client}><MemoryRouter><HistoryPage /></MemoryRouter></QueryClientProvider>);
  expect((await screen.findByText('Test book')).closest('a')).toHaveAttribute('href',path);
  act(() => viewer('reader'));
  expect(screen.queryByText('Test book')).toBeNull();
});

it('uses the common reader failure and retry controls when DCN returns no pages', async () => {
  viewer('admin');
  vi.spyOn(mangaApi, 'libraryDetail').mockResolvedValue(detailFixture);
  const url = 'https://damconuong.cafe/truyen/test/chap-2';
  const chapter = vi.spyOn(mangaApi, 'libraryChapter')
    .mockRejectedValueOnce(Object.assign(new Error('Unavailable'), { status:503 }))
    .mockResolvedValueOnce({ pages:[], availability:'source_reader', source_url:url })
    .mockResolvedValue({ pages: ['/recovered.jpg'] });
  openLibrary('/chapter/dcn--test.dcn-ch-2');
  expect(await screen.findByRole('alert', {}, { timeout:3000 })).toHaveTextContent('Chưa tải được chương');
  expect(screen.getByRole('link')).toHaveAttribute('href','/');
  expect(screen.queryByText(/trình đọc của nguồn|Mở chương trên DCN/)).not.toBeInTheDocument();
  expect(chapter).toHaveBeenCalledTimes(2);
  expect(mangaApi.saveLibraryProgress).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', {name: 'Thử tải lại chương'}));
  expect(await screen.findByAltText('Trang 1')).toHaveAttribute('src','/recovered.jpg');
  expect(chapter).toHaveBeenCalledTimes(3);
});
