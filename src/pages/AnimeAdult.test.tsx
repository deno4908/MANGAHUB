import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AnimePage from './AnimePage';
import AnimeSettings from '@/components/anime/AnimeSettings';
import { useAnimePreferences } from '@/lib/anime';
import { useUserStore } from '@/store/userStore';
import { animeRequest, commentApi, ratingApi, mangaApi } from '@/lib/api';
import { useSettingsStore } from '@/store/settingsStore';

vi.mock('@/lib/api', async importOriginal => ({...await importOriginal<typeof import('@/lib/api')>(), animeRequest: vi.fn(),
  ratingApi:{getBatchRatings:vi.fn(async()=>({ratings:{},views:{}})),getMyRating:vi.fn(async()=>({score:null})),rate:vi.fn(async()=>({}))},
  commentApi:{getByManga:vi.fn(async()=>({comments:[],has_more:false})),create:vi.fn(async()=>({}))},
  mangaApi:{startViewSession:vi.fn(async()=>({session_started:true})),addView:vi.fn(async()=>({counted:true}))}}));
vi.mock('@/components/anime/AnimeVideo', () => ({default: () => <div>Mock player</div>}));

const film = {slug:'sample-anime', title:'Anime mẫu', poster:'https://images.example.test/poster.webp', genres:[{name:'Phiêu lưu',slug:'phieu-luu'}], episodeLabel:'Hoàn tất (2/2)', imdb:'7.1'};
const detail = {...film, description:'Mô tả anime', defaultServerIndex:0, related:[], servers:[{index:0,name:'SV1',episodes:[{name:'1',slug:'tap-1',mode:'hls'}]}]};
const adultCard = {slug:'otonari-2', title:'Otonari no Nie', episode:'2', episodeNumber:2, poster:'https://storage.example.test/p.jpg', backdrop:'https://storage.example.test/b.jpg', year:2026};
const adultWatch = {
  episode: {...adultCard, description:'Mô tả 18+', genres:[{name:'Action', slug:'action'}], studios:[{name:'T-Rex', slug:'t-rex'}]},
  stream: {default_variant:'avc', variants:[
    {id:'avc', codec:'h264', resolution:720},
    {id:'hevc-480p', codec:'hevc', resolution:480},
  ]},
  series: [adultCard, {...adultCard, slug:'otonari-1', episode:'1', episodeNumber:1}],
};
const initial = useAnimePreferences.getState();
let client: QueryClient;

beforeEach(() => {
  useAnimePreferences.setState(initial, true);
  useUserStore.setState({user: {id: 'viewer'} as never, isLoggedIn:true});
  useSettingsStore.setState({settings:{...useSettingsStore.getState().settings,privacy:{...useSettingsStore.getState().settings.privacy,silentViewTracking:false}}});
  client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  vi.mocked(animeRequest).mockImplementation(async path => {
    if (path === '/home') return {hero:[film],sections:[{title:'Mới cập nhật',cards:[film]}]};
    if (path === '/adult/home') return {hero:[adultCard],sections:[{title:'Mới cập nhật',episodes:[adultCard]}]};
    if (path === '/genres') return {genres:film.genres};
    if (path === '/adult/genres') return {genres:[{name:'Action', slug:'action'}]};
    if (path.startsWith('/browse')) return {items:[film],page:1,totalPages:1};
    if (path.startsWith('/adult/browse')) return {items:[adultCard],page:1,totalPages:1};
    if (path === '/adult/detail/otonari-2') return adultWatch;
    if (path.startsWith('/detail/')) return detail;
    if (path === '/adult/play/otonari-2') return {mode:'hls',url:'',playlist:'#EXTM3U\nhttps://cdn.example.test/a.m4s',host:'cdn.example.test',episode:'otonari-2',variant:'avc',server:0,externalOnly:false};
    if (path.startsWith('/play/')) return {mode:'hls',url:'https://media.example.test/stream.m3u8',episode:'tap-1',server:0,externalOnly:false};
    throw new Error('Unexpected request ' + path);
  });
});
afterEach(() => {cleanup(); client.clear(); vi.clearAllMocks();});

function page(path: string) {
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><Routes>
    {['/', '/anime', '/search', '/anime/:id', '/watch/:id/:episode', '/bookmarks', '/following', '/history'].map(path => <Route key={path} path={path} element={<AnimePage />} />)}
  </Routes></MemoryRouter></QueryClientProvider>);
}
const admin = () => useUserStore.setState({user: {id: 'admin-1', role: 'admin'} as never, isLoggedIn:true});
const adultCalls = () => vi.mocked(animeRequest).mock.calls.filter(([path]) => path.startsWith('/adult'));

