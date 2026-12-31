import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ChapterReader from './ChapterReader';
import { useReaderStore } from '@/store/readerStore';
import { mangaApi } from '@/lib/api';
import { notificationReaderState, writeReaderMetaToStorage } from '@/lib/readerMetadata';
import type { Notification } from '@/types/manga';
import * as imageCache from '@/lib/coverCache';
import * as mangaDexImages from '@/lib/mangaDexImages';

const chapter = vi.hoisted(() => ({ result: {} as any, retry: vi.fn() }));
vi.mock('@/hooks/useApi', () => ({ useChapter: () => chapter.result }));
vi.mock('@/hooks/useReaderProgress', () => ({ useReaderProgress: vi.fn() }));
vi.mock('@/store/userStore', () => ({ useUserStore: () => ({ user: { role: 'admin' }, isLoggedIn: true }) }));
vi.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: any) => select({ settings: { reader: { imageLoading: 'lazy' }, privacy: { silentViewTracking: true } } }) }));
vi.mock('@/lib/api', () => ({ mangaApi: { getDetail: vi.fn(), getChapter: vi.fn(), getMangaDexDetail: vi.fn(), getMangaDexChapterParent: vi.fn() } }));
vi.mock('@/components/reader/ReaderImage', () => ({ default: ({ index, onVisible }: any) => <button data-testid={`reader-image-${index}`} onClick={() => onVisible?.(index)}>Page</button> }));
vi.mock('@/components/manga/CommentSection', () => ({ default: () => null }));
vi.mock('@/components/reader/ReaderSettings', () => ({ default: () => null }));

const slug = 'reader-comic-123';
const id = (number: number) => `qq--${slug}--${number}`;
const chapters = [0, 1, 2].map(number => ({ id: id(number), number, title: `Chương ${number}` }));
let client: QueryClient;
const Location = () => <output data-testid="location">{useLocation().pathname}</output>;
function open(number: number) {
  openReader(id(number));
}
function openReader(chapterId: string, notification?: Notification) {
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[{
    pathname: '/chapter/' + chapterId, state: notificationReaderState(notification),
  }]}>
    <Location /><Routes><Route path="/chapter/:id" element={<ChapterReader />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
}
beforeEach(() => {
  vi.spyOn(mangaDexImages, 'loadMangaDexChapterPages').mockResolvedValue(['/page.jpg']);
  chapter.retry.mockReset();
  chapter.result = { data: { pages: ['https://images.example/page.jpg'], raw: { data: { item: {} } } },
    isLoading: false, isFetching: false, error: null, refetch: chapter.retry };
  localStorage.clear(); sessionStorage.clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal('scrollTo', vi.fn());
  vi.mocked(mangaApi.getDetail).mockReset().mockResolvedValue({ data: { item: {
    slug, name: 'Reader comic', source: 'truyenqq', chapters: [{ server_name: 'TruyenQQ', server_data: chapters.map(ch => ({ chapter_name: String(ch.number), chapter_api_data: `/api/manga/chapter/${ch.id}` })) }],
  } } });
});

