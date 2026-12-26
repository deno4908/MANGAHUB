import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type Hls from 'hls.js';
import { Loader2, Maximize, Minimize, PictureInPicture2, RotateCcw, RotateCw, Volume2, VolumeX, Play, Pause, Settings2, Gauge, Check, Captions } from 'lucide-react';
import type { AnimeProgress } from '@/lib/anime';
import { useAnimePreferences } from '@/lib/anime';
import type { Playback } from '@/hooks/useAnimeApi';
import { createAnimeLandscapeLock } from '@/lib/animeFullscreen';

interface Props {
  playback: Playback; poster: string; title: string; resume?: AnimeProgress;
  save: (seconds: number, duration: number) => void; next: () => void; retry: () => void;
}
const clock = (n: number) => {const value=Number.isFinite(n)?Math.floor(n):0;return (value>=3600?Math.floor(value/3600)+':':'')+String(Math.floor(value/60)%60).padStart(2,'0')+':'+String(value%60).padStart(2,'0');};

export default function AnimeVideo({playback, poster, title, resume, save, next, retry}: Props) {
  const videoRef=useRef<HTMLVideoElement>(null);
  const containerRef=useRef<HTMLDivElement>(null);
  const hlsRef=useRef<Hls>();
  const saveRef=useRef(save);saveRef.current=save;
  const resumeRef=useRef(resume);resumeRef.current=resume;
  const savedAt=useRef(0);
  const pendingResume=useRef(useAnimePreferences.getState().rememberPosition && !!resume && Number.isFinite(resume.seconds) && resume.seconds>0);
  const [resumeTime,setResumeTime]=useState<number|null>(null);
  const [levels,setLevels]=useState<{value:number;label:string}[]>([]);
  const [nativeHls,setNativeHls]=useState(false);
  const [quality,setQuality]=useState(-1);
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  const [playing,setPlaying]=useState(false);
  const [muted,setMuted]=useState(false);
  const [volume,setVolume]=useState(1);
  const [position,setPosition]=useState(0);
  const [duration,setDuration]=useState(0);
  const [buffered,setBuffered]=useState(0);
  const [controls,setControls]=useState(true);
  const [menu,setMenu]=useState(false);
  const [fullscreenActive,setFullscreenActive]=useState(false);
  const [landscapeLock]=useState(createAnimeLandscapeLock);
  const [captions,setCaptions]=useState<{index:number;label:string}[]>([]);
  const [caption,setCaption]=useState(-1);
  const [seekPreview,setSeekPreview]=useState<number|null>(null);
  const seeking=useRef(false);
  const seekValue=useRef(0);
  const lastInteraction=useRef(Date.now());
  const touchStart=useRef<{id:number;x:number;y:number;at:number;moved:boolean}>();
  const previousTap=useRef<{x:number;y:number;at:number;zone:number}>();
  const lastTouch=useRef(0);
  const touchTimer=useRef<ReturnType<typeof setTimeout>>();
  const mouseTimer=useRef<ReturnType<typeof setTimeout>>();
  const feedbackTimer=useRef<ReturnType<typeof setTimeout>>();
  const [feedback,setFeedback]=useState<number|null>(null);
  const timelineRef=useRef<HTMLDivElement>(null);
  const [timelineHover,setTimelineHover]=useState<{seconds:number;ratio:number}|null>(null);
  const [activeQuality,setActiveQuality]=useState('Tự động');
  const prefs=useAnimePreferences();
  const showControls=()=>{lastInteraction.current=Date.now();setControls(true);};
  useEffect(()=>{
    if(!playing || menu || !controls || seekPreview!==null)return;
    let timer:ReturnType<typeof setTimeout>;
    const hide=()=>{const remaining=3200-(Date.now()-lastInteraction.current);if(remaining>0)timer=setTimeout(hide,remaining);else setControls(false);};
    timer=setTimeout(hide,3200);
    return()=>clearTimeout(timer);
  },[playing,menu,controls,seekPreview]);
  useEffect(()=>{
    const video=videoRef.current;
    const sync=()=>{
      const active=!!containerRef.current?.contains(document.fullscreenElement);
      setFullscreenActive(active);
      if(active)landscapeLock.enter();else landscapeLock.exit();
    };
    const nativeBegin=()=>{setFullscreenActive(true);landscapeLock.enter();};
    const nativeEnd=()=>{setFullscreenActive(false);landscapeLock.exit();};
    document.addEventListener('fullscreenchange',sync);
    video?.addEventListener('webkitbeginfullscreen',nativeBegin);video?.addEventListener('webkitendfullscreen',nativeEnd);
    return()=>{document.removeEventListener('fullscreenchange',sync);video?.removeEventListener('webkitbeginfullscreen',nativeBegin);video?.removeEventListener('webkitendfullscreen',nativeEnd);landscapeLock.exit();};
  },[landscapeLock]);
  useEffect(()=>()=>{clearTimeout(touchTimer.current);clearTimeout(mouseTimer.current);clearTimeout(feedbackTimer.current);},[]);

  useEffect(()=>{
    const video=videoRef.current;
    if(!video || playback.mode!=='hls')return;
    let disposed=false;
    // Authenticated playlists are text: use temporary blob URLs (video + optional shared audio) so segments still load directly from the CDN.
    const blobs:string[]=[];
    const blobUrl=(text:string)=>{
      if(!text || typeof URL==='undefined' || typeof URL.createObjectURL!=='function' || typeof Blob==='undefined')return '';
      const url=URL.createObjectURL(new Blob([text],{type:'application/vnd.apple.mpegurl'}));blobs.push(url);return url;
    };
    const videoBlob=blobUrl(playback.playlist || '');
    const audioBlob=blobUrl(playback.audioPlaylist || '');
    let sourceUrl=videoBlob || playback.url;
    if(videoBlob && audioBlob){
      const master='#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="'+audioBlob+'"\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS="avc1.640020,mp4a.40.2",AUDIO="audio"\n'+videoBlob+'\n';
      sourceUrl=blobUrl(master) || sourceUrl;
    }
    const preconnectHost=playback.host && /^[a-z0-9.-]+$/i.test(playback.host) ? playback.host : '';
    if(preconnectHost && !document.querySelector(`link[data-anime-preconnect="${preconnectHost}"]`)){
      const link=document.createElement('link');link.rel='preconnect';link.href='https://'+preconnectHost;link.crossOrigin='anonymous';link.dataset.animePreconnect=preconnectHost;document.head.appendChild(link);
    }
    setBusy(true);setError('');setQuality(-1);setLevels([]);setNativeHls(false);setPosition(0);setDuration(0);setActiveQuality('Tự động');savedAt.current=0;
    const config=useAnimePreferences.getState();
    video.playbackRate=Number(config.speed)||1;video.muted=config.defaultMuted;setMuted(video.muted);
    const start=async()=>{
      // Chromium can return "maybe" for native HLS while failing to play it.
      // Prefer MSE/hls.js there; Safari keeps its efficient native path.
      const safari=/AppleWebKit/.test(navigator.userAgent) && /Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|OPR|Android/.test(navigator.userAgent);
      const native=()=>{setNativeHls(true);video.src=sourceUrl;video.load();};
      if(!videoBlob && safari && video.canPlayType('application/vnd.apple.mpegurl')){native();return;}
      const {default:HlsClass}=await import('hls.js');
      if(disposed)return;
      if(!HlsClass.isSupported()){
        if(video.canPlayType('application/vnd.apple.mpegurl')){native();return;}
        setError('Trình duyệt chưa hỗ trợ định dạng của server này. Hãy chọn server khác.');setBusy(false);return;
      }
      const connection=(navigator as Navigator & {connection?:{downlink?:number;saveData?:boolean}}).connection;
      const quality=config.dataMode==='quality';
      const saver=config.dataMode==='saver' || !quality && connection?.saveData;
      // Keep a deeper buffer and a high starting bandwidth in quality mode so 1080p/high-frame-rate
      // levels start immediately and stay smooth instead of downshifting on the first fragments.
      const hls=new HlsClass({enableWorker:true,lowLatencyMode:false,startFragPrefetch:true,
        capLevelToPlayerSize:config.dataMode!=='quality',
        maxDevicePixelRatio:quality?3:saver?1:2,
        maxBufferLength:saver?10:quality?30:20,maxMaxBufferLength:saver?18:quality?60:35,backBufferLength:6,
        maxBufferSize:(quality?64:24)*1024*1024,maxBufferHole:0.3,maxFragLookUpTolerance:0.25,
        abrEwmaDefaultEstimate:quality?8_000_000:Math.min(5_000_000,Math.max(500_000,(connection?.downlink||2)*700_000)),
        manifestLoadingTimeOut:12000,manifestLoadingMaxRetry:3,levelLoadingTimeOut:12000,levelLoadingMaxRetry:3,
        fragLoadingTimeOut:18000,fragLoadingMaxRetry:4});
      hlsRef.current=hls;
      hls.on(HlsClass.Events.MANIFEST_PARSED,()=>{
        if(disposed)return;
        setLevels(hls.levels.map((l,i)=>({value:i,label:l.height?l.height+'p':l.bitrate?Math.round(l.bitrate/1000)+' kbps':'Nguồn gốc'})));
        if(saver){const suitable=hls.levels.map((l,i)=>({height:l.height,index:i})).filter(l=>l.height<=480);if(suitable.length)hls.autoLevelCapping=suitable[suitable.length-1].index;}
        if(quality && hls.levels.length > 1)hls.currentLevel=hls.levels.length-1;
        if(!pendingResume.current)void video.play().catch(()=>{if(!disposed){setBusy(false);setControls(true);}});
      });
      hls.on(HlsClass.Events.LEVEL_SWITCHED,(_,data)=>{
        if(disposed)return;const level=hls.levels[data.level];
        if(level?.height)setActiveQuality(level.height+'p');
      });
      let recovered=false;
      hls.on(HlsClass.Events.ERROR,(_,data)=>{
        if(!data.fatal || disposed)return;
        if(data.type===HlsClass.ErrorTypes.MEDIA_ERROR && !recovered){recovered=true;hls.recoverMediaError();return;}
        hls.stopLoad();setBusy(false);setControls(true);
        setError(data.type===HlsClass.ErrorTypes.NETWORK_ERROR?'Không kết nối được server phát. Thử lại hoặc chọn server khác bên dưới.':'Server này cung cấp video chưa tương thích. Hãy thử server khác.');
      });
      hls.attachMedia(video);
      hls.loadSource(sourceUrl);
    };
    void start().catch(()=>{if(!disposed){setError('Chưa khởi tạo được trình phát. Vui lòng thử lại.');setBusy(false);}});
    const flush=()=>{if(!pendingResume.current && video.currentTime>0 && Number.isFinite(video.duration))saveRef.current(video.currentTime,video.duration);};
    const visibility=()=>{if(document.hidden)flush();};
    const tracks=()=>setCaptions(Array.from(video.textTracks).map((t,index)=>({index,label:t.label||t.language||'Phụ đề '+(index+1)})));
    const resolution=()=>{if(video.videoHeight>0)setActiveQuality(video.videoHeight+'p');};
    video.addEventListener('resize',resolution);video.addEventListener('loadedmetadata',resolution);
    video.textTracks?.addEventListener?.('addtrack',tracks);
    document.addEventListener('visibilitychange',visibility);window.addEventListener('pagehide',flush);
    return()=>{disposed=true;flush();hlsRef.current?.destroy();hlsRef.current=undefined;video.pause();video.removeAttribute('src');video.load();for(const url of blobs)URL.revokeObjectURL(url);
      video.textTracks?.removeEventListener?.('addtrack',tracks);video.removeEventListener('resize',resolution);video.removeEventListener('loadedmetadata',resolution);document.removeEventListener('visibilitychange',visibility);window.removeEventListener('pagehide',flush);};
  },[playback.url,playback.mode,playback.playlist,playback.host]);
  useEffect(()=>{
    const hls=hlsRef.current;if(!hls)return;
    const quality=prefs.dataMode==='quality';
    const saver=prefs.dataMode==='saver' || !quality && (navigator as Navigator & {connection?:{saveData?:boolean}}).connection?.saveData;
    hls.config.maxBufferLength=saver?10:quality?30:20;
    hls.config.maxMaxBufferLength=saver?18:quality?60:35;
    hls.config.maxBufferSize=(quality?64:24)*1024*1024;
    hls.config.abrEwmaDefaultEstimate=quality?8_000_000:2_000_000;
    hls.capLevelToPlayerSize=prefs.dataMode!=='quality';
    const available=hls.levels.map((l,index)=>({height:l.height,index})).filter(l=>l.height<=480);
    hls.autoLevelCapping=saver && available.length ? available[available.length-1].index : -1;
    if(quality && hls.levels.length)hls.currentLevel=hls.levels.length-1;
    else{hls.currentLevel=-1;hls.nextLevel=-1;}
    setQuality(-1);
  },[prefs.dataMode]);

  const fullscreen=()=>{
    const video=videoRef.current as HTMLVideoElement & {webkitEnterFullscreen?:()=>void;webkitExitFullscreen?:()=>void;webkitDisplayingFullscreen?:boolean};
    const native=()=>{try{video?.webkitEnterFullscreen?.();}catch{/* Browser may require its own video fullscreen UI. */}};
    if(document.fullscreenElement)void document.exitFullscreen().catch(()=>{});
    else if(video?.webkitDisplayingFullscreen)video.webkitExitFullscreen?.();
    else if(containerRef.current?.requestFullscreen)void containerRef.current.requestFullscreen().then(()=>{
      if(containerRef.current?.contains(document.fullscreenElement))landscapeLock.enter();
    }).catch(native);
    else native();
  };
  const toggle=()=>{const video=videoRef.current;if(!video || pendingResume.current)return;if(video.paused)void video.play().catch(()=>setBusy(false));else video.pause();showControls();};
  const seek=(seconds:number)=>{const v=videoRef.current;if(v && !pendingResume.current){v.currentTime=Math.max(0,Math.min(v.duration||Infinity,seconds));setPosition(v.currentTime);}showControls();};
  const chooseResume=(seconds:number)=>{const v=videoRef.current;if(!v)return;pendingResume.current=false;setResumeTime(null);v.currentTime=seconds;setPosition(seconds);saveRef.current(seconds,v.duration);void v.play().catch(()=>{setBusy(false);showControls();});};
  const skip=(seconds:number)=>{
    if(pendingResume.current || error)return;
    seek((videoRef.current?.currentTime||0)+seconds);setFeedback(seconds);
    clearTimeout(feedbackTimer.current);feedbackTimer.current=setTimeout(()=>setFeedback(null),750);
  };
  const pointerDown=(e:ReactPointerEvent<HTMLElement>)=>{
    if(!['touch','pen'].includes(e.pointerType) || !e.isPrimary)return;
    lastTouch.current=Date.now();touchStart.current={id:e.pointerId,x:e.clientX,y:e.clientY,at:Date.now(),moved:false};
  };
  const pointerUp=(e:ReactPointerEvent<HTMLElement>,singleAction?:()=>void)=>{
    if(!['touch','pen'].includes(e.pointerType))return;
    lastTouch.current=Date.now();
    const start=touchStart.current;touchStart.current=undefined;
    if(!start || start.id!==e.pointerId || start.moved || Date.now()-start.at>350 || pendingResume.current || error)return;
    const rect=videoRef.current?.getBoundingClientRect();if(!rect?.width)return;
    const ratio=(e.clientX-rect.left)/rect.width;const zone=ratio<.35?-1:ratio>.65?1:0;
    const last=previousTap.current;
    if(last && Date.now()-last.at<=320 && last.zone===zone && Math.hypot(e.clientX-last.x,e.clientY-last.y)<64){
      clearTimeout(touchTimer.current);previousTap.current=undefined;e.preventDefault();
      if(zone)skip(zone*10);else fullscreen();
    }else{
      clearTimeout(touchTimer.current);previousTap.current={x:e.clientX,y:e.clientY,at:Date.now(),zone};
      touchTimer.current=setTimeout(()=>{previousTap.current=undefined;lastInteraction.current=Date.now();if(singleAction)singleAction();else setControls(value=>!value);},320);
    }
  };
  const surfaceClick=()=>{
    if(Date.now()-lastTouch.current<750)return;
    clearTimeout(mouseTimer.current);mouseTimer.current=setTimeout(toggle,230);
  };
  const moveTouch=(e:ReactPointerEvent<HTMLElement>)=>{const start=touchStart.current;if(start && start.id===e.pointerId && Math.hypot(e.clientX-start.x,e.clientY-start.y)>12)start.moved=true;};
  const cancelTouch=()=>{touchStart.current=undefined;previousTap.current=undefined;clearTimeout(touchTimer.current);};
  const timelinePoint=(x:number)=>{
    const rect=timelineRef.current?.getBoundingClientRect();
    if(!rect?.width || !Number.isFinite(duration) || duration<=0)return null;
    const ratio=Math.max(0,Math.min(1,(x-rect.left)/rect.width));return {ratio,seconds:ratio*duration};
  };
  const finishSeek=()=>{if(!seeking.current)return;seeking.current=false;seek(seekValue.current);setSeekPreview(null);setTimelineHover(null);};
  const displayPosition=seekPreview??position;
  const qualityLabel=(quality===-1 && activeQuality!=='Tự động'?'Tự động · ':'')+activeQuality;
  const visible=controls || !playing || menu || !!error;
  if(playback.mode==='embed')return <div ref={containerRef} className="overflow-hidden rounded-xl border border-border bg-black">
    {playback.externalOnly?<div role="status" className="aspect-video flex flex-col items-center justify-center gap-4 p-5 text-center"><Play className="h-9 w-9 text-primary" /><p className="text-sm text-zinc-300">Server này không hỗ trợ phát tại đây. Vui lòng chọn server khác có cùng tập ở bên dưới.</p></div>
      :<iframe key={playback.url} src={playback.url} title={title} referrerPolicy="no-referrer" allow="autoplay; fullscreen; picture-in-picture" sandbox="allow-scripts allow-same-origin allow-presentation allow-orientation-lock" allowFullScreen className="w-full aspect-video border-0" />}
  </div>;
  return <div ref={containerRef} tabIndex={0} className="relative aspect-video overflow-hidden rounded-xl border border-border bg-black text-white outline-none group [&:fullscreen]:rounded-none [&:fullscreen]:border-0" onPointerDownCapture={e=>{if((e.target as Element).closest('button,input,select'))showControls();}} onFocusCapture={showControls} onPointerMove={e=>{if(e.pointerType==='mouse')showControls();}} onPointerLeave={e=>{if(e.pointerType==='mouse' && playing && !menu && !seeking.current)setControls(false);}}
    onKeyDown={e=>{if((e.target as HTMLElement).matches('input,select,button') || e.ctrlKey || e.altKey || e.metaKey)return;
      if([' ','k'].includes(e.key)){e.preventDefault();toggle();}
      if(['ArrowLeft','j','ArrowRight','l'].includes(e.key)){e.preventDefault();seek((videoRef.current?.currentTime||0)+(['ArrowLeft','j'].includes(e.key)?-10:10));}
      if(['ArrowUp','ArrowDown'].includes(e.key) && videoRef.current){e.preventDefault();videoRef.current.volume=Math.max(0,Math.min(1,videoRef.current.volume+(e.key==='ArrowUp' ? 0.1 : -0.1)));}
      if(e.key==='f'){e.preventDefault();fullscreen();}if(e.key==='m' && videoRef.current){e.preventDefault();videoRef.current.muted=!videoRef.current.muted;}}}>
    <video ref={videoRef} title={title} poster={poster} autoPlay={!pendingResume.current} playsInline preload="metadata" className="w-full h-full object-contain touch-manipulation" onClick={surfaceClick} onDoubleClick={e=>{if(Date.now()-lastTouch.current<750)return;clearTimeout(mouseTimer.current);e.preventDefault();fullscreen();}}
      onPointerDown={pointerDown} onPointerUp={e=>pointerUp(e)} onPointerMove={moveTouch}
      onPointerCancel={cancelTouch}
      onWaiting={()=>setBusy(true)} onCanPlay={()=>setBusy(false)} onPlaying={()=>{if(pendingResume.current){videoRef.current?.pause();return;}setBusy(false);setPlaying(true);}}
      onVolumeChange={()=>{setMuted(!!videoRef.current?.muted);setVolume(videoRef.current?.volume || 0);}}
      onLoadedMetadata={()=>{const v=videoRef.current;if(!v)return;setDuration(v.duration);const row=resumeRef.current;if(pendingResume.current){if(row && Number.isFinite(v.duration) && row.seconds<v.duration-5){v.pause();setResumeTime(row.seconds);}else{pendingResume.current=false;void v.play().catch(()=>{});}}setBusy(false);}}
      onTimeUpdate={()=>{const v=videoRef.current;if(!v || pendingResume.current)return;setPosition(v.currentTime);if(v.buffered.length)setBuffered(v.buffered.end(v.buffered.length-1));if(v.currentTime>0 && Number.isFinite(v.duration) && Date.now()-savedAt.current>5000){savedAt.current=Date.now();save(v.currentTime,v.duration);}}}
      onPause={()=>{setPlaying(false);const v=videoRef.current;if(!pendingResume.current && v && v.currentTime>0 && Number.isFinite(v.duration))save(v.currentTime,v.duration);}}
      onError={()=>{if(!hlsRef.current){setError('Không tải được video từ server này. Vui lòng thử lại hoặc đổi server.');setBusy(false);}}}
      onEnded={()=>{const v=videoRef.current;if(v && Number.isFinite(v.duration))save(v.duration,v.duration);if(useAnimePreferences.getState().autoNext)next();}} />
    <div className={`absolute inset-x-0 top-0 bg-gradient-to-b from-black/75 to-transparent px-4 py-3 pointer-events-none transition-opacity ${visible?'opacity-100':'opacity-0'}`}><p className="truncate text-xs sm:text-sm font-semibold">{title}</p></div>
    {busy && !error && <div className="absolute inset-0 flex items-center justify-center pointer-events-none"><Loader2 aria-label="Đang tải video" className="h-10 w-10 animate-spin text-primary" /></div>}
    {visible && !busy && !error && resumeTime===null && <div className="absolute inset-0 flex items-center justify-center gap-5 sm:gap-0 pb-12 sm:pb-0 pointer-events-none">
      <button onClick={()=>skip(-10)} aria-label="Tua lùi 10 giây" className="pointer-events-auto relative flex h-12 w-12 sm:hidden items-center justify-center rounded-full bg-black/45"><RotateCcw className="h-7 w-7" /><span className="absolute pt-0.5 text-[9px] font-bold">10</span></button>
      <button onClick={surfaceClick} onPointerDown={pointerDown} onPointerUp={e=>pointerUp(e,toggle)} onPointerMove={moveTouch} onPointerCancel={cancelTouch} onDoubleClick={e=>{if(Date.now()-lastTouch.current<750)return;clearTimeout(mouseTimer.current);e.preventDefault();fullscreen();}} aria-label={playing?'Tạm dừng video':'Phát video'} className={`pointer-events-auto touch-manipulation flex h-14 w-14 sm:h-20 sm:w-20 items-center justify-center rounded-full bg-black/50 border border-white/15 shadow-xl hover:bg-primary/90 transition ${playing?'sm:hidden':''}`}>{playing?<Pause className="h-7 w-7 fill-current" />:<Play className="ml-1 h-7 w-7 sm:h-10 sm:w-10 fill-current" />}</button>
      <button onClick={()=>skip(10)} aria-label="Tua tiến 10 giây" className="pointer-events-auto relative flex h-12 w-12 sm:hidden items-center justify-center rounded-full bg-black/45"><RotateCw className="h-7 w-7" /><span className="absolute pt-0.5 text-[9px] font-bold">10</span></button>
    </div>}
    {feedback!==null && <div role="status" className={`absolute top-1/2 -translate-y-1/2 pointer-events-none flex h-16 w-16 items-center justify-center rounded-full bg-black/70 text-sm font-bold ${feedback<0?'left-[15%]':'right-[15%]'}`}>{feedback>0?'+':''}{feedback}s</div>}
    {error && <div className="absolute inset-0 flex items-center justify-center bg-black/85 p-5 text-center"><div className="max-w-md"><p role="alert" className="text-sm text-zinc-200">{error}</p><button onClick={retry} className="mt-4 inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground"><RotateCcw className="h-4 w-4" />Thử lại</button></div></div>}
    <div data-player-controls className={`absolute inset-x-0 bottom-0 pointer-events-none bg-gradient-to-t from-black/95 via-black/65 to-transparent px-3 pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-5 sm:pt-8 transition-opacity ${visible?'opacity-100':'opacity-0'}`}>
      <div ref={timelineRef} className={`relative h-7 sm:h-5 flex items-center ${visible?'pointer-events-auto':''}`} onPointerMove={e=>{showControls();setTimelineHover(timelinePoint(e.clientX));}} onPointerLeave={()=>{if(!seeking.current)setTimelineHover(null);}}>
        {(timelineHover || seekPreview!==null) && <div role="tooltip" aria-label="Thời điểm tua đến" className="absolute bottom-full mb-1 -translate-x-1/2 pointer-events-none rounded-md border border-white/20 bg-black/90 px-2 py-1 text-xs font-semibold tabular-nums shadow-lg" style={{left:`clamp(30px, ${100*(seekPreview!==null && duration?seekPreview/duration:timelineHover?.ratio||0)}%, calc(100% - 30px))`}}>{clock(seekPreview??timelineHover?.seconds??0)}</div>}
        <div className="absolute inset-x-0 h-1 rounded-full bg-white/20"><div className="absolute h-full bg-white/40 rounded-full" style={{width:(duration?100*buffered/duration:0)+'%'}} /><div className="absolute h-full rounded-full bg-primary" style={{width:(duration?100*displayPosition/duration:0)+'%'}} /></div>
        <input aria-label="Vị trí phát" aria-valuetext={clock(displayPosition)+' / '+clock(duration)} type="range" min="0" max={Number.isFinite(duration)?duration:0} step="0.1" value={displayPosition}
          onPointerDown={e=>{if(pendingResume.current)return;seeking.current=true;seekValue.current=position;setSeekPreview(position);showControls();try{e.currentTarget.setPointerCapture?.(e.pointerId);}catch{/* Native range still supports dragging. */}}}
          onPointerUp={finishSeek} onLostPointerCapture={finishSeek} onBlur={finishSeek}
          onPointerCancel={()=>{seeking.current=false;setSeekPreview(null);setTimelineHover(null);}}
          onChange={e=>{const value=Number(e.target.value);if(seeking.current){seekValue.current=value;setSeekPreview(value);}else seek(value);}}
          className="relative h-7 sm:h-5 w-full cursor-pointer touch-none appearance-none bg-transparent [&::-webkit-slider-runnable-track]:bg-transparent [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-moz-range-track]:bg-transparent [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-primary" />
      </div>
      <div className={`flex items-center gap-1 sm:gap-3 ${visible?'pointer-events-auto':''}`}>
        <button onClick={toggle} aria-label={playing?'Tạm dừng':'Phát'} className="hidden sm:block p-1.5 hover:text-primary">{playing?<Pause className="h-5 w-5 fill-current" />:<Play className="h-5 w-5 fill-current" />}</button>
        <button onClick={()=>skip(-10)} aria-label="Lùi 10 giây" title="Lùi 10 giây" className="hidden sm:block relative p-1.5 hover:text-primary"><RotateCcw className="h-5 w-5" /><span className="absolute inset-0 flex items-center justify-center pt-0.5 text-[7px] font-bold">10</span></button>
        <button onClick={()=>skip(10)} aria-label="Tiến 10 giây" title="Tiến 10 giây" className="hidden sm:block relative p-1.5 hover:text-primary"><RotateCw className="h-5 w-5" /><span className="absolute inset-0 flex items-center justify-center pt-0.5 text-[7px] font-bold">10</span></button>
        <button onClick={()=>{if(videoRef.current)videoRef.current.muted=!videoRef.current.muted;}} aria-label="Bật hoặc tắt tiếng" className="p-3 sm:p-1.5 hover:text-primary">{muted?<VolumeX className="h-5 w-5" />:<Volume2 className="h-5 w-5" />}</button>
        <input aria-label="Âm lượng" type="range" min="0" max="1" step="0.05" value={muted?0:volume} onChange={e=>{if(videoRef.current){videoRef.current.volume=Number(e.target.value);videoRef.current.muted=false;}}} className="hidden sm:block w-16 h-1 accent-primary" />
        <span className="text-[10px] sm:text-xs tabular-nums whitespace-nowrap">{clock(displayPosition)}<span className="text-white/55"> / {clock(duration)}</span></span>
        <span className="flex-1" />
        <button onClick={()=>{showControls();setMenu(!menu);}} aria-label="Cài đặt video" title={'Đang phát: '+qualityLabel} aria-expanded={menu} className="flex items-center gap-1.5 p-3 sm:p-1.5 hover:text-primary"><span aria-label="Chất lượng đang phát" className="hidden min-[360px]:inline text-[9px] sm:text-[10px] font-semibold whitespace-nowrap">{activeQuality}</span><Settings2 className="h-5 w-5" /></button>
        {document.pictureInPictureEnabled && <button aria-label="Hình trong hình" onClick={()=>{const v=videoRef.current;if(v)void v.requestPictureInPicture().catch(()=>{});}} className="hidden sm:block p-1.5 hover:text-primary"><PictureInPicture2 className="h-5 w-5" /></button>}
        <button onClick={fullscreen} aria-label={fullscreenActive?'Thoát toàn màn hình':'Toàn màn hình'} className="p-3 sm:p-1.5 hover:text-primary">{fullscreenActive?<Minimize className="h-5 w-5" />:<Maximize className="h-5 w-5" />}</button>
      </div>
    </div>
    {menu && <div className="absolute right-3 bottom-14 z-10 w-60 max-h-[70%] overflow-y-auto scrollbar-hide rounded-xl border border-white/15 bg-zinc-950/95 p-3 shadow-xl backdrop-blur text-xs">
      <div className="mb-3 flex items-center justify-between font-semibold"><span className="flex items-center gap-2"><Settings2 className="h-4 w-4" />Cài đặt phát</span><button onClick={()=>setMenu(false)} aria-label="Đóng cài đặt video"><Check className="h-4 w-4" /></button></div>
      <p className="mb-3 text-[10px] text-zinc-400">Đang phát: {qualityLabel}</p>
      <label className="mb-3 flex items-center justify-between gap-2">Chất lượng<select aria-label="Chất lượng video" aria-describedby={levels.length<2?'anime-quality-note':undefined} disabled={levels.length<2} value={quality} onChange={e=>{const value=Number(e.target.value);const hls=hlsRef.current;if(!hls || (value!==-1 && !levels.some(level=>level.value===value)))return;setQuality(value);hls.autoLevelCapping=-1;hls.nextLevel=value;}} className="max-w-36 rounded bg-zinc-800 p-1.5 disabled:opacity-60"><option value={-1}>{nativeHls?'Trình duyệt':levels.length===1?levels[0].label:'Tự động'}</option>{levels.length>1 && levels.map(l=><option key={l.value} value={l.value}>{l.label}</option>)}</select></label>
      {levels.length<2 && <p id="anime-quality-note" className="mb-3 text-[10px] leading-relaxed text-zinc-400">{nativeHls?'Trình duyệt đang tự quản lý chất lượng video.':levels.length===1?`Server chỉ cung cấp ${levels[0].label}; không có mức thấp hơn để chọn.`:'Đang đọc các mức chất lượng từ server.'}</p>}
      <label className="mb-3 flex items-center justify-between gap-2"><span className="flex items-center gap-1"><Gauge className="h-3 w-3" />Tốc độ</span><select aria-label="Tốc độ phát" value={prefs.speed} onChange={e=>{prefs.configure({speed:e.target.value});if(videoRef.current)videoRef.current.playbackRate=Number(e.target.value);}} className="rounded bg-zinc-800 p-1.5">{['0.75','1','1.25','1.5','2'].map(v=><option key={v} value={v}>{v}×</option>)}</select></label>
      <label className="mb-3 flex items-center justify-between gap-2">Dữ liệu<select aria-label="Chế độ dữ liệu" value={prefs.dataMode} onChange={e=>prefs.configure({dataMode:e.target.value as typeof prefs.dataMode})} className="rounded bg-zinc-800 p-1.5"><option value="balanced">Cân bằng</option><option value="quality">Ưu tiên đẹp</option><option value="saver">Tiết kiệm</option></select></label>
      {levels.length===1 && prefs.dataMode==='saver' && <p className="mb-3 text-[10px] leading-relaxed text-zinc-400">Tiết kiệm giảm tải trước; không thay đổi độ phân giải khi nguồn chỉ có một mức.</p>}
      {captions.length>0 && <label className="mb-3 flex items-center justify-between gap-2"><span className="flex items-center gap-1"><Captions className="h-3 w-3" />Phụ đề</span><select aria-label="Phụ đề" value={caption} onChange={e=>{const index=Number(e.target.value);setCaption(index);if(videoRef.current)Array.from(videoRef.current.textTracks).forEach((t,i)=>t.mode=i===index?'showing':'disabled');}} className="max-w-36 rounded bg-zinc-800 p-1.5"><option value={-1}>Tắt</option>{captions.map(t=><option key={t.index} value={t.index}>{t.label}</option>)}</select></label>}
      <p className="hidden sm:block text-[10px] leading-relaxed text-zinc-400">Chế độ cân bằng tự chọn chất lượng theo màn hình và mạng, tải trước có giới hạn.</p>
    </div>}
    {resumeTime!==null && !error && <div role="dialog" aria-modal="true" aria-labelledby="anime-resume-title" className="absolute inset-0 z-20 flex items-center justify-center bg-black/85 p-3 sm:p-6">
      <div className="w-full max-w-sm text-center"><h2 id="anime-resume-title" className="text-sm sm:text-lg font-bold">Tiếp tục xem?</h2><p className="mt-1.5 text-xs sm:text-sm text-zinc-300">Bạn đã xem đến <strong className="text-white tabular-nums">{clock(resumeTime)}</strong>.</p>
        <div className="mt-3 sm:mt-5 flex flex-wrap justify-center gap-2"><button autoFocus onClick={()=>chooseResume(Math.min(resumeTime,Math.max(0,duration-1)))} className="rounded-lg bg-primary px-4 py-2 text-xs sm:text-sm font-semibold text-primary-foreground">Tiếp tục xem từ {clock(resumeTime)}</button><button onClick={()=>chooseResume(0)} className="rounded-lg border border-white/20 bg-white/10 px-4 py-2 text-xs sm:text-sm font-semibold">Xem từ đầu</button></div>
      </div>
    </div>}
  </div>;
}
