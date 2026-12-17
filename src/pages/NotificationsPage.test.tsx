import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useUserStore } from '@/store/userStore';
import Navbar from '@/components/manga/Navbar';
import NotificationsPage from './NotificationsPage';
import type { Notification, User } from '@/types/manga';

const initial = useUserStore.getState();
const manga = '11111111-1111-4111-8111-111111111111';
const chapter = '22222222-2222-4222-8222-222222222222';
const release: Notification = {
  type: 'new_chapter', id: 'release', title: 'Chương mới: Series',
  message: 'Chương 4.5 đã được cập nhật!', mangaId: 'mdx-' + manga,
  chapterId: chapter, read: false, createdAt: new Date().toISOString(),
};

function Destination() {
  const { pathname, state } = useLocation();
  return <output>{JSON.stringify({ pathname, state })}</output>;
}

afterEach(() => {
  cleanup();
  useUserStore.setState(initial);
});

it.each(['bell', 'row', 'arrow'])('passes the series and release from the %s to the reader', entry => {
  const mark = vi.fn();
  useUserStore.setState({
    user: { id: 'viewer', username: 'test', role: 'reader' } as User,
    isLoggedIn: true, hasCheckedSession: true, isRestoringSession: false,
    notifications: [release], markNotificationRead: mark,
  });
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><MemoryRouter>
    <Routes>
      <Route path="/" element={entry === 'bell' ? <Navbar /> : <NotificationsPage />} />
      <Route path="/chapter/:id" element={<Destination />} />
    </Routes>
  </MemoryRouter></QueryClientProvider>);
  if (entry === 'bell') fireEvent.click(screen.getByRole('button', { name:'Thông báo' }));
  fireEvent.click(entry === 'arrow' ? screen.getByRole('link') : screen.getByText(release.title));
  expect(mark).toHaveBeenCalledTimes(1);
  expect(JSON.parse(screen.getByRole('status').textContent!)).toMatchObject({
    pathname: '/chapter/' + chapter,
    state: { mangaId: manga, mangaSlug: manga, mangaTitle: 'Series', chapterNumber: 4.5, fromNotification: true },
  });
  client.clear();
});
