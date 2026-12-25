import { useState } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Trophy, Flame, Clock, Star } from 'lucide-react';
import { useAnimeBrowse, useAnimeStats, withAnimeStats, animeStars } from '@/hooks/useAnimeApi';
import AnimeLoadState from './AnimeLoadState';
import { animeCover } from '@/lib/animePresentation';
import { AnimeGrid } from './AnimeGrid';

const tabs = [{key: 'trending', label: 'Xu hướng', icon: Flame}, {key: 'latest', label: 'Mới nhất', icon: Clock}, {key: 'rating', label: 'Đánh giá cao', icon: Star}, {key: 'completed', label: 'Hoàn thành', icon: Trophy}];
export default function AnimeRankings() {
  const [tab, setTab] = useState('trending');
  const query = useAnimeBrowse('sort=' + (tab === 'trending' ? 'popular' : 'latest'));
  const stats = useAnimeStats(query.data?.items || []);
  const rows = withAnimeStats(query.data?.items || [],stats.data);
  const items = tab === 'completed' ? rows.filter(a => a.status === 'Hoàn thành') : tab === 'rating' ? [...rows].sort((a,b)=>animeStars(b)-animeStars(a)) : rows;
  if(query.isPending)return <AnimeLoadState />;
  if(query.isError)return <AnimeLoadState error retry={()=>void query.refetch()} />;
  return <div className="container mx-auto px-4 py-8"><div className="flex items-center gap-3 mb-6"><div className="accent-line" /><Trophy className="w-6 h-6 text-primary" /><h1 className="ed-heading text-2xl">Bảng Xếp Hạng</h1></div>
    <div className="flex flex-wrap gap-2 mb-6">{tabs.map(t => <button key={t.key} onClick={() => setTab(t.key)} className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-bold transition-all ${tab === t.key ? 'bg-primary text-primary-foreground comic-shadow' : 'bg-secondary text-muted-foreground hover:text-foreground border border-border/50'}`}><t.icon className="w-4 h-4" />{t.label}</button>)}</div>
    <p className="text-xs text-muted-foreground mb-4">Dữ liệu MangaHub{['rating','completed'].includes(tab) ? ' · Lọc trong danh sách mới cập nhật hiện tại' : ''}</p>
    {tab !== 'trending' ? <AnimeGrid items={items} /> : <div className="space-y-2">{items.map((a, i) => <motion.div key={a.id} initial={{opacity: 0, x: -20}} animate={{opacity: 1, x: 0}} transition={{delay: Math.min(i * .02, .45)}}><Link to={'/anime/' + a.id} className="flex items-center gap-4 p-3 rounded-xl bg-card border border-border/50 hover:border-primary/30 transition-all group"><span className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-sm shrink-0 ${i === 0 ? 'bg-yellow-500/20 text-yellow-500' : i === 1 ? 'bg-slate-400/20 text-slate-400' : i === 2 ? 'bg-orange-500/20 text-orange-500' : 'bg-secondary text-muted-foreground'}`}>{i + 1}</span><img src={animeCover(a)} alt={a.title} className="w-10 h-14 object-cover rounded-lg shrink-0" /><div className="flex-1 min-w-0"><h3 className="text-sm font-bold line-clamp-1 group-hover:text-primary transition-colors">{a.title}</h3><p className="text-xs text-muted-foreground mt-1">Tập {a.episodes}</p></div><span className="text-xs text-muted-foreground">— lượt xem</span></Link></motion.div>)}</div>}
  </div>;
}
