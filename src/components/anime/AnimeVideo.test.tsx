import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import AnimeVideo from './AnimeVideo';
import { useAnimePreferences, type AnimeProgress } from '@/lib/anime';

const props = () => ({playback:{mode:'hls' as const,url:'https://media.example.test/a.m3u8',episode:'tap-1',server:0,externalOnly:false},poster:'',title:'Anime',save:vi.fn(),next:vi.fn(),retry:vi.fn()});
beforeEach(()=>{
  vi.spyOn(HTMLMediaElement.prototype,'canPlayType').mockReturnValue('probably');
  vi.spyOn(HTMLMediaElement.prototype,'load').mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{});
  useAnimePreferences.setState({rememberPosition:true,autoNext:true,speed:'1',defaultMuted:false});
});
afterEach(()=>{cleanup();vi.restoreAllMocks();});
it('uses native HLS when available and flushes viewing position before leaving',()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} />);
  const video=view.container.querySelector('video')!;
  expect(video.src).toBe(p.playback.url);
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
it('restores position and moves to the next episode only when playback ends',()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} resume={{seconds:123} as AnimeProgress} />);
  const video=view.container.querySelector('video')!;
  Object.defineProperty(video,'duration',{value:1200,configurable:true});
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(123);
  expect(p.next).not.toHaveBeenCalled();
  fireEvent.ended(video);
  expect(p.next).toHaveBeenCalledTimes(1);
});
it('offers a bounded retry action on media failure and applies speed changes',()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} />);
  const video=view.container.querySelector('video')!;
  fireEvent.change(screen.getByLabelText('Tốc độ phát'),{target:{value:'1.5'}});
  expect(video.playbackRate).toBe(1.5);
  fireEvent.error(video);
  fireEvent.click(screen.getByRole('button',{name:'Thử lại'}));
  expect(p.retry).toHaveBeenCalledTimes(1);
});
it('does not invent progress for external embeds or try to reimplement their reader',()=>{
  const p=props();
  const view=render(<AnimeVideo {...p} playback={{...p.playback,mode:'embed',externalOnly:true,url:'https://embed.example.test/player'}} />);
  expect(view.container.querySelector('video,iframe')).toBeNull();
  expect(screen.getByRole('link',{name:'Mở trình phát'})).toHaveAttribute('rel','noopener noreferrer');
  expect(p.save).not.toHaveBeenCalled();
});
