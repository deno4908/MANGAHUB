import { Link, useLocation, useParams } from 'react-router-dom';
import { animePreviews } from '@/lib/anime';
import AnimeBrowse from '@/components/anime/AnimeBrowse';
import AnimeHome from '@/components/anime/AnimeHome';
import AnimeDetail from '@/components/anime/AnimeDetail';
import AnimeLibrary from '@/components/anime/AnimeLibrary';
import AnimePlayer from '@/components/anime/AnimePlayer';
import AnimeRankings from '@/components/anime/AnimeRankings';
import AnimeNotifications from '@/components/anime/AnimeNotifications';

export default function AnimePage() {
  const { pathname } = useLocation();
  const { id, episode } = useParams();
  if (id) {
    const anime = animePreviews.find(a => a.id === id);
    if (!anime || (episode !== undefined && (!/^[1-9]\d*$/.test(episode) || Number(episode) > anime.episodes))) return <div className="container mx-auto px-4 py-20 text-center"><h1 className="ed-heading text-2xl">Không tìm thấy anime hoặc tập phim</h1><Link to="/anime" className="text-primary mt-4 inline-block">Về Khám phá</Link></div>;
    return episode ? <AnimePlayer key={id + episode} anime={anime} episode={Number(episode)} /> : <AnimeDetail key={id} anime={anime} />;
  }
  if (pathname === '/') return <AnimeHome />;
  if (pathname === '/rankings') return <AnimeRankings />;
  if (pathname === '/notifications') return <AnimeNotifications />;
  if (['/anime', '/search'].includes(pathname)) return <AnimeBrowse />;
  return <AnimeLibrary />;
}
