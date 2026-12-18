import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { mangaApi } from '@/lib/api';
import { useMangaDetail } from '@/hooks/useApi';
import type { Manga } from '@/types/manga';
import MangaCard from './MangaCard';

vi.mock('@/hooks/useCardMetadata', () => ({ useCardMetadata: (item: Manga) => item }));
vi.mock('@/hooks/useCardChapter', () => ({ useCardChapter: (item: Manga) => item }));
vi.mock('@/components/ui/OptimizedImage', () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('uses one first-page request for MangaDex card intent and the opened detail route', async () => {
  const client = new QueryClient();
  const id = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const request = vi.spyOn(mangaApi, 'getMangaDexDetail').mockResolvedValue({ manga: {
    title: 'Ready', chapters: [{ id: '66666666-6666-4666-8666-666666666666', chapter: '1' }],
  } });
  const item = { id, source: 'mangadex', title: 'Ready', cover: '/no-cover.svg', status: 'ongoing',
    genres: [], tags: [], chapters: [], rating: 0, views: 0 } as Manga;
  function Detail() {
    const { data } = useMangaDetail(id, { maxMangaDexChapters: 100 });
    return <p>{data?.chapters.length}</p>;
  }
  render(<QueryClientProvider client={client}><MemoryRouter><Routes>
    <Route path="/" element={<MangaCard manga={item} />} />
    <Route path="*" element={<Detail />} />
  </Routes></MemoryRouter></QueryClientProvider>);
  const link = screen.getByRole('link');
  fireEvent.mouseDown(link, { button: 0 });
  expect(request).toHaveBeenCalledWith(id, 100, 'vi', expect.anything());
  fireEvent.focus(link);
  fireEvent.click(link);
  expect(await screen.findByText('1')).toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(1);
  client.clear();
});

it.each(['mouseEnter', 'focus', 'touchStart'] as const)('reuses every chapter from the %s prefetch on opening QQ detail', async intent => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const request = vi.spyOn(mangaApi, 'getDetail').mockResolvedValue({ data: { item: {
    slug: 'ready-12345', name: 'Ready book', source: 'truyenqq', status: 'ongoing',
    chapters: [{ server_name: 'QQ', server_data: [1, 2, 3].map(n => ({ chapter_name: String(n),
      chapter_api_data: '/api/manga/chapter/qq--ready-12345--' + n })) }],
  } } });
  const item = { id: 'ready-12345', slug: 'ready-12345', source: 'truyenqq', title: 'Ready book',
    cover: '/no-cover.svg', status: 'ongoing', genres: [], tags: [], chapters: [], rating: 0, views: 0 } as Manga;
  function Detail() {
    const { data } = useMangaDetail('ready-12345');
    return <div data-testid="chapters">{data?.chapters.map(ch => ch.number).join(',')}</div>;
  }
  render(<QueryClientProvider client={client}><MemoryRouter><Routes>
    <Route path="/" element={<MangaCard manga={item} />} />
    <Route path="/manga/ready-12345" element={<Detail />} />
  </Routes></MemoryRouter></QueryClientProvider>);
  fireEvent[intent](screen.getByRole('link'));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  fireEvent.click(screen.getByRole('link'));
  await waitFor(() => expect(screen.getByTestId('chapters')).toHaveTextContent('3,2,1'));
  expect(request).toHaveBeenCalledTimes(1);
  client.clear();
});

it.each(['default', 'horizontal', 'compact'] as const)('does not fetch a QQ detail while swiping over a %s card or passing it with the mouse', async variant => {
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const request = vi.spyOn(mangaApi, 'getDetail').mockResolvedValue({ data: { item: { slug: 'ready-12345', chapters: [] } } });
  const item = { id: 'ready-12345', slug: 'ready-12345', source: 'truyenqq', title: 'Ready',
    cover: '/no-cover.svg', status: 'ongoing', genres: [], tags: [], chapters: [], rating: 0, views: 0 } as Manga;
  render(<QueryClientProvider client={client}><MemoryRouter><MangaCard manga={item} variant={variant} /></MemoryRouter></QueryClientProvider>);
  const link = screen.getByRole('link');
  fireEvent.touchStart(link, { touches: [{ clientX: 50, clientY: 100 }] });
  fireEvent.touchMove(link, { touches: [{ clientX: 51, clientY: 60 }] });
  fireEvent.touchEnd(link);
  fireEvent.mouseEnter(link);
  fireEvent.mouseLeave(link);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(request).not.toHaveBeenCalled();
  // A real short tap still starts the normal shared detail read immediately.
  fireEvent.touchStart(link, { touches: [{ clientX: 50, clientY: 100 }] });
  fireEvent.touchEnd(link);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(request).toHaveBeenCalledTimes(1);
  client.clear();
});

it('limits speculative detail reads across cards and lets a deliberate tap through', () => {
  const client = new QueryClient();
  const request = vi.spyOn(mangaApi, 'getDetail').mockImplementation(() => new Promise(() => {}));
  const item = { source: 'truyenqq', title: 'Ready', cover: '/no-cover.svg', status: 'ongoing',
    genres: [], tags: [], chapters: [], rating: 0, views: 0 } as Manga;
  render(<QueryClientProvider client={client}><MemoryRouter>
    {[1, 2, 3].map(n => <MangaCard key={n} manga={{ ...item, id: 'ready-' + n }} />)}
  </MemoryRouter></QueryClientProvider>);
  const cards = screen.getAllByRole('link');
  cards.forEach(card => fireEvent.focus(card));
  expect(request).toHaveBeenCalledTimes(2);
  fireEvent.mouseDown(cards[2], { button: 0 });
  expect(request).toHaveBeenCalledTimes(3);
  client.clear();
});

it('discards unstarted detail prefetches when the card unmounts during a scroll', async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const request = vi.spyOn(mangaApi, 'getDetail');
  const item = { id: 'ready-12345', source: 'truyenqq', title: 'Ready', cover: '/no-cover.svg',
    status: 'ongoing', genres: [], tags: [], chapters: [], rating: 0, views: 0 } as Manga;
  const view = render(<QueryClientProvider client={client}><MemoryRouter><MangaCard manga={item} /></MemoryRouter></QueryClientProvider>);
  fireEvent.touchStart(screen.getByRole('link'));
  view.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(request).not.toHaveBeenCalled();
  client.clear();
});
