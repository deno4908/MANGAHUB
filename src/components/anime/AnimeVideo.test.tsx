import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import AnimeVideo from './AnimeVideo';
import { useAnimePreferences, type AnimeProgress } from '@/lib/anime';

const mock=vi.hoisted(()=>({supported:false,instances:[] as {config:Record<string,unknown>;handlers:Record<string,(event?:string,data?:{level:number})=>void>;loadSource:ReturnType<typeof vi.fn>;destroy:ReturnType<typeof vi.fn>;levels:{height:number;bitrate:number}[];nextLevel?:number}[]}));
vi.mock('hls.js',()=>({default:class FakeHls {
  static Events={MANIFEST_PARSED:'manifest',ERROR:'error',LEVEL_SWITCHED:'level'};
  static ErrorTypes={MEDIA_ERROR:'media',NETWORK_ERROR:'network'};
  static isSupported(){return mock.supported;}
  config;handlers:Record<string,(event?:string,data?:{level:number})=>void>={};levels=[{height:360,bitrate:500000},{height:720,bitrate:1500000}];
  loadSource=vi.fn();destroy=vi.fn();attachMedia=vi.fn();stopLoad=vi.fn();recoverMediaError=vi.fn();
  constructor(config:Record<string,unknown>){this.config=config;mock.instances.push(this);}
  on(event:string,fn:(event?:string,data?:{level:number})=>void){this.handlers[event]=fn;}
}}));

