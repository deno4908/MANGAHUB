import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, expect, it } from 'vitest';
import AnimePage from './AnimePage';
import AnimeSettings from '@/components/anime/AnimeSettings';
import { useAnimePreferences } from '@/lib/anime';
import { useUserStore } from '@/store/userStore';
import { vi } from 'vitest';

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
    <Route path="/search" element={<AnimePage />} />
    <Route path="/anime/:id" element={<AnimePage />} />
    <Route path="/watch/:id/:episode" element={<AnimePage />} />
    <Route path="/bookmarks" element={<AnimePage />} />
    <Route path="/following" element={<AnimePage />} />
    <Route path="/history" element={<AnimePage />} />
    <Route path="/rankings" element={<AnimePage />} />
    <Route path="/notifications" element={<AnimePage />} />
  </Routes></MemoryRouter>);
}
it('labels preview titles and supports genre and name filtering', () => {
  page('/search?genre=Âm nhạc');
  expect(screen.getByRole('link', {name: /Bản Nhạc Bình Minh/})).toBeInTheDocument();
  expect(screen.queryByRole('link', {name: /Thành Phố Trên Mây/})).toBeNull();
  fireEvent.change(screen.getByLabelText('Tìm theo tên anime'), {target: {value: 'không tồn tại'}});
  expect(screen.getByText('Chưa có anime trong danh sách này')).toBeInTheDocument();
});
it('uses the shared manga genre section and keeps genre navigation on anime', () => {
  const view = page('/');
  const section = screen.getByRole('heading', {name: 'Thể loại'}).closest('section');
  const cloud = section?.querySelector('.ed-card.p-5 .home-genre-cloud');
  expect(cloud).toHaveClass('flex', 'flex-wrap', 'gap-1.5');
  const genre = cloud?.querySelector('a');
  expect(genre).toHaveClass('tag-pill');
  expect(genre?.getAttribute('href')).toBe('/anime?genre=' + encodeURIComponent('Phiêu lưu'));
  expect(section?.querySelector('a svg')).toBeNull();
  if (!genre) throw new Error('Genre link missing');
  fireEvent.click(genre);
  expect(screen.getByRole('button', {name: 'Phiêu lưu'})).toHaveAttribute('aria-pressed', 'true');
  expect(view.container.querySelectorAll('a[href^="/manga?genre="]')).toHaveLength(0);
});
it('shares the discovery sidebar and mobile filter controls with manga', () => {
  const view = page('/anime');
  expect(screen.getByRole('heading', {name: 'Khám Phá Anime'})).toBeInTheDocument();
  expect(view.container.querySelector('.hidden.lg\\:block.w-64 .sticky.ed-card')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: 'Hoàn thành'}));
  expect(screen.getByRole('link', {name: /Người Giữ Vì Sao/})).toBeInTheDocument();
  expect(screen.queryByRole('link', {name: /Thành Phố Trên Mây/})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Xoá bộ lọc'}));
  fireEvent.click(screen.getByRole('button', {name: 'Mở bộ lọc'}));
  expect(screen.getByRole('button', {name: 'Đóng bộ lọc'})).toBeInTheDocument();
});
it('keeps saved previews separate for each account', () => {
  const view = page('/anime/thanh-pho-tren-may');
  fireEvent.click(screen.getByRole('button', {name: 'Lưu anime'}));
  expect(useAnimePreferences.getState().bookmarks.viewer).toEqual(['thanh-pho-tren-may']);
  view.unmount();
  useUserStore.setState({user: {id: 'other'} as never});
  page('/bookmarks');
  expect(screen.getByText('Chưa lưu anime nào.')).toBeInTheDocument();
});
it('navigates episodes without pretending to play or creating watch history', () => {
  page('/watch/thanh-pho-tren-may/1');
  expect(screen.getByText('Trình xem anime đã sẵn sàng')).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Tập trước'})).toBeDisabled();
  fireEvent.click(screen.getByRole('button', {name: 'Tập sau'}));
  expect(screen.getByText('Tập 2')).toBeInTheDocument();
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
it('uses the shared detail layout and the episode list in ascending order', () => {
  const view = page('/anime/thanh-pho-tren-may');
  expect(view.container.querySelector('.comic-border-accent')).toBeInTheDocument();
  expect(screen.getByText(/12 Tập/)).toBeInTheDocument();
  expect(screen.queryByText('Chương 1')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: /^Tập 12/}));
  expect(screen.getByText('Tập 12')).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Tập sau'})).toBeDisabled();
});
it('scrolls to the episode comment area and leaves history empty for preview playback', () => {
  const scroll = vi.fn();
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scroll;
  try {
    const view = page('/watch/thanh-pho-tren-may/1');
    fireEvent.click(screen.getByRole('button', {name: 'Bình luận'}));
    expect(scroll).toHaveBeenCalledWith({behavior: 'smooth', block: 'start'});
    view.unmount();
    page('/history');
    expect(screen.getByText('Chưa xem anime nào.')).toBeInTheDocument();
  } finally { Element.prototype.scrollIntoView = original; }
});
it('renders anime rankings and notifications independently of manga data', () => {
  const ranking = page('/rankings');
  fireEvent.click(screen.getByRole('button', {name: 'Hoàn thành'}));
  expect(screen.queryByRole('link', {name: /Thành Phố Trên Mây/})).toBeNull();
  ranking.unmount();
  page('/notifications');
  expect(screen.getByRole('button', {name: 'Tập mới'})).toBeInTheDocument();
  expect(screen.getByText('Chưa có thông báo.')).toBeInTheDocument();
});
