import { Link, useLocation } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Bookmark, Heart, History, X } from 'lucide-react';
import { useAnimePreferences, type Anime, type AnimeProgress } from '@/lib/anime';
import { animeCover } from '@/lib/animePresentation';
import { useUserStore } from '@/store/userStore';
import { isAdultAnimeId, useAdultEnabled } from '@/hooks/useAnimeApi';

export default function AnimeLibrary() {
  const { pathname } = useLocation();
  const owner = useUserStore(s => s.user?.id || '');
  const prefs = useAnimePreferences();
  const adultEnabled = useAdultEnabled();
  const history = pathname === '/history';
  const following = pathname === '/following';
  const kind = following ? 'follows' : 'bookmarks';
  const Icon = history ? History : following ? Heart : Bookmark;
  const title = history ? 'Lịch Sử Xem' : following ? 'Đang Theo Dõi' : 'Đã Lưu';
  const ids = prefs[kind][owner] || [];
  const progress = Object.values(prefs.history[owner] || {}).sort((a,b) => b.updated - a.updated);
  const entries: { anime: Anime; progress?: AnimeProgress }[] = (history
    ? progress.map(row => ({ anime: row.anime, progress: row }))
    : ids.map(id => prefs.records[owner]?.[id]).filter((anime): anime is Anime => !!anime).map(anime => ({ anime })))
    .filter(entry => adultEnabled || !isAdultAnimeId(entry.anime.id));
  const items = entries.map(entry => entry.anime);
  return <div className="container mx-auto px-4 py-8">
    <div className="flex items-center gap-3 mb-6"><div className="accent-line" /><Icon className="w-5 h-5 text-primary" /><h1 className="ed-heading text-2xl">{title}</h1><span className="text-sm text-muted-foreground">({items.length})</span></div>
    <p className="text-xs text-muted-foreground mb-4">Danh sách và tiến trình xem của bạn.</p>
    {!items.length ? <div className="text-center py-20"><Icon className="w-10 h-10 text-muted-foreground/30 mx-auto mb-3" /><p className="text-muted-foreground font-medium">{history ? 'Chưa xem anime nào.' : following ? 'Chưa theo dõi anime nào.' : 'Chưa lưu anime nào.'}</p><Link to="/anime" className="text-primary text-sm font-bold mt-2 inline-block hover:underline">Khám phá anime →</Link></div>
      : <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 md:gap-4">{entries.map(({ anime: a, progress: row }, i) => <motion.div key={a.id} initial={{opacity: 0, y: 10}} animate={{opacity: 1, y: 0}} transition={{delay: Math.min(i, 3) * .05}} className="group relative">
        <Link to={history && row ? '/watch/' + a.id + '/' + encodeURIComponent(row.episode) + '?server=' + row.server : '/anime/' + a.id} className="block"><div className="aspect-[3/4] rounded-lg overflow-hidden bg-muted"><img src={animeCover(a)} alt={a.title} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" /></div><p className="text-sm font-semibold mt-1.5 line-clamp-2">{a.adult ? '18+ · ' : ''}{a.title}</p>{history && row && <p className="text-xs text-muted-foreground mt-1">{row.episodeName} · {Math.floor(row.seconds / 60)} phút</p>}</Link>
        <button aria-label={'Bỏ ' + a.title} onClick={() => history ? prefs.removeProgress(owner, a.id) : prefs.toggle(owner, kind, a.id)} className="absolute top-1.5 right-1.5 p-1.5 rounded-full bg-background/80 backdrop-blur-sm opacity-0 group-hover:opacity-100 transition-opacity hover:bg-destructive/20"><X className="w-3.5 h-3.5 text-muted-foreground hover:text-destructive" /></button>
      </motion.div>)}</div>}
  </div>;
}