const mangaId = 'b1111111-1111-4111-8111-111111111111';
const first = 'b2222222-2222-4222-8222-222222222222';
const second = 'b3333333-3333-4333-8333-333333333333';
const third = 'b4444444-4444-4444-8444-444444444444';
it('recovers a c4 MangaDex parent, saves under its UUID and restores navigation after reopening', async () => {
  const { useReaderProgress } = await import('@/hooks/useReaderProgress');
  const parent = 'c4ca02fb-8378-433b-8049-fbbea5d25cba';
  const lookup = vi.mocked(mangaApi.getMangaDexChapterParent).mockReset().mockResolvedValue({
    mangaId: parent, number: '2', title: 'Series', chapterTitle: '',
  });
  vi.mocked(mangaApi.getMangaDexDetail).mockReset().mockResolvedValue({ manga: {
    chapters: [first, second, third].map((id, i) => ({ id, chapter: String(i + 1), group: i === 1 ? 'B' : 'A' })),
  } });
  openReader(second);
  await screen.findByRole('button', { name: 'Chương sau' });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(useReaderProgress).toHaveBeenLastCalledWith(expect.objectContaining({
    manga: parent, mangaId: parent, chapter: second, chapterName: 'Chương 2', totalPages: 1,
  }));
  cleanup(); client.clear(); sessionStorage.clear();
  openReader(second);
  expect(screen.getByRole('button', { name: 'Chương trước' })).toBeInTheDocument();
  expect(screen.getAllByText(/^Ch\. 2/).length).toBeGreaterThan(0);
  expect(lookup).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Chương sau' }));
  expect(screen.getByTestId('location')).toHaveTextContent('/chapter/' + third);
});
const release: Notification = {
  id:'n', type:'new_chapter', title:'Chương mới: Test series', message:'Chương 3.5 đã được cập nhật!',
  mangaId:'mangadex:' + mangaId, chapterId:third, read:false, createdAt:'2026-12-10T10:00:00Z',
};
it('opens a MangaDex notification on a cold device, even before the new chapter reaches detail', async () => {
  const detail = vi.mocked(mangaApi.getMangaDexDetail).mockReset().mockResolvedValue({manga:{
    chapters:[{id:first, chapter:'1'},{id:second, chapter:'2'}],
  }});
  openReader(third, release);
  expect(screen.getAllByText(/^Ch\. 3,5/).length).toBeGreaterThan(0);
  expect(screen.getByText('Test series')).toBeInTheDocument();
  const prev = await screen.findByRole('button', {name:'Chương trước'});
  expect(detail).toHaveBeenCalledWith(mangaId,'all','vi',expect.anything());
  expect(detail).toHaveBeenCalledTimes(1);
  expect(mangaApi.getDetail).not.toHaveBeenCalled();
  fireEvent.click(prev);
  expect(screen.getByTestId('location')).toHaveTextContent('/chapter/' + second);
});

it('keeps older chapters usable from storage while a new MangaDex release refreshes', async () => {
  writeReaderMetaToStorage([second], {mangaId, mangaSlug:mangaId,
    chapters:[{id:first,number:1,title:'One'},{id:second,number:2,title:'Two'}]});
  vi.mocked(mangaApi.getMangaDexDetail).mockReset().mockImplementation(() => new Promise(() => {}));
  openReader(third, release);
  expect(screen.getByRole('button',{name:'Chương trước'})).toBeInTheDocument();
  expect(screen.queryByText(/Ch\. \?/)).not.toBeInTheDocument();
});

it('allows previous chapters across translation groups when opening a new release', async () => {
  vi.mocked(mangaApi.getMangaDexDetail).mockReset().mockResolvedValue({manga:{
    chapters:[{id:second,chapter:'2',group:'Team A'},{id:third,chapter:'3.5',group:'Team B'}],
  }});
  openReader(third, release);
  fireEvent.click(await screen.findByRole('button',{name:'Chương trước'}));
  expect(mangaDexImages.loadMangaDexChapterPages).toHaveBeenCalledWith(second);
  expect(screen.getByTestId('location')).toHaveTextContent('/chapter/' + second);
});