const props = () => ({playback:{mode:'hls' as const,url:'https://media.example.test/a.m3u8',episode:'tap-1',server:0,externalOnly:false},poster:'',title:'Anime',save:vi.fn(),next:vi.fn(),retry:vi.fn()});
const fullscreenDescriptor=Object.getOwnPropertyDescriptor(document,'fullscreenElement');
beforeEach(()=>{
  mock.supported=false;mock.instances=[];
  vi.spyOn(HTMLMediaElement.prototype,'canPlayType').mockReturnValue('probably');
  vi.spyOn(HTMLMediaElement.prototype,'load').mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue();
  useAnimePreferences.setState({rememberPosition:true,autoNext:true,speed:'1',defaultMuted:false,dataMode:'balanced'});
});
afterEach(()=>{
  cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();
  if(fullscreenDescriptor)Object.defineProperty(document,'fullscreenElement',fullscreenDescriptor);
  else Reflect.deleteProperty(document,'fullscreenElement');
});
const rect={left:0,top:0,width:300,height:169,right:300,bottom:169,x:0,y:0,toJSON:()=>({})} as DOMRect;
function pointer(target:Element,type:string,x:number,y=30){
  const event=new Event(type,{bubbles:true,cancelable:true});
  Object.defineProperties(event,{pointerType:{value:'touch'},pointerId:{value:1},isPrimary:{value:true},clientX:{value:x},clientY:{value:y}});
  fireEvent(target,event);
}
async function readyPlayer(){
  const p=props();const view=render(<AnimeVideo {...p} />);const video=view.container.querySelector('video')!;
  await waitFor(()=>expect(video.src).toBe(p.playback.url));
  Object.defineProperty(video,'duration',{value:1200,configurable:true});
  vi.spyOn(video,'getBoundingClientRect').mockReturnValue(rect);
  fireEvent.loadedMetadata(video);
  return {p,view,video};
}
it('falls back to native HLS when MSE is unavailable and flushes position before leaving',async()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} />);
  const video=view.container.querySelector('video')!;
  await waitFor(()=>expect(video.src).toBe(p.playback.url));
  expect(video.playsInline).toBe(true);
  expect(p.save).not.toHaveBeenCalled();
  Object.defineProperty(video,'duration',{value:1200,configurable:true});
  video.currentTime=120;
  fireEvent.timeUpdate(video);
  expect(p.save).toHaveBeenCalledWith(120,1200);
  video.currentTime=131;
  view.unmount();
  expect(p.save).toHaveBeenLastCalledWith(131,1200);
  expect(video.getAttribute('src')).toBeNull();
});
it('asks before resuming and moves to the next episode only when playback ends',async()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} resume={{seconds:123} as AnimeProgress} />);
  const video=view.container.querySelector('video')!;
  await waitFor(()=>expect(video.src).toBe(p.playback.url));
  Object.defineProperty(video,'duration',{value:1200,configurable:true});
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(0);
  expect(p.save).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toHaveTextContent('02:03');
  fireEvent.click(screen.getByRole('button',{name:'Tiếp tục xem từ 02:03'}));
  expect(video.currentTime).toBe(123);
  expect(p.next).not.toHaveBeenCalled();
  fireEvent.ended(video);
  expect(p.next).toHaveBeenCalledTimes(1);
});
it('can restart instead of resuming and does not overwrite progress before a choice',async()=>{
  const p=props();const view=render(<AnimeVideo {...p} resume={{seconds:123} as AnimeProgress} />);
  const video=view.container.querySelector('video')!;
  await waitFor(()=>expect(video.src).toBe(p.playback.url));
  Object.defineProperty(video,'duration',{value:1200,configurable:true});
  fireEvent.loadedMetadata(video);
  fireEvent.pause(video);fireEvent.timeUpdate(video);
  expect(p.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Xem từ đầu'}));
  expect(video.currentTime).toBe(0);
  expect(p.save).toHaveBeenCalledWith(0,1200);
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('skips ten seconds in both directions and bounds seeks to the episode',async()=>{
  const view=render(<AnimeVideo {...props()} />);const video=view.container.querySelector('video')!;
  await waitFor(()=>expect(video.src).toContain('a.m3u8'));
  Object.defineProperty(video,'duration',{value:1200,configurable:true});video.currentTime=30;
  fireEvent.click(screen.getByRole('button',{name:'Lùi 10 giây'}));expect(video.currentTime).toBe(20);
  fireEvent.click(screen.getByRole('button',{name:'Tiến 10 giây'}));expect(video.currentTime).toBe(30);
  video.currentTime=5;fireEvent.click(screen.getByRole('button',{name:'Lùi 10 giây'}));expect(video.currentTime).toBe(0);
  video.currentTime=1195;fireEvent.click(screen.getByRole('button',{name:'Tiến 10 giây'}));expect(video.currentTime).toBe(1200);
});
it('does not auto-play the HLS manifest while waiting for resume consent',async()=>{
  mock.supported=true;
  const view=render(<AnimeVideo {...props()} resume={{seconds:123} as AnimeProgress} />);
  await waitFor(()=>expect(mock.instances).toHaveLength(1));
  act(()=>mock.instances[0].handlers.manifest());
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  view.unmount();expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
});
it('preserves the previous timestamp if the viewer closes the resume prompt without choosing',async()=>{
  const p=props();const view=render(<AnimeVideo {...p} resume={{seconds:123} as AnimeProgress} />);
  const video=view.container.querySelector('video')!;
  await waitFor(()=>expect(video.src).toBe(p.playback.url));
  Object.defineProperty(video,'duration',{value:1200,configurable:true});
  fireEvent.loadedMetadata(video);video.currentTime=1;view.unmount();
  expect(p.save).not.toHaveBeenCalled();
});
it('offers a bounded retry action on media failure and applies speed changes',async()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} />);
  const video=view.container.querySelector('video')!;
  await waitFor(()=>expect(video.src).toBe(p.playback.url));
  fireEvent.click(screen.getByRole('button',{name:'Cài đặt video'}));
  fireEvent.change(screen.getByLabelText('Tốc độ phát'),{target:{value:'1.5'}});
  expect(video.playbackRate).toBe(1.5);
  fireEvent.error(video);
  fireEvent.click(screen.getByRole('button',{name:'Thử lại'}));
  expect(p.retry).toHaveBeenCalledTimes(1);
});
it('prefers hls.js on Chromium even when native HLS claims maybe, and releases its resources',async()=>{
  mock.supported=true;
  vi.mocked(HTMLMediaElement.prototype.canPlayType).mockReturnValue('maybe');
  const p=props();const view=render(<AnimeVideo {...p} />);
  await waitFor(()=>expect(mock.instances).toHaveLength(1));
  expect(mock.instances[0].loadSource).toHaveBeenCalledWith(p.playback.url);
  expect(view.container.querySelector('video')!.getAttribute('src')).toBeNull();
  act(()=>mock.instances[0].handlers.manifest());
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
  view.unmount();
  expect(mock.instances[0].destroy).toHaveBeenCalledTimes(1);
});
it('bounds buffering and changes data mode without restarting playback',async()=>{
  mock.supported=true;
  render(<AnimeVideo {...props()} />);
  await waitFor(()=>expect(mock.instances).toHaveLength(1));
  act(()=>mock.instances[0].handlers.manifest());
  expect(mock.instances[0].config.maxBufferSize).toBe(24*1024*1024);
  fireEvent.click(screen.getByRole('button',{name:'Cài đặt video'}));
  fireEvent.change(screen.getByLabelText('Chế độ dữ liệu'),{target:{value:'saver'}});
  expect(mock.instances).toHaveLength(1);
  expect(mock.instances[0].config.maxBufferLength).toBe(10);
});
it('does not invent progress for external embeds or try to reimplement their reader',()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} playback={{...p.playback,mode:'embed',externalOnly:true,url:'https://embed.example.test/player'}} />);
  expect(view.container.querySelector('video,iframe')).toBeNull();
  expect(screen.queryByRole('link',{name:'Mở trình phát'})).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Server này không hỗ trợ phát tại đây.');
  expect(p.save).not.toHaveBeenCalled();
});
it('double taps seek on either side without pausing from the compatibility click',async()=>{
  const {video}=await readyPlayer();video.currentTime=100;
  pointer(video,'pointerdown',40);pointer(video,'pointerup',40);
  pointer(video,'pointerdown',40);pointer(video,'pointerup',40);
  expect(video.currentTime).toBe(90);
  fireEvent.click(video);
  expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
  pointer(video,'pointerdown',260);pointer(video,'pointerup',260);
  pointer(video,'pointerdown',260);pointer(video,'pointerup',260);
  expect(video.currentTime).toBe(100);
});
it('double tapping the center requests fullscreen once without toggling playback',async()=>{
  const {view,video}=await readyPlayer();const enter=vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(view.container.firstElementChild!,'requestFullscreen',{value:enter,configurable:true});
  pointer(video,'pointerdown',150);pointer(video,'pointerup',150);
  pointer(video,'pointerdown',150);pointer(video,'pointerup',150);
  fireEvent.click(video);fireEvent.doubleClick(video);
  expect(enter).toHaveBeenCalledTimes(1);
  expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
});
it('double tapping the central play button also opens fullscreen without two play/pause changes',async()=>{
  const {view}=await readyPlayer();const enter=vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(view.container.firstElementChild!,'requestFullscreen',{value:enter,configurable:true});
  const center=screen.getByRole('button',{name:'Phát video'});
  pointer(center,'pointerdown',150);pointer(center,'pointerup',150);fireEvent.click(center);
  pointer(center,'pointerdown',150);pointer(center,'pointerup',150);fireEvent.click(center);
  expect(enter).toHaveBeenCalledTimes(1);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
});
it('ignores scrolling gestures and cancelled touches',async()=>{
  const {video}=await readyPlayer();video.currentTime=100;
  pointer(video,'pointerdown',40);pointer(video,'pointermove',40,100);pointer(video,'pointerup',40,100);
  pointer(video,'pointerdown',40);pointer(video,'pointercancel',40);pointer(video,'pointerup',40);
  expect(video.currentTime).toBe(100);
  expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
});
it('single taps toggle controls while playing instead of pausing the film',async()=>{
  const {view,video}=await readyPlayer();
  vi.useFakeTimers();fireEvent.playing(video);
  pointer(video,'pointerdown',150);pointer(video,'pointerup',150);
  act(()=>vi.advanceTimersByTime(321));
  expect(view.container.querySelector('[data-player-controls]')).toHaveClass('opacity-0');
  expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
  pointer(video,'pointerdown',150);pointer(video,'pointerup',150);
  act(()=>vi.advanceTimersByTime(321));
  expect(view.container.querySelector('[data-player-controls]')).toHaveClass('opacity-100');
});
it('shows the hover timestamp without seeking, then commits only when dragging ends',async()=>{
  const {video}=await readyPlayer();video.currentTime=50;
  const slider=screen.getByRole('slider',{name:'Vị trí phát'});
  vi.spyOn(slider.parentElement!,'getBoundingClientRect').mockReturnValue(rect);
  pointer(slider,'pointermove',150);
  expect(screen.getByRole('tooltip')).toHaveTextContent('10:00');
  expect(video.currentTime).toBe(50);
  pointer(slider,'pointerdown',150);
  fireEvent.change(slider,{target:{value:'600'}});
  expect(video.currentTime).toBe(50);
  expect(slider).toHaveAttribute('aria-valuetext','10:00 / 20:00');
  pointer(slider,'pointerup',150);
  expect(video.currentTime).toBe(600);
  expect(screen.queryByRole('tooltip')).toBeNull();
});
it('shows decoded quality and changes it when the active HLS level changes',async()=>{
  mock.supported=true;
  const view=render(<AnimeVideo {...props()} />);
  await waitFor(()=>expect(mock.instances).toHaveLength(1));
  act(()=>mock.instances[0].handlers.level('level',{level:1}));
  expect(screen.getByLabelText('Chất lượng đang phát')).toHaveTextContent('720p');
  fireEvent.click(screen.getByRole('button',{name:'Cài đặt video'}));
  expect(screen.getByText('Đang phát: Tự động · 720p')).toBeInTheDocument();
  const video=view.container.querySelector('video')!;
  Object.defineProperty(video,'videoHeight',{value:1080,configurable:true});fireEvent(video,new Event('resize'));
  expect(screen.getByLabelText('Chất lượng đang phát')).toHaveTextContent('1080p');
});
it('explains a single source rendition instead of offering unavailable lower qualities',async()=>{
  mock.supported=true;
  render(<AnimeVideo {...props()} />);
  await waitFor(()=>expect(mock.instances).toHaveLength(1));
  mock.instances[0].levels=[{height:1080,bitrate:3500000}];
  act(()=>mock.instances[0].handlers.manifest());
  fireEvent.click(screen.getByRole('button',{name:'Cài đặt video'}));
  expect(screen.getByLabelText('Chất lượng video')).toBeDisabled();
  expect(screen.getByText('Server chỉ cung cấp 1080p; không có mức thấp hơn để chọn.')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Chế độ dữ liệu'),{target:{value:'saver'}});
  expect(screen.getByText(/Tiết kiệm giảm tải trước/)).toBeInTheDocument();
});
it('applies a lower rendition when the source actually provides multiple levels',async()=>{
  mock.supported=true;
  render(<AnimeVideo {...props()} />);
  await waitFor(()=>expect(mock.instances).toHaveLength(1));
  act(()=>mock.instances[0].handlers.manifest());
  fireEvent.click(screen.getByRole('button',{name:'Cài đặt video'}));
  const quality=screen.getByLabelText('Chất lượng video');
  expect(quality).not.toBeDisabled();
  fireEvent.change(quality,{target:{value:'0'}});
  expect(mock.instances[0].nextLevel).toBe(0);
  fireEvent.change(quality,{target:{value:'-1'}});
  expect(mock.instances[0].nextLevel).toBe(-1);
});
it('falls back to native iOS fullscreen when element fullscreen is unavailable',async()=>{
  const {view,video}=await readyPlayer();const native=vi.fn();
  Object.defineProperty(view.container.firstElementChild!,'requestFullscreen',{value:vi.fn().mockRejectedValue(new Error('unsupported')),configurable:true});
  Object.defineProperty(video,'webkitEnterFullscreen',{value:native,configurable:true});
  fireEvent.click(screen.getByRole('button',{name:'Toàn màn hình'}));
  await waitFor(()=>expect(native).toHaveBeenCalledTimes(1));
});

function orientationApi(lock=vi.fn().mockResolvedValue(undefined),touch=true){
  const unlock=vi.fn();
  vi.stubGlobal('screen',{orientation:{lock,unlock}});
  const media=window.matchMedia('(pointer: coarse)');
  vi.spyOn(window,'matchMedia').mockReturnValue({...media,matches:touch});
  return {lock,unlock};
}
function setFullscreen(element:Element|null){
  Object.defineProperty(document,'fullscreenElement',{value:element,configurable:true});
  fireEvent(document,new Event('fullscreenchange'));
}
it('requests landscape only after touch fullscreen succeeds and unlocks on browser back',async()=>{
  const {view}=await readyPlayer();const orientation=orientationApi();
  let complete:()=>void=()=>{};
  const root=view.container.firstElementChild!;
  Object.defineProperty(root,'requestFullscreen',{value:vi.fn(()=>new Promise<void>(resolve=>{complete=resolve;})),configurable:true});
  fireEvent.click(screen.getByRole('button',{name:'Toàn màn hình'}));
  expect(orientation.lock).not.toHaveBeenCalled();
  act(()=>{Object.defineProperty(document,'fullscreenElement',{value:root,configurable:true});complete();});
  await waitFor(()=>expect(orientation.lock).toHaveBeenCalledWith('landscape'));
  setFullscreen(root);
  expect(orientation.lock).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button',{name:'Thoát toàn màn hình'})).toBeInTheDocument();
  setFullscreen(null);
  expect(orientation.unlock).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button',{name:'Toàn màn hình'})).toBeInTheDocument();
});
it('releases landscape when leaving the player even if the lock completes late',async()=>{
  const {view}=await readyPlayer();
  let complete:()=>void=()=>{};
  const orientation=orientationApi(vi.fn(()=>new Promise<void>(resolve=>{complete=resolve;})));
  setFullscreen(view.container.firstElementChild!);
  expect(orientation.lock).toHaveBeenCalledWith('landscape');
  view.unmount();
  expect(orientation.unlock).toHaveBeenCalledTimes(1);
  await act(async()=>complete());
  expect(orientation.unlock).toHaveBeenCalledTimes(2);
});
it('keeps fullscreen working when orientation locking is rejected or unsupported',async()=>{
  const {view}=await readyPlayer();const orientation=orientationApi(vi.fn().mockRejectedValue(new DOMException('Unsupported','NotSupportedError')));
  setFullscreen(view.container.firstElementChild!);
  await waitFor(()=>expect(orientation.lock).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('button',{name:'Thoát toàn màn hình'})).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  setFullscreen(null);
  vi.stubGlobal('screen',{orientation:{}});
  setFullscreen(view.container.firstElementChild!);
  expect(screen.getByRole('button',{name:'Thoát toàn màn hình'})).toBeInTheDocument();
});
it('preserves desktop orientation and ignores fullscreen belonging to another element',async()=>{
  const {view}=await readyPlayer();const orientation=orientationApi(undefined,false);
  setFullscreen(view.container.firstElementChild!);
  expect(orientation.lock).not.toHaveBeenCalled();
  setFullscreen(null);
  const media=window.matchMedia('');vi.mocked(window.matchMedia).mockReturnValue({...media,matches:true});
  setFullscreen(document.body);
  expect(orientation.lock).not.toHaveBeenCalled();
  expect(orientation.unlock).not.toHaveBeenCalled();
});
it('handles native video fullscreen orientation and releases it when native fullscreen ends',async()=>{
  const {video}=await readyPlayer();const orientation=orientationApi();
  fireEvent(video,new Event('webkitbeginfullscreen'));
  expect(orientation.lock).toHaveBeenCalledWith('landscape');
  fireEvent(video,new Event('webkitendfullscreen'));
  expect(orientation.unlock).toHaveBeenCalledTimes(1);
});
it('permits orientation locking for embedded playback and tracks its fullscreen lifecycle',()=>{
  const orientation=orientationApi();const p=props();
  const view=render(<AnimeVideo {...p} playback={{...p.playback,mode:'embed'}} />);
  const frame=view.container.querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')?.split(' ')).toContain('allow-orientation-lock');
  setFullscreen(frame);
  expect(orientation.lock).toHaveBeenCalledWith('landscape');
  setFullscreen(null);
  expect(orientation.unlock).toHaveBeenCalledTimes(1);
});
