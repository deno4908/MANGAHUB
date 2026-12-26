import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, MessageCircle } from 'lucide-react';
import { useState, useRef, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import ChapterList from '@/components/manga/ChapterList';
import { type AnimeDetailData, type AnimeServer, type AnimeEpisode, useAnimePreferences } from '@/lib/anime';
import { isAdultAnimeId, resolveAnimePlayback } from '@/hooks/useAnimeApi';
import { useUserStore } from '@/store/userStore';
import AnimeVideo from './AnimeVideo';
import AnimeLoadState from './AnimeLoadState';
import CommentSection from '@/components/manga/CommentSection';
import { animeIdentity, animeEpisodeIdentity } from '@/lib/animeIdentity';
import { mangaApi } from '@/lib/api';
import AnimeWatchInfo from './AnimeWatchInfo';
import { useSettingsStore } from '@/store/settingsStore';
import { alternativeEpisode, inlineEpisode, matchingEpisode } from '@/lib/animePlayback';

function adultServerForMode(servers: AnimeServer[], mode: string): AnimeServer | undefined {
  if (!servers?.length) return undefined;
  const parsed = servers.map(server => ({
    server,
    hevc: /^HEVC/i.test(server.name || ''),
    resolution: Number((server.name || '').match(/(\d+)\s*p/i)?.[1]) || 0,
  }));
  const h264 = parsed.filter(entry => !entry.hevc);
  const pool = h264.length ? h264 : parsed;
  const connection = typeof navigator !== 'undefined' ? (navigator as Navigator & {connection?: {saveData?: boolean}}).connection : undefined;
  const small = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 720px)').matches;
  let target = 720;
  if (mode === 'quality') target = 1080;
  else if (mode === 'saver' || connection?.saveData || (mode === 'balanced' && small)) target = 480;
  return pool.slice().sort((a, b) => Math.abs(a.resolution - target) - Math.abs(b.resolution - target) || a.server.index - b.server.index)[0]?.server;
}

