import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, expect, it } from 'vitest';
import AnimePage from './AnimePage';
import AnimeSettings from '@/components/anime/AnimeSettings';
import { useAnimePreferences } from '@/lib/anime';
import { useUserStore } from '@/store/userStore';

const initial = useAnimePreferences.getState();
beforeEach(() => {
  useAnimePreferences.setState(initial, true);
  useUserStore.setState({user: {id: 'viewer'} as never});
});
afterEach(cleanup);
function page(path: string) {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/" element={<AnimePage />} />
    <Route path="/anime" element={<AnimePage />} />
    <Route path="/anime/:id" element={<AnimePage />} />
    <Route path="/watch/:id/:episode" element={<AnimePage />} />
    <Route path="/bookmarks" element={<AnimePage />} />
  </Routes></MemoryRouter>);
}
it('labels preview titles and supports genre and name filtering', () => {
  page('/anime?genre=Âm nhạc');
  expect(screen.getByRole('link', {name: /Bản Nhạc Bình Minh/})).toBeInTheDocument();
  expect(screen.queryByRole('link', {name: /Thành Phố Trên Mây/})).toBeNull();
  fireEvent.change(screen.getByLabelText('Tìm theo tên anime'), {target: {value: 'không tồn tại'}});
  expect(screen.getByText('Chưa có anime trong danh sách này')).toBeInTheDocument();
});
it('keeps saved previews separate for each account', () => {
  const view = page('/anime/thanh-pho-tren-may');
  fireEvent.click(screen.getByRole('button', {name: 'Lưu anime'}));
  expect(useAnimePreferences.getState().bookmarks.viewer).toEqual(['thanh-pho-tren-may']);
  view.unmount();
  useUserStore.setState({user: {id: 'other'} as never});
  page('/bookmarks');
  expect(screen.getByText('Chưa có anime trong danh sách này')).toBeInTheDocument();
});
it('navigates episodes without pretending to play or creating watch history', () => {
  page('/watch/thanh-pho-tren-may/1');
  expect(screen.getByText('Trình xem anime đã sẵn sàng')).toBeInTheDocument();
  expect(screen.queryByRole('link', {name: 'Tập trước'})).toBeNull();
  fireEvent.click(screen.getByRole('link', {name: 'Tập sau'}));
  expect(screen.getByRole('heading', {name: 'Tập 2'})).toBeInTheDocument();
  expect(document.querySelector('video')).toBeNull();
});
it.each(['0', '13', 'abc', '-1'])('rejects an invalid episode %s', episode => {
  page('/watch/thanh-pho-tren-may/' + episode);
  expect(screen.getByText('Không tìm thấy anime hoặc tập phim')).toBeInTheDocument();
});
it('retains anime player preferences in the shared settings layout', () => {
  render(<AnimeSettings />);
  fireEvent.click(screen.getByRole('switch', {name: 'Tự động chuyển tập'}));
  expect(useAnimePreferences.getState().autoNext).toBe(false);
  fireEvent.change(screen.getByLabelText('Tốc độ phát mặc định'), {target: {value: '1.5'}});
  expect(useAnimePreferences.getState().speed).toBe('1.5');
});
