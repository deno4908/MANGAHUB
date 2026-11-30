import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mangaApi } from '@/lib/api';
import { useMangaStore } from '@/store/mangaStore';
import BrowseManga from './BrowseManga';

vi.mock('@/components/manga/FilterPanel', () => ({ default: () => <button onClick={() => useMangaStore.getState().setFilter('sort', 'latest')}>Sort latest</button> }));
vi.mock('@/components/manga/MangaGrid', () => ({ default: ({ manga }: any) => <div data-testid="cards">{manga.map((m: any) => m.title).join(',')}</div> }));
let client: QueryClient;
beforeEach(() => {
  useMangaStore.getState().resetFilters();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); });
function payload(page: number) { return { data: { feed_snapshot: 'same-global-order', items: Array.from({ length: 24 }, (_, i) => ({
  id: i % 2 ? `qq-${page}-${i}-123` : `mdx-${page}-${i}`, slug: `title-${page}-${i}-123`,
  name: `Title ${page}-${i}`, source: i % 2 ? 'truyenqq' : 'mangadex',
})), params: { pagination: { currentPage: page, totalItemsPerPage: 24, totalItems: 240 } } } }; }
function Location() {
  const navigate = useNavigate();
  return <><span data-testid="url">{useLocation().search}</span><button onClick={() => navigate(-1)}>Back</button></>;
}
function show(url = '/manga?source=all') {
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}><BrowseManga /><Location /></MemoryRouter></QueryClientProvider>);
}

it('opens the shared catalog by default, initializes filters from an empty URL and keeps QQ explicitly selectable', async () => {
  useMangaStore.getState().setFilter('sort', 'latest');
  const api = vi.spyOn(mangaApi, 'getMixedBrowse').mockImplementation(async opts => payload(opts.page));
  vi.spyOn(mangaApi, 'getCategories').mockResolvedValue({ data: { items: [] } });
  const qq = vi.spyOn(mangaApi, 'getOTruyenFiltered').mockResolvedValue(payload(1));
  show('/manga');
  await screen.findByTestId('cards');
  expect(screen.getByRole('button', { name: 'Tất cả truyện' })).toHaveAttribute('aria-pressed', 'true');
  expect(api).toHaveBeenCalledWith(expect.objectContaining({ sort: 'popular', page: 1 }));
  expect(useMangaStore.getState().filters.sort).toBe('popular');
  expect(qq).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'TruyenQQ' }));
  await waitFor(() => expect(screen.getByTestId('url')).toHaveTextContent('source=truyenqq'));
  expect(screen.getByRole('button', { name: 'TruyenQQ' })).toHaveAttribute('aria-pressed', 'true');
  await waitFor(() => expect(qq).toHaveBeenCalled());
});

it('waits for the unified response, keeps server order and pages using the same selection', async () => {
  let finish!: (value: unknown) => void;
  const api = vi.spyOn(mangaApi, 'getMixedBrowse').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementation(async opts => payload(opts.page));
  const qq = vi.spyOn(mangaApi, 'getOTruyenFiltered');
  const mdx = vi.spyOn(mangaApi, 'getMangaDexLatestFeed');
  show();
  expect(screen.queryByTestId('cards')).not.toBeInTheDocument();
  await act(async () => finish(payload(1)));
  await screen.findByTestId('cards');
  expect(screen.getByTestId('cards').textContent?.split(',')).toHaveLength(24);
  expect(screen.getByTestId('cards').textContent).toMatch(/^Title 1-0,Title 1-1,Title 1-2/);
  const page2 = screen.getAllByRole('button', { name: 'Trang 2' })[0];
  fireEvent.click(page2);
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ page: 2, snapshot: 'same-global-order' })));
  await waitFor(() => expect(screen.getByTestId('cards')).toHaveTextContent('Title 2-0'));
  expect(qq).not.toHaveBeenCalled(); expect(mdx).not.toHaveBeenCalled();
});

it('applies all filters to both sources, resets pages on filter change and restores Back navigation', async () => {
  const api = vi.spyOn(mangaApi, 'getMixedBrowse').mockImplementation(async opts => payload(opts.page));
  show('/manga?source=all&page=5&genre=action,isekai&status=ongoing&year=2026&minRating=4&q=hello');
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ page: 5, genreSlugs: ['action', 'isekai'],
    status: 'ongoing', year: 2026, minRating: 4, keyword: 'hello', sort: 'popular' })));
  fireEvent.click(screen.getByRole('button', { name: 'Sort latest' }));
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ page: 1, sort: 'latest', snapshot: '' })));
  expect(screen.getByTestId('url')).not.toHaveTextContent('page=5');
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  await waitFor(() => expect(useMangaStore.getState().filters.sort).toBe('popular'));
  expect(screen.getByTestId('url')).toHaveTextContent('page=5');
});
