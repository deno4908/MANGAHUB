import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { mangaApi } from '@/lib/api';
import { MANGADEX_TAGS } from '@/lib/mangaDexTags';
import { QQ_GENRES } from '@/lib/truyenqqGenres';
import * as library from '@/hooks/usePrivateLibrary';
import { useMangaStore } from '@/store/mangaStore';
import { useSettingsStore } from '@/store/settingsStore';
import FilterPanel from './FilterPanel';

let client: QueryClient;
function mature(value: boolean) {
  useSettingsStore.setState(state => ({ settings: { ...state.settings,
    privacy: { ...state.settings.privacy, showMatureContent: value } } }));
}
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useMangaStore.getState().resetFilters();
  mature(false);
  vi.spyOn(mangaApi, 'getCategories').mockResolvedValue({ data: { items: [
    { slug: 'action', name: 'Action' }, { slug: 'ngon-tinh', name: 'Ngôn tình' },
    { slug: 'hentai', name: 'Hentai' }, { slug: 'manhwa', name: 'Manhwa' },
  ] } });
  vi.spyOn(mangaApi, 'getCategoryManga').mockResolvedValue({ data: { items: [] } });
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); mature(false); });
function show(url = '/manga?source=mangadex') {
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}><FilterPanel /></MemoryRouter></QueryClientProvider>);
}

it('shows all 77 native MangaDex tags when mature is enabled without loading QQ categories', () => {
  mature(true);
  show();
  expect(MANGADEX_TAGS).toHaveLength(77);
  expect(new Set(MANGADEX_TAGS.map(tag => tag.slug)).size).toBe(77);
  const expectedNames = new Set(MANGADEX_TAGS.map(tag => tag.name));
  const buttonNames = screen.getAllByRole('button').map(button => button.textContent?.trim());
  expect(buttonNames.filter(name => expectedNames.has(name!))).toEqual(MANGADEX_TAGS.map(tag => tag.name));
  for (const name of ['Ngôn tình', 'Manhwa', 'Hentai', 'Ecchi', 'Smut']) {
    expect(buttonNames).not.toContain(name);
  }
  expect(mangaApi.getCategories).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: 'Định dạng' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Chủ đề' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: "Boys' Love" }));
  expect(useMangaStore.getState().filters.genres).toEqual(['boys-love']);
  expect(mangaApi.getCategoryManga).not.toHaveBeenCalled();
});

it('reacts immediately to the Mature preference and keeps ordinary native tags visible', () => {
  show();
  expect(screen.queryByRole('button', { name: 'Sexual Violence' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: "Girls' Love" })).toBeInTheDocument();
  act(() => mature(true));
  expect(screen.getByRole('button', { name: 'Sexual Violence' })).toBeInTheDocument();
  act(() => mature(false));
  expect(screen.queryByRole('button', { name: 'Sexual Violence' })).not.toBeInTheDocument();
  expect(mangaApi.getCategories).not.toHaveBeenCalled();
});

it('keeps QQ genres separate and applies its mature preference without re-fetching', async () => {
  show('/manga?source=truyenqq');
  await screen.findByRole('button', { name: 'Ngôn tình' });
  expect(screen.queryByRole('button', { name: 'Villainess' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Hentai' })).not.toBeInTheDocument();
  act(() => mature(true));
  expect(screen.getByRole('button', { name: 'Hentai' })).toBeInTheDocument();
  expect(mangaApi.getCategories).toHaveBeenCalledTimes(1);
});

it('keeps every indexed QQ genre available before and after a menu outage', async () => {
  mature(true);
  vi.mocked(mangaApi.getCategories).mockRejectedValue(new Error('503'));
  show('/manga?source=truyenqq');
  expect(new Set(QQ_GENRES.map(item => item.slug)).size).toBe(52);
  const labels = () => screen.getAllByRole('button').map(button => button.textContent?.trim());
  expect(labels()).toEqual(expect.arrayContaining(QQ_GENRES.map(item => item.name)));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  expect(labels()).toEqual(expect.arrayContaining(QQ_GENRES.map(item => item.name)));
  fireEvent.click(screen.getByRole('button', { name: 'Truyện Màu' }));
  expect(useMangaStore.getState().filters.genres).toEqual(['truyen-mau']);
  expect(mangaApi.getCategoryManga).not.toHaveBeenCalled();
  expect(mangaApi.getCategories).toHaveBeenCalledTimes(1);
});

it('combines the public catalogs without duplicate slugs or private reads on the default tab', async () => {
  mature(true);
  const privateTags = vi.spyOn(mangaApi, 'libraryGenres');
  vi.mocked(mangaApi.getCategories).mockResolvedValue({ data: { items: [] } });
  show('/manga');
  const labels = screen.getAllByRole('button').map(button => button.textContent?.trim());
  expect(labels).toEqual(expect.arrayContaining(QQ_GENRES.map(item => item.name)));
  expect(labels).toEqual(expect.arrayContaining(['Villainess', 'Long Strip', 'Manhwa']));
  expect(labels.filter(name => name === 'Action')).toHaveLength(1);
  expect(privateTags).not.toHaveBeenCalled();
});

it('adds allowed private genres to All without retaining them when the owner changes', async () => {
  mature(true);
  const owner = vi.spyOn(library, 'useLibraryOwner').mockReturnValue('owner');
  vi.spyOn(mangaApi, 'libraryGenres').mockResolvedValue([
    { slug: 'private-tag', name: 'Private tag' }, { slug: 'action', name: 'Duplicate' },
  ]);
  show('/manga?source=all');
  await screen.findByRole('button', { name: 'Private tag' });
  expect(screen.queryByText('Duplicate')).not.toBeInTheDocument();
  owner.mockReturnValue('');
  act(() => mature(false));
  expect(screen.queryByText('Private tag')).not.toBeInTheDocument();
  expect(screen.getByText('Manhwa')).toBeInTheDocument();
});
