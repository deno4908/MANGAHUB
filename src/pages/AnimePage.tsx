import { Link, useLocation, useParams } from 'react-router-dom';
import { isAdultAnimeId, useAdultEnabled, useAnimeDetail } from '@/hooks/useAnimeApi';
import AnimeLoadState from '@/components/anime/AnimeLoadState';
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
  if (id) return <AnimeEntry key={id} id={id} episode={episode} />;
  if (pathname === '/') return <AnimeHome />;
  if (pathname === '/rankings') return <AnimeRankings />;
  if (pathname === '/notifications') return <AnimeNotifications />;
  if (['/anime', '/search'].includes(pathname)) return <AnimeBrowse />;
  return <AnimeLibrary />;
}

function AnimeEntry({id, episode}: {id: string; episode?: string}) {
  const query = useAnimeDetail(id);
  const adultEnabled = useAdultEnabled();
  // Hidden catalog entries must be indistinguishable from missing films for everyone else, including direct URLs.
  if (isAdultAnimeId(id) && !adultEnabled) return <div className="container mx-auto px-4 py-20 text-center" role="status">
    <p className="text-lg font-semibold">Không tìm thấy phim</p>
    <Link to="/anime" className="text-primary text-sm font-bold mt-2 inline-block hover:underline">Khám phá anime →</Link>
  </div>;
  if (query.isPending) return <AnimeLoadState />;
  if (!query.data) return <AnimeLoadState error retry={() => void query.refetch()} />;
  if (episode) return <AnimePlayer detail={query.data} episodeSlug={episode} />;
  return <AnimeDetail key={id} detail={query.data} />;
}
