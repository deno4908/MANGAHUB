import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, ChevronLeft, ChevronRight, List, Settings, Play, MessageCircle } from 'lucide-react';
import { useState } from 'react';
import ChapterList from '@/components/manga/ChapterList';
import { type Anime } from '@/lib/anime';
import { animeChapters } from '@/lib/animePresentation';

export default function AnimePlayer({ anime, episode }: {anime: Anime; episode: number}) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  return <div className="min-h-screen bg-background">
    <header className="sticky top-0 z-40 border-b border-border bg-card/95 backdrop-blur-md"><div className="container mx-auto px-4 h-14 flex items-center gap-3">
      <Link to={'/anime/' + anime.id} aria-label="Chi tiết anime" className="p-2 rounded-lg hover:bg-secondary"><ArrowLeft className="w-5 h-5" /></Link><div className="min-w-0 flex-1"><h1 className="text-sm font-semibold truncate">{anime.title}</h1><p className="text-xs text-muted-foreground">Tập {episode}</p></div>
      <button aria-label="Danh sách tập" aria-expanded={open} onClick={() => setOpen(!open)} className="p-2 hover:bg-secondary rounded-lg"><List className="w-5 h-5" /></button>
      <button aria-label="Bình luận" onClick={() => document.getElementById('anime-comments')?.scrollIntoView({behavior: 'smooth', block: 'start'})} className="p-2 hover:bg-secondary rounded-lg"><MessageCircle className="w-5 h-5" /></button>
      <Link to="/settings" aria-label="Cài đặt trình xem" className="p-2 hover:bg-secondary rounded-lg"><Settings className="w-5 h-5" /></Link>
    </div></header>
    <main className="container mx-auto px-4 py-6 max-w-6xl space-y-6">
      <div className="aspect-video rounded-xl bg-black border border-border flex items-center justify-center p-5"><div className="text-center max-w-sm"><Play className="w-12 h-12 text-primary mx-auto mb-4" /><h2 className="text-white font-semibold">Trình xem anime đã sẵn sàng</h2><p className="text-sm text-zinc-400 mt-2">Video và phụ đề sẽ xuất hiện tại đây sau khi kết nối nguồn phát.</p><p className="text-xs text-zinc-500 mt-3">Chưa phát video hoặc ghi lịch sử xem cho dữ liệu mẫu.</p></div></div>
      <div className="flex justify-center flex-wrap gap-3">
        <button disabled={episode <= 1} onClick={() => navigate('/watch/' + anime.id + '/' + (episode - 1))} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-secondary text-sm font-semibold disabled:opacity-40"><ChevronLeft className="w-4 h-4" />Tập trước</button>
        <Link to={'/anime/' + anime.id} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-secondary text-sm font-semibold"><List className="w-4 h-4" />Chi tiết anime</Link>
        <button disabled={episode >= anime.episodes} onClick={() => navigate('/watch/' + anime.id + '/' + (episode + 1))} className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-40">Tập sau<ChevronRight className="w-4 h-4" /></button>
      </div>
      {open && <div className="bg-card rounded-xl comic-border p-6"><ChapterList chapters={animeChapters(anime)} mangaId={anime.id} unitLabel="Tập" defaultSortAsc onNavigateChapter={ch => {navigate('/watch/' + anime.id + '/' + ch.number); setOpen(false);}} /></div>}
      <div id="anime-comments" className="scroll-mt-20 bg-card rounded-xl border border-border p-6"><h2 className="font-comic text-lg text-gradient flex items-center gap-2"><MessageCircle className="w-5 h-5" />Bình luận</h2><p className="text-sm text-muted-foreground mt-4">Bình luận tập phim sẽ hoạt động khi kết nối API anime.</p></div>
    </main>
  </div>;
}