export default function AnimePlayer({ detail, episodeSlug }: {detail: AnimeDetailData; episodeSlug: string}) {
  const [open, setOpen] = useState(false);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const owner = useUserStore(s => s.user?.id || '');
  const prefs = useAnimePreferences();
  const anime = detail.anime;
  const requestedServer = params.has('server') ? Number(params.get('server')) : detail.defaultServer;
  const server = detail.servers.find(s => s.index === requestedServer) || detail.servers[0];
  const episode = server?.episodes.find(e => e.slug === episodeSlug) || server?.episodes.find(e => e.name === episodeSlug)
    || (episodeSlug === '1' ? server?.episodes[0] : undefined);
  const recovery = useMemo(() => server && episode && !inlineEpisode(episode)
    ? alternativeEpisode(detail.servers, server, episode) : undefined, [detail.servers, server, episode]);
  const recovered = location.state?.animeRecovery as {id:string; episode:string; server:number; from:string} | undefined;
  useEffect(() => {
    if (recovery) navigate('/watch/' + anime.id + '/' + encodeURIComponent(recovery.episode.slug) + '?server=' + recovery.server.index,
      {replace:true, state:{animeRecovery:{id:anime.id,episode:recovery.episode.slug,server:recovery.server.index,from:server.name}}});
  }, [anime.id, navigate, recovery, server?.name]);
  const index = server?.episodes.findIndex(e => e.slug === episode?.slug) ?? -1;
  const viewSession = useRef<{key:string;id:string;started:number;last:number;watched:number;ready:Promise<boolean>;counted:boolean}>();
  useEffect(()=>{viewSession.current=undefined;},[anime.id,episode?.slug]);
  const saveProgress = (seconds:number,duration:number) => {
    if(!episode)return;
    useAnimePreferences.getState().progress(owner,{anime,episode:episode.slug,episodeName:episode.name,server:server.index,seconds,duration,updated:Date.now()});
    const hiddenView=()=>useUserStore.getState().user?.role==='admin' && Boolean(useSettingsStore.getState().settings.privacy.silentViewTracking);
    if(hiddenView())return;
    if(!viewSession.current){
      const id=crypto.randomUUID();
      viewSession.current={key:episode.slug,id,started:Date.now(),last:seconds,watched:0,counted:false,
        ready:mangaApi.startViewSession(animeIdentity(anime.id),{chapterId:animeEpisodeIdentity(episode.name),readSessionId:id}).then(r=>!!r.session_started).catch(()=>false)};
    }
    const session=viewSession.current;
    session.watched+=Math.max(0,Math.min(6,seconds-session.last));session.last=seconds;
    if(!session.counted && session.watched>=12 && Date.now()-session.started>=15_000){
      session.counted=true;
      void session.ready.then(ready=>ready && !hiddenView() && mangaApi.addView(animeIdentity(anime.id),animeEpisodeIdentity(episode.name),{readSessionId:session.id,elapsedSeconds:Math.floor((Date.now()-session.started)/1000),progress:duration?100*seconds/duration:0,pageSeen:1,totalPages:1})).catch(()=>{});
    }
  };
  const go = (entry: AnimeEpisode, target = server) => {
    if (target) {navigate('/watch/' + anime.id + '/' + encodeURIComponent(entry.slug) + '?server=' + target.index);setOpen(false);}
  };
  const lastDataMode = useRef(prefs.dataMode);
  useEffect(() => {
    const changed = lastDataMode.current !== prefs.dataMode;
    lastDataMode.current = prefs.dataMode;
    if (!isAdultAnimeId(anime.id) || !episode || !server) return;
    const preferred = adultServerForMode(detail.servers, prefs.dataMode);
    if (!preferred || preferred.index === server.index) return;
    // Data mode controls automatic quality; an explicit manual server choice is only replaced when data mode changes.
    if (!changed && server.index !== detail.defaultServer) return;
    const entry = matchingEpisode(preferred, episode);
    if (entry) navigate('/watch/' + anime.id + '/' + encodeURIComponent(entry.slug) + '?server=' + preferred.index, {replace: true});
  }, [prefs.dataMode, anime.id, detail.defaultServer, detail.servers, episode?.slug, episode?.name, server?.index, navigate]);
  const next = () => {if (server?.episodes[index + 1]) go(server.episodes[index + 1]);};
  const playback = useQuery({queryKey: ['anime', owner, 'play', anime.id, server?.index, episode?.slug, episode?.variant],
    enabled: !!owner && !!server && !!episode && inlineEpisode(episode), staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: false,
    queryFn: ({signal}) => resolveAnimePlayback(anime.id, server.index, episode.slug, signal, episode.variant)});
  const progress = prefs.history[owner]?.[anime.id];
  const resume = progress?.episode === episode?.slug && progress?.server === server?.index ? progress : undefined;
  const chapters = (server?.episodes || []).map((e, i) => ({id: e.slug, mangaId: anime.id, number: Number(e.name) || i + 1,
    title: e.name, pages: [], uploadDate: '', scanlationGroup: server?.name || ''}));
  const switchServer = (target: AnimeServer) => {
    const entry = episode ? matchingEpisode(target, episode) : target.episodes.find(inlineEpisode);
    if (entry) go(entry, target);
  };
  return <div className="min-h-screen bg-background">
    <main className="container mx-auto px-4 py-5 sm:py-6 max-w-6xl space-y-5">
      <nav aria-label="Đường dẫn" className="flex items-center gap-1.5 text-[11px] sm:text-xs text-muted-foreground min-w-0">
        <Link to="/" className="shrink-0 hover:text-primary">Trang chủ</Link><ChevronRight className="h-3 w-3 shrink-0" />
        <Link to={'/anime/' + anime.id} className="min-w-0 truncate hover:text-primary">{anime.title}</Link><ChevronRight className="h-3 w-3 shrink-0" />
        <span aria-current="page" className="shrink-0 text-foreground">Tập {episode ? Number(episode.name) || episode.name : '—'}</span>
      </nav>
      <div className="space-y-1"><h1 className="ed-heading text-xl sm:text-2xl leading-snug">{anime.title}</h1><p className="text-xs text-muted-foreground">Đang xem tập {episode ? Number(episode.name) || episode.name : '—'} · {server?.name}</p></div>
      {recovered?.id === anime.id && recovered.episode === episode?.slug && recovered.server === server?.index && <p role="status" className="rounded-lg border border-border bg-secondary px-4 py-3 text-sm text-muted-foreground">{recovered.from} không hỗ trợ phát tại đây. Đã chuyển cùng tập sang {server.name}.</p>}
      {!episode ? <div className="p-8 text-center rounded-xl bg-card border border-border">Không tìm thấy tập phim. Hãy chọn tập khác trong danh sách.</div>
        : !inlineEpisode(episode) ? <div role="status" className="p-8 text-center rounded-xl bg-card border border-border">{recovery ? 'Đang chuyển cùng tập sang server khả dụng…' : 'Server này không hỗ trợ phát tại đây và chưa có server khác cho cùng tập. Vui lòng chọn tập khác hoặc thử lại sau.'}</div>
        : playback.isPending ? <AnimeLoadState /> : playback.isError ? <AnimeLoadState error retry={() => void playback.refetch()} />
          : <AnimeVideo key={anime.id + ':' + server.index + ':' + episode.slug + ':' + playback.dataUpdatedAt}
            playback={playback.data} poster={anime.backdrop || anime.poster || ''} title={anime.title + ' · Tập ' + episode.name}
            resume={resume} next={next} retry={() => void playback.refetch()}
            save={saveProgress} />}
      <div className="rounded-xl border border-border bg-card p-4 space-y-4">
        <div className="flex flex-wrap gap-3 items-center">
        <label className="text-sm flex gap-2 items-center">Server<select aria-label="Server phát" value={server?.index ?? ''} onChange={e => {const target=detail.servers.find(s=>s.index===Number(e.target.value));if(target)switchServer(target);}} className="bg-secondary px-2 py-1 rounded-lg max-w-48">{detail.servers.map(s=>{const playable=episode ? !!matchingEpisode(s,episode) : s.episodes.some(inlineEpisode);return <option key={s.index} value={s.index} disabled={!playable}>{s.name}{!playable ? ' (không khả dụng cho tập này)' : ''}</option>;})}</select></label>
        <label className="text-sm flex gap-2 items-center">Tập<select aria-label="Chọn tập" value={episode?.slug || ''} onChange={e => {const target=server?.episodes.find(item=>item.slug===e.target.value);if(target)go(target);}} className="bg-secondary px-2 py-1 rounded-lg max-w-48">{server?.episodes.map(e=><option key={e.slug} value={e.slug}>{e.name}</option>)}</select></label>
        <label className="text-xs flex gap-2 items-center ml-auto"><input type="checkbox" checked={prefs.autoNext} onChange={e=>prefs.configure({autoNext:e.target.checked})} />Tự chuyển tập</label>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Danh sách tập phim">{server?.episodes.slice(Math.max(0,index-12),Math.max(24,index+13)).map(e=><button key={e.slug} onClick={()=>go(e)} aria-current={e.slug===episode?.slug?'true':undefined} className={`min-w-11 rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${e.slug===episode?.slug?'bg-primary text-primary-foreground':'bg-secondary hover:bg-primary/15 text-muted-foreground hover:text-primary'}`}>{Number(e.name)||e.name}</button>)}</div>
        {(server?.episodes.length || 0)>24 && <button className="text-xs font-semibold text-primary" onClick={()=>setOpen(!open)}>Xem tất cả {server.episodes.length} tập</button>}
      </div>
      <div className="flex justify-between items-center flex-wrap gap-2">
        <button disabled={index <= 0} onClick={() => go(server.episodes[index - 1])} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-secondary text-sm font-semibold disabled:opacity-40"><ChevronLeft className="w-4 h-4" />Tập trước</button>
        <button onClick={() => document.getElementById('anime-comments')?.scrollIntoView({behavior:'smooth',block:'start'})} className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-xs sm:text-sm font-semibold text-muted-foreground hover:text-primary"><MessageCircle className="h-4 w-4" />Bình luận</button>
        <button disabled={index < 0 || index >= (server?.episodes.length || 0) - 1} onClick={next} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-40">Tập sau<ChevronRight className="w-4 h-4" /></button>
      </div>
      {open && <div className="bg-card rounded-xl comic-border p-6"><ChapterList chapters={chapters} mangaId={anime.id} unitLabel="Tập" defaultSortAsc onNavigateChapter={ch => {const target=server?.episodes.find(e=>e.slug===ch.id);if(target)go(target);}} /></div>}
      <AnimeWatchInfo anime={anime} />
      <div id="anime-comments" className="scroll-mt-20"><CommentSection key={episode?.slug} mangaSlug={animeIdentity(anime.id)} chapterId={episode ? animeEpisodeIdentity(episode.name) : undefined} chapterLabel={episode ? 'Tập '+(Number(episode.name)||episode.name) : undefined} /></div>
    </main>
  </div>;
}
