import { Link, useNavigate } from 'react-router-dom';
import { Play, Star, MessageCircle } from 'lucide-react';
import MangaDetailLayout from '@/components/manga/MangaDetailLayout';
import LibraryActions from '@/components/manga/LibraryActions';
import ChapterList from '@/components/manga/ChapterList';
import { type AnimeDetailData, useAnimePreferences } from '@/lib/anime';
import { animePresentation } from '@/lib/animePresentation';
import { useUserStore } from '@/store/userStore';

export default function AnimeDetail({ detail }: {detail: AnimeDetailData}) {
  const anime = detail.anime;
  const server = detail.servers.find(s => s.index === detail.defaultServer) || detail.servers[0];
  const chapters = (server?.episodes || []).map((e, i) => ({id: e.slug, mangaId: anime.id, number: Number(e.name) || i + 1, title: e.name, pages: [], uploadDate: '', scanlationGroup: server.name}));
  const navigate = useNavigate();
  const owner = useUserStore(s => s.user?.id || '');
  const prefs = useAnimePreferences();
  const manga = animePresentation(anime);
  return <MangaDetailLayout manga={manga} detailCover={manga.cover} description={anime.description}
    coverView={(className, alt) => <img src={manga.cover} alt={alt} className={className} />}
    authorLabel={anime.directors?.join(', ') || 'Đang cập nhật'} viewsLabel="— lượt xem" statusLabel={anime.status}
    genrePath={(g, i) => '/anime?genre=' + encodeURIComponent(anime.genreSlugs?.[i] || g)}
    rating={<div className="flex items-center gap-2 mt-3 text-sm text-muted-foreground"><Star className="w-5 h-5 text-manga-yellow" /><span>{anime.rating || '—'}</span><span className="text-xs">IMDb · {anime.quality} · {anime.language}</span></div>}
    actions={<>
      {server?.episodes[0] && <Link to={'/watch/' + anime.id + '/' + encodeURIComponent(server.episodes[0].slug) + '?server=' + server.index} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-bold comic-shadow hover:brightness-110 transition-all"><Play className="w-4 h-4" />Xem ngay</Link>}
      <LibraryActions isFollowed={(prefs.follows[owner] || []).includes(anime.id)} isBookmarked={(prefs.bookmarks[owner] || []).includes(anime.id)}
        handleToggleFollow={() => {prefs.remember(owner, anime);prefs.toggle(owner, 'follows', anime.id);}} handleToggleBookmark={() => {prefs.remember(owner, anime);prefs.toggle(owner, 'bookmarks', anime.id);}} bookmarkLabel="Lưu anime" />
    </>}>
    <p className="text-xs text-muted-foreground mt-6">Nguồn CoiAnime · Danh sách đã lưu và theo dõi trên thiết bị này</p>
    <div className="mt-12 bg-card rounded-xl comic-border p-6"><ChapterList chapters={chapters} mangaId={anime.id} mangaTitle={anime.title} unitLabel="Tập" defaultSortAsc onNavigateChapter={ch => navigate('/watch/' + anime.id + '/' + encodeURIComponent(ch.id) + '?server=' + server.index)} /></div>
    <div id="anime-comments" className="mt-12 mb-16"><h2 className="text-lg font-comic text-gradient flex gap-2 items-center"><MessageCircle className="w-5 h-5" />Bình luận</h2><div className="mt-4 bg-card border border-border rounded-xl p-6 text-sm text-muted-foreground">Chưa có dịch vụ bình luận cho anime.</div></div>
  </MangaDetailLayout>;
}
