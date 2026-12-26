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
vi.mock('@/components/anime/AnimeVideo', () => ({default: (p: {save:(s:number,d:number)=>void;next:()=>void;resume?:{seconds:number}}) => <div><button onClick={()=>p.save(123,1200)}>Simulate playback</button><button onClick={p.next}>Simulate ended</button><span>Resume: {p.resume?.seconds || 0}</span></div>}));
const film = {slug:'sample-anime', title:'Anime mẫu', poster:'https://images.example.test/poster.webp', genres:[{name:'Phiêu lưu',slug:'phieu-luu'}], episodeLabel:'Hoàn tất (2/2)', imdb:'7.1'};
const detail = {...film, description:'Mô tả anime', defaultServerIndex:0, related:[], servers:[{index:0,name:'SV1',episodes:[{name:'1',slug:'tap-1',mode:'hls'},{name:'2',slug:'tap-2',mode:'hls'}]}, {index:1,name:'SV2',episodes:[{name:'1',slug:'tap-1',mode:'hls'}]}]};
const initial = useAnimePreferences.getState();
let client: QueryClient;
beforeEach(() => {
  useAnimePreferences.setState(initial, true);
  useUserStore.setState({user: {id: 'viewer'} as never, isLoggedIn:true});
  useSettingsStore.setState({settings:{...useSettingsStore.getState().settings,privacy:{...useSettingsStore.getState().settings.privacy,silentViewTracking:false}}});
  client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  vi.mocked(animeRequest).mockImplementation(async path => {
    if(path === '/home')return {hero:[film],sections:[{title:'Mới cập nhật',cards:[film]}]};
    if(path === '/genres')return {genres:film.genres};
    if(path.startsWith('/browse'))return {items:path.includes('q=missing')?[]:[film],page:1,totalPages:2,itemCount:1};
    if(path.startsWith('/catalog'))return {items:path.includes('q=missing')?[]:[film],page:Number(new URLSearchParams(path.split('?')[1]).get('page')) || 1,totalPages:2,totalCount:25};
    if(path.startsWith('/detail/'))return detail;
    if(path.startsWith('/play/'))return {mode:'hls',url:'https://media.example.test/stream.m3u8',episode:'tap-1',server:0,externalOnly:false};
    throw new Error('Unexpected request');
  });
});
afterEach(() => {cleanup(); client.clear();vi.clearAllMocks();});
function page(path: string) {
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><Routes>
    {['/', '/anime', '/search', '/anime/:id', '/watch/:id/:episode', '/bookmarks', '/following', '/history', '/rankings', '/notifications'].map(path=><Route key={path} path={path} element={<AnimePage />} />)}
  </Routes></MemoryRouter></QueryClientProvider>);
}
it('loads a real catalog adapter, shared sidebar, filters and pagination', async () => {
  const view = page('/anime');
  expect(await screen.findByRole('link',{name:/Anime mẫu/})).toHaveAttribute('href','/anime/sample-anime');
  expect(view.container.querySelector('.hidden.lg\\:block.w-64 .sticky.ed-card')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'Phiêu lưu'}));
  await waitFor(()=>expect(vi.mocked(animeRequest).mock.calls.some(([p])=>p.includes('genre=phieu-luu'))).toBe(true));
  fireEvent.click(screen.getByRole('button',{name:'Mở bộ lọc'}));
  expect(screen.getByRole('button',{name:'Đóng bộ lọc'})).toBeInTheDocument();
});
it('keeps the shared home genre section and correct anime links', async () => {
  const view = page('/');
  const section = (await screen.findByRole('heading',{name:'Thể loại'})).closest('section');
  const genre = section?.querySelector('.home-genre-cloud a');
  expect(genre).toHaveClass('tag-pill');
  expect(genre?.getAttribute('href')).toBe('/anime?genre=phieu-luu');
  expect(view.container.querySelectorAll('a[href^="/manga"]')).toHaveLength(0);
});
it('keeps saved metadata separate for each account', async () => {
  const view = page('/anime/sample-anime');
  fireEvent.click(await screen.findByRole('button',{name:'Lưu anime'}));
  expect(useAnimePreferences.getState().bookmarks.viewer).toEqual(['sample-anime']);
  expect(useAnimePreferences.getState().records.viewer['sample-anime'].title).toBe('Anime mẫu');
  view.unmount();
  useUserStore.setState({user:{id:'other'} as never});
  page('/bookmarks');
  expect(screen.getByText('Chưa lưu anime nào.')).toBeInTheDocument();
});
it('does not fetch playback URLs from detail and renders actual episode identifiers', async () => {
  page('/anime/sample-anime');
  expect(await screen.findByRole('button',{name:/^Tập 1/})).toBeInTheDocument();
  expect(vi.mocked(animeRequest).mock.calls.some(([p])=>p.startsWith('/play/'))).toBe(false);
  fireEvent.click(screen.getByRole('button',{name:/^Tập 2/}));
  expect(await screen.findByText('Simulate playback')).toBeInTheDocument();
  expect(screen.getByRole('button',{name:'Tập sau'})).toBeDisabled();
  const call = vi.mocked(animeRequest).mock.calls.find(([p])=>p.startsWith('/play/'));
  expect(JSON.parse(call?.[1]?.body as string)).toEqual({server:0,episode:'tap-2'});
});
it('saves actual viewing position and opens history at the same episode and server', async () => {
  const view = page('/watch/sample-anime/tap-1');
  expect(await screen.findByText('Simulate playback')).toBeInTheDocument();
  expect(useAnimePreferences.getState().history.viewer).toBeUndefined();
  fireEvent.click(screen.getByText('Simulate playback'));
  expect(useAnimePreferences.getState().history.viewer['sample-anime'].seconds).toBe(123);
  view.unmount();
  const history = page('/history');
  expect(screen.getByRole('link',{name:/Anime mẫu/})).toHaveAttribute('href','/watch/sample-anime/tap-1?server=0');
  history.unmount();
  page('/watch/sample-anime/tap-1');
  await waitFor(()=>expect(screen.getByText('Resume: 123')).toBeInTheDocument());
});
it('keeps progress without sending view sessions in admin silent mode',async()=>{
  useUserStore.setState({user:{id:'viewer',role:'admin'} as never});
  useSettingsStore.setState({settings:{...useSettingsStore.getState().settings,privacy:{...useSettingsStore.getState().settings.privacy,silentViewTracking:true}}});
  page('/watch/sample-anime/tap-1');
  fireEvent.click(await screen.findByText('Simulate playback'));
  expect(useAnimePreferences.getState().history.viewer['sample-anime'].seconds).toBe(123);
  expect(mangaApi.startViewSession).not.toHaveBeenCalled();
  expect(mangaApi.addView).not.toHaveBeenCalled();
});
it('opens the previously watched episode from detail when watch progress exists',async()=>{
  const view=page('/watch/sample-anime/tap-2');
  fireEvent.click(await screen.findByText('Simulate playback'));view.unmount();
  page('/anime/sample-anime');
  expect(await screen.findByRole('link',{name:'Xem tiếp'})).toHaveAttribute('href','/watch/sample-anime/tap-2?server=0');
});
it('switches servers without requesting all media links', async () => {
  page('/watch/sample-anime/tap-1');
  await screen.findByText('Simulate playback');
  fireEvent.change(screen.getByLabelText('Server phát'),{target:{value:'1'}});
  await waitFor(()=>expect(vi.mocked(animeRequest).mock.calls.some(([p,o])=>p.startsWith('/play/') && JSON.parse(o?.body as string).server===1)).toBe(true));
});
it('keeps the same episode when different servers use 02 and 2 labels',async()=>{
  const old=detail.servers[1].episodes;
  detail.servers[1].episodes=[...old,{name:'02',slug:'sv2-02',mode:'hls'}];
  try{
    page('/watch/sample-anime/tap-2');
    await screen.findByText('Simulate playback');
    fireEvent.change(screen.getByLabelText('Server phát'),{target:{value:'1'}});
    await waitFor(()=>expect(vi.mocked(animeRequest).mock.calls.some(([p,o])=>p.startsWith('/play/') && JSON.parse(o?.body as string).episode==='sv2-02')).toBe(true));
  }finally{detail.servers[1].episodes=old;}
});
it('recovers a blocked server to the same numbered episode and identifies the actual server',async()=>{
  const blocked = {...detail, servers:[detail.servers[0],{index:1,name:'SV#3',episodes:[{name:'01',slug:'sv3-1',mode:'embed',canPlayInline:false}]}]};
  const request = vi.mocked(animeRequest).getMockImplementation()!;
  vi.mocked(animeRequest).mockImplementation((path, options) => path.startsWith('/detail/') ? Promise.resolve(blocked) : request(path, options));
  page('/watch/sample-anime/sv3-1?server=1');
  expect(await screen.findByText('Simulate playback')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('SV#3 không hỗ trợ phát tại đây. Đã chuyển cùng tập sang SV1.');
  expect(screen.getByLabelText('Server phát')).toHaveValue('0');
  const calls=vi.mocked(animeRequest).mock.calls.filter(([path])=>path.startsWith('/play/'));
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(([,options])=>JSON.parse(options?.body as string).server===0 && JSON.parse(options?.body as string).episode==='tap-1')).toBe(true);
  expect(screen.getByRole('option',{name:/SV#3/})).toBeDisabled();
});
it('does not guess another episode or open a broken external tab when no matching server exists',async()=>{
  const blocked={...detail,servers:[detail.servers[0],{index:1,name:'SV#3',episodes:[{name:'99',slug:'sv3-99',mode:'embed',canPlayInline:false}]}]};
  const request=vi.mocked(animeRequest).getMockImplementation()!;
  vi.mocked(animeRequest).mockImplementation((path,options)=>path.startsWith('/detail/')?Promise.resolve(blocked):request(path,options));
  const view=page('/watch/sample-anime/sv3-99?server=1');
  expect(await screen.findByText(/chưa có server khác cho cùng tập/)).toBeInTheDocument();
  expect(vi.mocked(animeRequest).mock.calls.some(([path])=>path.startsWith('/play/'))).toBe(false);
  expect(view.container.querySelector('a[target="_blank"]')).toBeNull();
});
it('shows the supplied release year and labels writers separately from directors',async()=>{
  const request=vi.mocked(animeRequest).getMockImplementation()!;
  vi.mocked(animeRequest).mockImplementation((path,options)=>path.startsWith('/detail/')?Promise.resolve({...detail,year:2026,authors:['Writer'],directors:['Director']}):request(path,options));
  page('/anime/sample-anime');
  expect(await screen.findByText('Năm phát hành: 2026')).toBeInTheDocument();
  expect(screen.getByText('Tác giả: Writer · Đạo diễn: Director')).toBeInTheDocument();
});
it('explicitly marks source metadata as unavailable instead of inventing names or dates',async()=>{
  page('/anime/sample-anime');
  expect(await screen.findByText('Tác giả / Đạo diễn: Chưa có thông tin từ nguồn')).toBeInTheDocument();
  expect(screen.getByText('Năm phát hành: Chưa có thông tin từ nguồn')).toBeInTheDocument();
});
it.each(['0','missing','-1'])('does not play or invent a missing episode %s', async episode => {
  page('/watch/sample-anime/'+episode);
  expect(await screen.findByText(/Không tìm thấy tập phim/)).toBeInTheDocument();
  expect(vi.mocked(animeRequest).mock.calls.some(([p])=>p.startsWith('/play/'))).toBe(false);
});
it('retains anime player preferences in shared settings', () => {
  render(<AnimeSettings />);
  fireEvent.click(screen.getByRole('switch',{name:'Tự động chuyển tập'}));
  expect(useAnimePreferences.getState().autoNext).toBe(false);
  fireEvent.change(screen.getByLabelText('Tốc độ phát mặc định'),{target:{value:'1.5'}});
  expect(useAnimePreferences.getState().speed).toBe('1.5');
});
it('shows actual local stars and views alongside source genres on a catalog card',async()=>{
  vi.mocked(ratingApi.getBatchRatings).mockResolvedValueOnce({ratings:{'anime--sample-anime':{average:4.6,count:3}},views:{'anime--sample-anime':123}});
  page('/anime');
  expect(await screen.findByText('4.6')).toBeInTheDocument();
  expect(screen.getByText('123')).toBeInTheDocument();
  expect(screen.getByRole('link',{name:/Anime mẫu/})).toHaveTextContent('Phiêu lưu');
});
it('does not present source IMDb as a MangaHub user rating',async()=>{
  page('/anime');
  expect(await screen.findByText('0.0')).toBeInTheDocument();
  expect(screen.queryByText('3.5')).toBeNull();
  expect(screen.queryByText('3.6')).toBeNull();
});
it('reuses real comment APIs under a separate film and episode namespace',async()=>{
  const view=page('/anime/sample-anime');
  await waitFor(()=>expect(commentApi.getByManga).toHaveBeenCalledWith('anime--sample-anime',undefined,1));
  view.unmount();
  page('/watch/sample-anime/tap-1');
  await waitFor(()=>expect(commentApi.getByManga).toHaveBeenCalledWith('anime--sample-anime','anime-ep--1',1));
  expect(screen.queryByText('Chưa có dịch vụ bình luận cho anime.')).toBeNull();
});
it('renders a catalog retry action after a source failure', async () => {
  vi.mocked(animeRequest).mockRejectedValue(new Error('Source unavailable'));
  page('/anime');
  expect(await screen.findByRole('button',{name:/Thử lại/},{timeout:4000})).toBeInTheDocument();
});

it('limits the new movie section to twelve distinct cards and only requests stats for displayed films', async () => {
  const request = vi.mocked(animeRequest).getMockImplementation()!;
  const cards = Array.from({length: 24}, (_, i) => ({...film, slug:'movie-'+i, title:'Movie '+i}));
  vi.mocked(animeRequest).mockImplementation((path, options) => path === '/home'
    ? Promise.resolve({hero:[film],sections:[{title:'Mới cập nhật',cards:[film]}, {title:'Phim Lẻ Mới',cards:[...cards, cards[0]]}]})
    : request(path, options));
  page('/');
  const section = (await screen.findByRole('heading', {name:'Phim Lẻ Mới'})).closest('section')!;
  expect(section.querySelectorAll('a[href^="/anime/movie-"]')).toHaveLength(12);
  await waitFor(() => expect(ratingApi.getBatchRatings).toHaveBeenCalled());
  expect(vi.mocked(ratingApi.getBatchRatings).mock.calls.every(([ids]) => ids.length <= 13)).toBe(true);
});

it('uses a single globally paginated catalog request rather than merging source pages', async () => {
  page('/anime?sort=alphabetical&page=2');
  await screen.findByRole('link', {name:/Anime mẫu/});
  const calls = vi.mocked(animeRequest).mock.calls.map(([path]) => path);
  expect(calls.filter(path => path.startsWith('/catalog'))).toHaveLength(1);
  expect(calls.some(path => path.startsWith('/browse') || path.startsWith('/adult/browse'))).toBe(false);
  expect(calls.find(path => path.startsWith('/catalog'))).toContain('page=2');
  expect(screen.queryByText(/lọc trong trang hiện tại/i)).toBeNull();
});

it('renders a genuine missing film like the manga detail empty state without retrying a 404 as an outage', async () => {
  vi.mocked(animeRequest).mockRejectedValue(Object.assign(new Error('Missing'), {status:404}));
  page('/anime/missing');
  expect(await screen.findByText('Không tìm thấy phim này.', {}, {timeout:4000})).toBeInTheDocument();
  expect(screen.queryByRole('button', {name:'Thử lại'})).toBeNull();
});

it('renders the selected card immediately but waits for real episodes before offering playback', async () => {
  page('/anime');
  const link = await screen.findByRole('link', {name:/Anime mẫu/});
  let finish!: (value: typeof detail) => void;
  const waiting = new Promise<typeof detail>(resolve => {finish = resolve;});
  vi.mocked(animeRequest).mockImplementationOnce(() => waiting);
  fireEvent.click(link);
  expect(await screen.findByRole('heading', {name:'Anime mẫu'})).toBeInTheDocument();
  expect(screen.getByText('Đang tải danh sách tập…')).toBeInTheDocument();
  expect(screen.queryByRole('link', {name:'Xem ngay'})).toBeNull();
  expect(client.getQueryData(['anime','viewer','detail',film.slug])).toBeUndefined();
  finish(detail);
  expect(await screen.findByRole('link', {name:'Xem ngay'})).toHaveAttribute('href','/watch/sample-anime/tap-1?server=0');
  expect(vi.mocked(animeRequest).mock.calls.filter(([path]) => path.startsWith('/detail/'))).toHaveLength(1);
});

it('does not show another account’s cached film during a slow detail request', () => {
  client.setQueryData(['anime','other','catalog','page=1'], {items:[{id:film.slug, title:'Private film'}]});
  vi.mocked(animeRequest).mockImplementationOnce(() => new Promise(() => {}));
  page('/anime/sample-anime');
  expect(screen.queryByText('Private film')).toBeNull();
  expect(screen.getByLabelText('Đang tải anime')).toBeInTheDocument();
});
