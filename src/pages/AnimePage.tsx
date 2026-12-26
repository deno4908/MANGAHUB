import { useLocation, useParams } from 'react-router-dom';
import { Clapperboard } from 'lucide-react';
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
  const query = useAnimeDetail(id, !episode);
  const adultEnabled = useAdultEnabled();
  // Hidden catalog entries must be indistinguishable from missing films for everyone else, including direct URLs.
  if ((isAdultAnimeId(id) && !adultEnabled) || (query.error && 'status' in query.error && query.error.status === 404)) return <div className="container mx-auto px-4 py-20 text-center" role="status">
    <Clapperboard className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
    <p className="text-muted-foreground font-medium">Không tìm thấy phim này.</p>
  </div>;
  if (query.isPending) return <AnimeLoadState />;
  if (!query.data) return <AnimeLoadState error retry={() => void query.refetch()} />;
  if (episode) return <AnimePlayer detail={query.data} episodeSlug={episode} />;
  return <AnimeDetail key={id} detail={query.data} pending={query.isPlaceholderData} />;
}