it('keeps a real QQ release linked to the canonical comic even on an old follow slug', async () => {
  openReader(id(3), {...release, mangaId:'old-title', chapterId:id(3)});
  fireEvent.click(await screen.findByRole('button',{name:'Chương trước'}));
  expect(mangaApi.getDetail).toHaveBeenCalledWith(slug, expect.any(AbortSignal));
  expect(screen.getByTestId('location')).toHaveTextContent('/chapter/' + id(2));
});
const initialReader = useReaderStore.getState();
afterEach(() => { cleanup(); client.clear(); useReaderStore.setState(initialReader); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('updates vertical progress without rendering the chapter on every touch or scroll and still supports swipes', async () => {
  const { useReaderProgress } = await import('@/hooks/useReaderProgress');
  useReaderStore.setState({ mode: 'vertical', currentPage: 0, showControls: true, showProgressBar: true });
  chapter.result.data.pages = Array.from({length:50}, (_,i)=>'/img/' + i);
  open(1);
  await screen.findByRole('button', {name: 'Chương sau'});
  const old = Object.getOwnPropertyDescriptor(document.documentElement,'scrollHeight');
  Object.defineProperty(document.documentElement,'scrollHeight', {configurable:true, value:innerHeight + 1000});
  const target = screen.getByTestId('reader-image-0');
  const before = vi.mocked(useReaderProgress).mock.calls.length;
  try {
    fireEvent.touchStart(target, {touches:[{clientX:280,clientY:30}]});
    for (let i = 1; i <= 20; ++i) {
      vi.stubGlobal('scrollY', i * 10);
      fireEvent.scroll(window);
    }
    await waitFor(() => expect(document.querySelector<HTMLElement>('.manga-gradient')?.style.width).toBe('20%'));
    expect(vi.mocked(useReaderProgress).mock.calls.length).toBe(before);
    act(() => useReaderStore.setState({mode:'horizontal', pageDirection:'ltr'}));
    const page = screen.getByTestId('reader-image-0');
    fireEvent.touchStart(page, {touches:[{clientX:280,clientY:30}]});
    fireEvent.touchEnd(page, {changedTouches:[{clientX:50,clientY:30}]});
    expect(useReaderStore.getState().currentPage).toBe(1);
  } finally {
    if (old) Object.defineProperty(document.documentElement,'scrollHeight',old);
    else Reflect.deleteProperty(document.documentElement,'scrollHeight');
  }
});

it('leaves vertical native preloads to the real page images and keeps horizontal preloading', async () => {
  const images: HTMLImageElement[] = [];
  vi.stubGlobal('Image', class { constructor() { const img = document.createElement('img'); images.push(img); return img; } });
  useReaderStore.setState({ mode: 'vertical', currentPage: 0 });
  chapter.result.data.pages = [1, 2, 3, 4].map(n => 'https://cdn.example/reader/' + n + '.webp');
  open(1);
  await act(async () => {});
  expect(images).toHaveLength(0);
  act(() => useReaderStore.setState({ mode: 'horizontal', currentPage: 0 }));
  expect(images.map(img => img.src)).toEqual(chapter.result.data.pages.slice(1, 3));
});

it('releases distant preload jobs on a jump without restarting nearby downloads', async () => {
  useReaderStore.setState({ mode: 'vertical', currentPage: 0 });
  vi.stubGlobal('URL', class extends URL { static createObjectURL = vi.fn(); static revokeObjectURL = vi.fn(); });
  const stops = new Map<string, ReturnType<typeof vi.fn>>();
  const warm = vi.spyOn(imageCache, 'warmReaderImages').mockImplementation(([url]) => {
    const stop = vi.fn();
    stops.set(url, stop);
    return stop;
  });
  const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
  const pages = Array.from({ length: 30 }, (_, n) => api + '/api/manga/truyenqq/image/reader-comic-123/1/' + (n + 1));
  chapter.result.data.pages = pages;
  open(1);
  await waitFor(() => expect(stops.has(pages[0])).toBe(true));
  fireEvent.click(screen.getByTestId('reader-image-17'));
  expect(stops.get(pages[0])).toHaveBeenCalledTimes(1);
  expect(stops.has(pages[18])).toBe(true);
  fireEvent.click(screen.getByTestId('reader-image-18'));
  expect(stops.get(pages[18])).not.toHaveBeenCalled();
  expect(warm.mock.calls.filter(([urls]) => urls.includes(pages[19]))).toHaveLength(1);
});

it.each(['vertical', 'webtoon'] as const)('anchors mobile %s comments across late image loads until the reader takes over', async mode => {
  vi.stubGlobal('innerWidth', 390);
  useReaderStore.setState({ mode, showControls:true });
  open(1);
  const target = document.querySelector('.scroll-mt-16') as HTMLElement;
  const jump = vi.fn();
  target.scrollIntoView = jump;
  fireEvent.click(screen.getByRole('button', { name:'Bình luận' }));
  expect(jump).toHaveBeenCalledWith({ block:'start', behavior:'instant' });
  const page = screen.getByTestId('reader-image-0');
  fireEvent.load(page);
  await waitFor(() => expect(jump.mock.calls.length).toBeGreaterThan(1));
  fireEvent.touchStart(window);
  jump.mockClear();
  fireEvent.load(page);
  await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  expect(jump).not.toHaveBeenCalled();
  const input = document.createElement('textarea');
  target.appendChild(input);
  fireEvent.keyDown(input, { key:'c' });
  expect(jump).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key:'c' });
  expect(jump).toHaveBeenCalledTimes(1);
});

