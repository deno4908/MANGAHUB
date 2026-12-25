import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ChevronLeft, ChevronRight, List, Settings, MessageCircle } from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import ChapterList from '@/components/manga/ChapterList';
import { type AnimeDetailData, type AnimeServer, type AnimeEpisode, useAnimePreferences } from '@/lib/anime';
import { resolveAnimePlayback } from '@/hooks/useAnimeApi';
import { useUserStore } from '@/store/userStore';
import AnimeVideo from './AnimeVideo';
import AnimeLoadState from './AnimeLoadState';

export default function AnimePlayer({ detail, episodeSlug }: {detail: AnimeDetailData; episodeSlug: string}) {
  const [open, setOpen] = useState(false);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const owner = useUserStore(s => s.user?.id || '');
  const prefs = useAnimePreferences();
  const anime = detail.anime;
  const requestedServer = params.has('server') ? Number(params.get('server')) : detail.defaultServer;
  const server = detail.servers.find(s => s.index === requestedServer) || detail.servers[0];
  const episode = server?.episodes.find(e => e.slug === episodeSlug) || server?.episodes.find(e => e.name === episodeSlug)
    || (episodeSlug === '1' ? server?.episodes[0] : undefined);
  const index = server?.episodes.findIndex(e => e.slug === episode?.slug) ?? -1;
  const go = (entry: AnimeEpisode, target = server) => {
    if (target) {navigate('/watch/' + anime.id + '/' + encodeURIComponent(entry.slug) + '?server=' + target.index);setOpen(false);}
  };
  const next = () => {if (server?.episodes[index + 1]) go(server.episodes[index + 1]);};
  const playback = useQuery({queryKey: ['anime', owner, 'play', anime.id, server?.index, episode?.slug],
    enabled: !!owner && !!server && !!episode, staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: false,
    queryFn: ({signal}) => resolveAnimePlayback(anime.id, server.index, episode.slug, signal)});
  const progress = prefs.history[owner]?.[anime.id];
  const resume = progress?.episode === episode?.slug && progress?.server === server?.index ? progress : undefined;
  const chapters = (server?.episodes || []).map((e, i) => ({id: e.slug, mangaId: anime.id, number: Number(e.name) || i + 1,
    title: e.name, pages: [], uploadDate: '', scanlationGroup: server?.name || ''}));
  const switchServer = (target: AnimeServer) => {
    const entry = target.episodes.find(e => e.slug === episode?.slug) || target.episodes.find(e => e.name === episode?.name) || target.episodes[0];
    if (entry) go(entry, target);
  };
  return <div className="min-h-screen bg-background">
    <header className="sticky top-0 z-40 border-b border-border bg-card/95 backdrop-blur-md"><div className="container mx-auto px-4 h-14 flex items-center gap-3">
      <Link to={'/anime/' + anime.id} aria-label="Chi tiết anime" className="p-2 rounded-lg hover:bg-secondary"><ArrowLeft className="w-5 h-5" /></Link>
      <div className="min-w-0 flex-1"><h1 className="text-sm font-semibold truncate">{anime.title}</h1><p className="text-xs text-muted-foreground">Tập {episode?.name || '—'} · {server?.name}</p></div>
      <button aria-label="Danh sách tập" aria-expanded={open} onClick={() => setOpen(!open)} className="p-2 hover:bg-secondary rounded-lg"><List className="w-5 h-5" /></button>
      <button aria-label="Bình luận" onClick={() => document.getElementById('anime-comments')?.scrollIntoView({behavior: 'smooth', block: 'start'})} className="p-2 hover:bg-secondary rounded-lg"><MessageCircle className="w-5 h-5" /></button>
      <Link to="/settings" aria-label="Cài đặt trình xem" className="p-2 hover:bg-secondary rounded-lg"><Settings className="w-5 h-5" /></Link>
    </div></header>
    <main className="container mx-auto px-4 py-6 max-w-6xl space-y-6">
      {!episode ? <div className="p-8 text-center rounded-xl bg-card border border-border">Không tìm thấy tập phim. Hãy chọn tập khác trong danh sách.</div>
        : playback.isPending ? <AnimeLoadState /> : playback.isError ? <AnimeLoadState error retry={() => void playback.refetch()} />
          : <AnimeVideo key={anime.id + ':' + server.index + ':' + episode.slug + ':' + playback.dataUpdatedAt}
            playback={playback.data} poster={anime.backdrop || anime.poster || ''} title={anime.title + ' · Tập ' + episode.name}
            resume={resume} next={next} retry={() => void playback.refetch()}
            save={(seconds, duration) => useAnimePreferences.getState().progress(owner, {anime, episode: episode.slug, episodeName: episode.name, server: server.index, seconds, duration, updated: Date.now()})} />}
      <div className="flex flex-wrap gap-3 items-center rounded-xl bg-card border border-border p-3">
        <label className="text-sm flex gap-2 items-center">Server<select aria-label="Server phát" value={server?.index ?? ''} onChange={e => {const target=detail.servers.find(s=>s.index===Number(e.target.value));if(target)switchServer(target);}} className="bg-secondary px-2 py-1 rounded-lg max-w-48">{detail.servers.map(s=><option key={s.index} value={s.index} disabled={!s.episodes.length}>{s.name}</option>)}</select></label>
        <label className="text-sm flex gap-2 items-center">Tập<select aria-label="Chọn tập" value={episode?.slug || ''} onChange={e => {const target=server?.episodes.find(item=>item.slug===e.target.value);if(target)go(target);}} className="bg-secondary px-2 py-1 rounded-lg max-w-48">{server?.episodes.map(e=><option key={e.slug} value={e.slug}>{e.name}</option>)}</select></label>
        <label className="text-xs flex gap-2 items-center ml-auto"><input type="checkbox" checked={prefs.autoNext} onChange={e=>prefs.configure({autoNext:e.target.checked})} />Tự chuyển tập</label>
      </div>
      <div className="flex justify-center flex-wrap gap-3">
        <button disabled={index <= 0} onClick={() => go(server.episodes[index - 1])} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-secondary text-sm font-semibold disabled:opacity-40"><ChevronLeft className="w-4 h-4" />Tập trước</button>
        <Link to={'/anime/' + anime.id} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-secondary text-sm font-semibold"><List className="w-4 h-4" />Chi tiết anime</Link>
        <button disabled={index < 0 || index >= (server?.episodes.length || 0) - 1} onClick={next} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-40">Tập sau<ChevronRight className="w-4 h-4" /></button>
      </div>
      {open && <div className="bg-card rounded-xl comic-border p-6"><ChapterList chapters={chapters} mangaId={anime.id} unitLabel="Tập" defaultSortAsc onNavigateChapter={ch => {const target=server?.episodes.find(e=>e.slug===ch.id);if(target)go(target);}} /></div>}
      <p className="text-xs text-muted-foreground">Tiến trình xem HLS được lưu trên thiết bị này. Video được tải trực tiếp từ server phát.</p>
      <div id="anime-comments" className="scroll-mt-20 bg-card rounded-xl border border-border p-6"><h2 className="font-comic text-lg text-gradient flex items-center gap-2"><MessageCircle className="w-5 h-5" />Bình luận</h2><p className="text-sm text-muted-foreground mt-4">Chưa có dịch vụ bình luận cho anime.</p></div>
    </main>
  </div>;
}