it('hides 18+ from non-admins even when the setting is on, including direct URLs', async () => {
  useAnimePreferences.setState({showAdult: true});
  page('/');
  expect((await screen.findAllByRole('link', {name: /Anime mẫu/})).length).toBeGreaterThan(0);
  expect(screen.queryByText(/18\+/)).toBeNull();
  expect(adultCalls()).toHaveLength(0);
  cleanup();
  page('/anime');
  expect(await screen.findByRole('link', {name: /Anime mẫu/})).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: '18+'})).toBeNull();
  expect(adultCalls()).toHaveLength(0);
  cleanup();
  const view = page('/anime/adult--otonari-2');
  expect(await screen.findByText('Không tìm thấy phim')).toBeInTheDocument();
  expect(screen.queryByText('Otonari no Nie')).toBeNull();
  expect(view.container.querySelector('a[href^="/watch/adult--"]')).toBeNull();
  expect(adultCalls()).toHaveLength(0);
});

it('treats an admin with the setting off like a regular viewer', async () => {
  admin();
  useAnimePreferences.setState({showAdult: false});
  page('/');
  expect((await screen.findAllByRole('link', {name: /Anime mẫu/})).length).toBeGreaterThan(0);
  expect(screen.queryByText(/18\+/)).toBeNull();
  cleanup();
  page('/anime');
  expect(await screen.findByRole('link', {name: /Anime mẫu/})).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: '18+'})).toBeNull();
  cleanup();
  page('/watch/adult--otonari-2/otonari-2');
  expect(await screen.findByText('Không tìm thấy phim')).toBeInTheDocument();
  expect(adultCalls()).toHaveLength(0);
});

it('shows 18+ on the home page, catalog tab and direct detail/watch pages for admins who enable it', async () => {
  admin();
  useAnimePreferences.setState({showAdult: true});
  page('/');
  expect((await screen.findAllByRole('link', {name: /Otonari no Nie/})).length).toBeGreaterThan(0);
  expect(screen.getByRole('heading', {name: '18+ Mới cập nhật'})).toBeInTheDocument();
  cleanup();

  page('/anime');
  fireEvent.click(await screen.findByRole('button', {name: '18+'}));
  expect(await screen.findByRole('link', {name: /Otonari no Nie/})).toBeInTheDocument();
  await waitFor(() => expect(vi.mocked(animeRequest).mock.calls.some(([path]) => path.startsWith('/adult/browse'))).toBe(true));
  expect(screen.getByRole('link', {name: /Otonari no Nie/})).toHaveAttribute('href', '/anime/adult--otonari-2');
  cleanup();

  page('/watch/adult--otonari-2/otonari-2?server=0');
  expect(await screen.findByText('Mock player')).toBeInTheDocument();
  const play = vi.mocked(animeRequest).mock.calls.find(([path]) => path.startsWith('/adult/play/'));
  expect(play?.[0]).toBe('/adult/play/otonari-2');
  expect(JSON.parse(play?.[1]?.body as string)).toEqual({variant: 'avc'});
  expect(screen.getByRole('option', {name: 'H.264 720p'})).toBeInTheDocument();
  expect(screen.getByRole('option', {name: 'HEVC 480p'})).toBeInTheDocument();
  expect(vi.mocked(animeRequest).mock.calls.some(([path]) => path.startsWith('/detail/'))).toBe(false);
});

it('removes 18+ entries from saved lists when the setting is turned off', async () => {
  admin();
  const adult = {id:'adult--otonari-2', title:'Otonari no Nie', originalTitle:'', description:'', genres:[], year:2026, episodes:2,
    status:'Hoàn thành', color:'', adult:true};
  useAnimePreferences.getState().remember('admin-1', adult);
  useAnimePreferences.getState().toggle('admin-1', 'bookmarks', 'adult--otonari-2');
  useAnimePreferences.setState({showAdult: true});
  page('/bookmarks');
  expect(await screen.findByText(/18\+ · Otonari no Nie/)).toBeInTheDocument();
  cleanup();
  useAnimePreferences.setState({showAdult: false});
  page('/bookmarks');
  expect(await screen.findByText('Chưa lưu anime nào.')).toBeInTheDocument();
  expect(screen.queryByText(/Otonari no Nie/)).toBeNull();
});

it('only offers the 18+ switch in settings to admins and keeps it off by default', () => {
  const view = render(<AnimeSettings />);
  expect(screen.queryByRole('switch', {name: 'Hiển thị nội dung 18+'} )).toBeNull();
  view.unmount();
  admin();
  render(<AnimeSettings />);
  const toggle = screen.getByRole('switch', {name: 'Hiển thị nội dung 18+'});
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  expect(useAnimePreferences.getState().showAdult).toBe(true);
});