it.each([
  ['vertical', false], ['vertical', true], ['horizontal', false], ['horizontal', true],
] as const)('preloads at most the first next-chapter image in %s and respects saveData=%s', async (mode, saveData) => {
  useReaderStore.setState({ mode, currentPage: 0 });
  const previousConnection = Object.getOwnPropertyDescriptor(navigator, 'connection');
  Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData, effectiveType: '4g' } });
  try {
    vi.stubGlobal('URL', class extends URL { static createObjectURL = vi.fn();static revokeObjectURL = vi.fn(); });
    const warm = vi.spyOn(imageCache, 'warmReaderImages').mockImplementation(() => vi.fn());
    vi.mocked(mangaApi.getChapter).mockReset().mockResolvedValue({ data: { item: { chapter_image: [
      { image_file: `/api/manga/truyenqq/image/${slug}/2/1` }, { image_file: `/api/manga/truyenqq/image/${slug}/2/2` },
    ] } } });
    const api = import.meta.env.VITE_API_URL || 'http://localhost:8000';
    chapter.result.data.pages = Array.from({ length: 5 }, (_, n) => `${api}/api/manga/truyenqq/image/${slug}/1/${n + 1}`);
    open(1);
    await waitFor(() => expect(mangaApi.getDetail).toHaveBeenCalled());
    if (mode === 'horizontal') act(() => useReaderStore.setState({ currentPage: 3 }));
    else fireEvent.click(screen.getByTestId('reader-image-3'));
    await waitFor(() => expect(mangaApi.getChapter).toHaveBeenCalledTimes(1));
    await act(async () => {});
    const next = `${api}/api/manga/truyenqq/image/${slug}/2/1`;
    if (mode === 'horizontal') {
      const ahead = chapter.result.data.pages[4];
      expect(warm.mock.calls.filter(([urls]) => urls.includes(ahead))).toHaveLength(saveData ? 0 : 1);
    }
    const nextCalls = warm.mock.calls.filter(([urls]) => urls.includes(next));
    expect(nextCalls).toHaveLength(saveData ? 0 : 1);
    if (!saveData) expect(nextCalls[0][0]).toEqual([next]);
    if (mode === 'horizontal') act(() => useReaderStore.setState({ currentPage: 4 }));
    else fireEvent.click(screen.getByTestId('reader-image-4'));
    await act(async () => {});
    expect(mangaApi.getChapter).toHaveBeenCalledTimes(1);
  } finally {
    if (previousConnection) Object.defineProperty(navigator, 'connection', previousConnection);
    else Reflect.deleteProperty(navigator, 'connection');
  }
});

it('offers recovery for a temporary source outage instead of claiming the next chapter is missing', async () => {
  chapter.result.data = undefined;
  chapter.result.error = Object.assign(new Error('temporary source outage'), { status: 503 });
  open(2);
  expect(screen.getByRole('alert')).toHaveTextContent('Chưa tải được chương');
  expect(screen.queryByText('Không tìm thấy chương này.')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Thử tải lại chương' }));
  expect(chapter.retry).toHaveBeenCalledTimes(1);
});

it('reserves the missing chapter message for an actual 404', () => {
  chapter.result.data = undefined;
  chapter.result.error = Object.assign(new Error('missing'), { status: 404 });
  open(2);
  expect(screen.getByRole('alert')).toHaveTextContent('Không tìm thấy chương này.');
  expect(screen.queryByRole('button', { name: 'Thử tải lại chương' })).not.toBeInTheDocument();
});

it('keeps the loading state during recovery instead of flashing a missing chapter', () => {
  chapter.result.data = undefined;
  chapter.result.isFetching = true;
  open(2);
  expect(screen.getByText('Đang tải chương...')).toBeInTheDocument();
  expect(screen.queryByText('Không tìm thấy chương này.')).not.toBeInTheDocument();
});

it('cold-mounts a QQ chapter without browser history state and restores next/previous from the verified list', async () => {
  open(1);
  await waitFor(() => expect(mangaApi.getDetail).toHaveBeenCalledWith(slug, expect.any(AbortSignal)));
  const next = await screen.findByRole('button', { name: 'Chương sau' });
  expect(screen.getByRole('button', { name: 'Chương trước' })).toBeInTheDocument();
  expect(screen.queryByText('Chương ?')).not.toBeInTheDocument();
  fireEvent.click(next);
  expect(screen.getByTestId('location')).toHaveTextContent(`/chapter/${id(2)}`);
});

it('keeps chapter zero navigation available immediately from shared metadata while its background refresh is pending', async () => {
  writeReaderMetaToStorage([id(1)], { mangaSlug: slug, mangaTitle: 'Reader comic', chapters });
  sessionStorage.clear();
  vi.mocked(mangaApi.getDetail).mockImplementation(() => new Promise(() => {}));
  open(0);
  expect(screen.getByRole('button', { name: 'Chương sau' })).toBeInTheDocument();
  expect(screen.queryByText('Chương ?')).not.toBeInTheDocument();
  expect(mangaApi.getDetail).not.toHaveBeenCalled();
});
