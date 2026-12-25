import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Navbar from './Navbar';
import { useUserStore } from '@/store/userStore';
import { mangaApi } from '@/lib/api';
import * as api from '@/lib/api';
import { useSettingsStore } from '@/store/settingsStore';

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  useUserStore.setState({user: {id: 'viewer', role: 'admin'} as never, isLoggedIn: true, notifications: []});
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); });
function open(anime = true) {
  return render(<QueryClientProvider client={client}><MemoryRouter><Navbar anime={anime} /></MemoryRouter></QueryClientProvider>);
}
it('uses the manga navbar structure, account dropdown and mobile menu for anime', () => {
  const view = open();
  expect(view.container.firstElementChild).toHaveClass('h-14', 'bg-card', 'border-b');
  expect(screen.getByRole('link', {name: 'Khám phá'})).toHaveAttribute('href','/anime');
  expect(screen.getByRole('button', {name: 'Thông báo'})).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Tài khoản'}));
  expect(screen.getByRole('link', {name: 'Cài đặt'})).toHaveAttribute('href','/settings');
  expect(screen.getByRole('link', {name: 'Đã lưu'})).toHaveAttribute('href','/bookmarks');
  expect(screen.getByRole('button', {name: 'Đăng xuất'})).toBeInTheDocument();
  expect(screen.queryByRole('link', {name: 'Đăng truyện'})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Mở menu'}));
  expect(screen.getAllByRole('link', {name: 'Khám phá'})).toHaveLength(2);
});
it('keeps the existing manga destinations when the same navbar renders in manga mode', () => {
  const requests = vi.spyOn(api, 'animeRequest');
  open(false);
  expect(screen.getByRole('link', {name: 'Khám phá'})).toHaveAttribute('href','/manga');
  expect(screen.getByPlaceholderText('Tìm truyện, tác giả...')).toBeInTheDocument();
  expect(requests).not.toHaveBeenCalled();
});
it('searches anime through its API without sending requests to the manga providers', async () => {
  vi.spyOn(api, 'animeRequest').mockImplementation(async path => path === '/random' ? {slug:'sample'}
    : path.startsWith('/adult/') ? {items:[],page:1,totalPages:0}
    : {items:[{slug:'thanh-pho-tren-may',title:'Thành Phố Trên Mây',genres:[]}],page:1,totalPages:1});
  const read = vi.spyOn(mangaApi, 'libraryUpdates').mockResolvedValue([]);
  const random = vi.spyOn(mangaApi, 'getRandom');
  useSettingsStore.setState({loaded: true, matureViewer: 'viewer', settings: {...useSettingsStore.getState().settings, privacy: {...useSettingsStore.getState().settings.privacy, showMatureContent: true}}});
  open();
  fireEvent.change(screen.getByPlaceholderText('Tìm anime...'), {target: {value: 'Thành Phố'}});
  expect(await screen.findByRole('link', {name: /Thành Phố Trên Mây/})).toHaveAttribute('href','/anime/thanh-pho-tren-may');
  expect(vi.mocked(api.animeRequest).mock.calls.filter(([path]) => path.startsWith('/catalog'))).toHaveLength(1);
  expect(vi.mocked(api.animeRequest).mock.calls.some(([path]) => path.startsWith('/adult/browse') || path.startsWith('/browse'))).toBe(false);
  fireEvent.click(screen.getByRole('button', {name: 'Ngẫu nhiên'}));
  await waitFor(() => expect(random).not.toHaveBeenCalled());
  expect(read).not.toHaveBeenCalled();
});
