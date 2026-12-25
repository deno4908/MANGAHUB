import { useEffect, useRef, useState } from 'react';
import type Hls from 'hls.js';
import { Loader2, Maximize, PictureInPicture2, RotateCcw, Volume2 } from 'lucide-react';
import type { AnimeProgress } from '@/lib/anime';
import { useAnimePreferences } from '@/lib/anime';
import type { Playback } from '@/hooks/useAnimeApi';

interface Props {
  playback: Playback; poster: string; title: string; resume?: AnimeProgress;
  save: (seconds: number, duration: number) => void; next: () => void; retry: () => void;
}
export default function AnimeVideo({playback, poster, title, resume, save, next, retry}: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls>();
  const [levels, setLevels] = useState<{value: number; label: string}[]>([]);
  const [quality, setQuality] = useState(-1);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const prefs = useAnimePreferences();
  const savedAt = useRef(0);
  const saveRef = useRef(save); saveRef.current = save;
  const resumeRef = useRef(resume); resumeRef.current = resume;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || playback.mode !== 'hls') return;
    let disposed = false;
    setBusy(true); setError(''); setLevels([]); setQuality(-1);
    video.playbackRate = Number(useAnimePreferences.getState().speed) || 1;
    video.muted = useAnimePreferences.getState().defaultMuted;
    const start = async () => {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = playback.url; video.load();
      } else {
        const {default: HlsClass} = await import('hls.js');
        if (disposed) return;
        if (!HlsClass.isSupported()) { setError('Trình duyệt chưa hỗ trợ luồng HLS này. Hãy thử server khác.'); setBusy(false); return; }
        const hls = new HlsClass({enableWorker: true, capLevelToPlayerSize: true, maxBufferLength: 20, maxMaxBufferLength: 40,
          backBufferLength: 20, maxBufferSize: 30 * 1024 * 1024, startLevel: -1,
          manifestLoadPolicy: {default: {maxTimeToFirstByteMs: 8000, maxLoadTimeMs: 12000, timeoutRetry: {maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 2000}, errorRetry: {maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 2000}}}});
        hlsRef.current = hls;
        hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
          if (disposed) return;
          setLevels(hls.levels.map((l, i) => ({value: i, label: l.height ? l.height + 'p' : Math.round(l.bitrate / 1000) + ' kbps'})));
          setBusy(false);
        });
        let recovered = false;
        hls.on(HlsClass.Events.ERROR, (_, data) => {
          if (!data.fatal || disposed) return;
          if (data.type === HlsClass.ErrorTypes.MEDIA_ERROR && !recovered) {recovered = true; hls.recoverMediaError(); return;}
          hls.stopLoad(); setBusy(false);
          setError('Không tải được luồng video. Bạn có thể thử lại hoặc đổi server.');
        });
        hls.loadSource(playback.url); hls.attachMedia(video);
      }
    };
    void start().catch(() => {if (!disposed) {setError('Chưa khởi tạo được trình phát. Vui lòng thử lại.');setBusy(false);}});
    const flush = () => {if (video.currentTime > 0 && Number.isFinite(video.duration)) saveRef.current(video.currentTime, video.duration);};
    const visibility = () => {if (document.hidden) flush();};
    document.addEventListener('visibilitychange', visibility); window.addEventListener('pagehide', flush);
    return () => {
      disposed = true; flush(); hlsRef.current?.destroy(); hlsRef.current = undefined;
      video.pause(); video.removeAttribute('src'); video.load();
      document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pagehide', flush);
    };
  }, [playback.url, playback.mode]);

  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else if (containerRef.current?.requestFullscreen) void containerRef.current.requestFullscreen().catch(() => {});
    else (videoRef.current as HTMLVideoElement & {webkitEnterFullscreen?: () => void})?.webkitEnterFullscreen?.();
  };
  if (playback.mode === 'embed') return <div className="space-y-3">
    {playback.externalOnly ? <div className="aspect-video bg-black rounded-xl flex items-center justify-center text-center p-6"><div><p className="text-zinc-300 mb-4">Server này chỉ cho phép xem trong cửa sổ riêng.</p><a href={playback.url} target="_blank" rel="noopener noreferrer" className="inline-block px-4 py-2 bg-primary text-primary-foreground rounded-lg font-semibold">Mở trình phát</a><p className="text-xs text-zinc-500 mt-3">Bạn có thể chọn server HLS khác để xem và lưu tiến trình ngay tại MangaHub.</p></div></div>
      : <iframe key={playback.url} src={playback.url} title={title} referrerPolicy="no-referrer" allow="autoplay; fullscreen; picture-in-picture" sandbox="allow-scripts allow-same-origin allow-presentation" allowFullScreen className="w-full aspect-video bg-black rounded-xl border border-border" />}
    <p className="text-xs text-muted-foreground">Chất lượng và phụ đề do trình phát của server quản lý. Server nhúng không cung cấp vị trí xem cho MangaHub.</p>
  </div>;
  return <div ref={containerRef} tabIndex={0} className="bg-black rounded-xl overflow-hidden border border-border outline-none" onKeyDown={e => {
    if ((e.target as HTMLElement).matches('input,select,button') || e.ctrlKey || e.altKey || e.metaKey) return;
    const video = videoRef.current; if (!video) return;
    if (['ArrowLeft','ArrowRight','j','l'].includes(e.key)) {e.preventDefault(); video.currentTime = Math.max(0, Math.min(video.duration || Infinity, video.currentTime + (['ArrowLeft','j'].includes(e.key) ? -10 : 10)));}
    if (e.key === 'f') {e.preventDefault();fullscreen();}
    if (e.key === 'm') {e.preventDefault();video.muted = !video.muted;}
  }}>
    <div className="relative aspect-video"><video ref={videoRef} title={title} poster={poster} controls autoPlay playsInline preload="metadata" className="w-full h-full" onWaiting={() => setBusy(true)} onCanPlay={() => setBusy(false)} onPlaying={() => setBusy(false)}
      onLoadedMetadata={() => {const v=videoRef.current;if (!v) return;const row=resumeRef.current;if (prefs.rememberPosition && row && row.seconds < v.duration - 5) v.currentTime=Math.max(0,row.seconds);setBusy(false);}}
      onTimeUpdate={() => {const v=videoRef.current;if (v && v.currentTime > 0 && Number.isFinite(v.duration) && Date.now()-savedAt.current>5000) {savedAt.current=Date.now();save(v.currentTime,v.duration);}}}
      onPause={() => {const v=videoRef.current;if (v && v.currentTime>0 && Number.isFinite(v.duration)) save(v.currentTime,v.duration);}}
      onError={() => {setError('Video chưa tải được. Hãy thử lại hoặc chọn server khác.');setBusy(false);}}
      onEnded={() => {const v=videoRef.current;if(v && Number.isFinite(v.duration)) save(v.duration,v.duration);if(useAnimePreferences.getState().autoNext) next();}} />
      {busy && !error && <div className="absolute inset-0 pointer-events-none flex items-center justify-center"><Loader2 className="w-10 h-10 animate-spin text-white" /></div>}
      {error && <div className="absolute inset-0 bg-black/80 flex items-center justify-center p-6 text-center"><div><p className="text-sm text-zinc-200">{error}</p><button onClick={retry} className="inline-flex gap-2 items-center mt-4 px-4 py-2 bg-primary text-primary-foreground rounded-lg"><RotateCcw className="w-4 h-4" />Thử lại</button></div></div>}
    </div>
    <div className="flex flex-wrap items-center gap-3 px-3 py-2 text-xs text-zinc-300">
      <label className="flex gap-2 items-center">Chất lượng<select aria-label="Chất lượng video" value={quality} onChange={e => {const value=Number(e.target.value);setQuality(value);if(hlsRef.current) hlsRef.current.currentLevel=value;}} className="bg-zinc-800 rounded px-2 py-1"><option value={-1}>Tự động</option>{levels.map(l => <option key={l.value} value={l.value}>{l.label}</option>)}</select></label>
      <label className="flex gap-2 items-center">Tốc độ<select aria-label="Tốc độ phát" value={prefs.speed} onChange={e => {prefs.configure({speed:e.target.value});if(videoRef.current)videoRef.current.playbackRate=Number(e.target.value);}} className="bg-zinc-800 rounded px-2 py-1">{['0.75','1','1.25','1.5','2'].map(v=><option key={v} value={v}>{v}×</option>)}</select></label>
      <button aria-label="Bật hoặc tắt tiếng" onClick={() => {if(videoRef.current)videoRef.current.muted=!videoRef.current.muted;}} className="p-1.5"><Volume2 className="w-4 h-4" /></button>
      {document.pictureInPictureEnabled && <button aria-label="Hình trong hình" onClick={() => {const v=videoRef.current;if(v)void v.requestPictureInPicture().catch(()=>{});}} className="p-1.5"><PictureInPicture2 className="w-4 h-4" /></button>}
      <button aria-label="Toàn màn hình" onClick={fullscreen} className="p-1.5 ml-auto"><Maximize className="w-4 h-4" /></button>
    </div>
  </div>;
}
