import { Link, useNavigate } from 'react-router-dom';
import { Play } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ratingApi } from '@/lib/api';
import RatingStars from '@/components/manga/RatingStars';
import CommentSection from '@/components/manga/CommentSection';
import { animeIdentity, animeEpisodeIdentity } from '@/lib/animeIdentity';
import { useAnimeStats, withAnimeStats, animeStars } from '@/hooks/useAnimeApi';
import MangaDetailLayout from '@/components/manga/MangaDetailLayout';
import LibraryActions from '@/components/manga/LibraryActions';
import ChapterList from '@/components/manga/ChapterList';
import { type AnimeDetailData, useAnimePreferences } from '@/lib/anime';
import { animePresentation } from '@/lib/animePresentation';
import { useUserStore } from '@/store/userStore';
import { animeCredits, inlineEpisode } from '@/lib/animePlayback';

export default function AnimeDetail({ detail, pending = false }: {detail: AnimeDetailData; pending?: boolean}) {
  const stats = useAnimeStats([detail.anime]);
  const anime = withAnimeStats([detail.anime],stats.data)[0];
  const server = detail.servers.find(s => s.index === detail.defaultServer && s.episodes.some(inlineEpisode))
    || detail.servers.find(s => s.episodes.some(inlineEpisode)) || detail.servers[0];
  const chapters = (server?.episodes || []).map((e, i) => ({id: e.slug, mangaId: anime.id, number: Number(e.name) || i + 1, title: /^\d+$/.test(e.name) ? '' : e.name, pages: [], uploadDate: '', scanlationGroup: server.name}));
  const navigate = useNavigate();
  const owner = useUserStore(s => s.user?.id || '');
  const client = useQueryClient();
  const myRating = useQuery({queryKey:['anime',owner,'my-rating',anime.id],enabled:!!owner,staleTime:60_000,retry:false,queryFn:()=>ratingApi.getMyRating(animeIdentity(anime.id))});
  const chapterMap = Object.fromEntries(detail.servers.flatMap(s=>s.episodes.map(e=>[animeEpisodeIdentity(e.name),'Tập '+(Number(e.name)||e.name)])));
  const prefs = useAnimePreferences();
  const saved = prefs.rememberPosition ? prefs.history[owner]?.[anime.id] : undefined;
  const resumeServer = saved && detail.servers.find(s=>s.index===saved.server && s.episodes.some(e=>e.slug===saved.episode && inlineEpisode(e)));
  const watchServer = resumeServer || server;
  const watchEpisode = resumeServer && saved ? saved.episode : server?.episodes.find(inlineEpisode)?.slug;
  const manga = animePresentation(anime);
  return <MangaDetailLayout manga={manga} detailCover={manga.cover} description={anime.description}
    coverView={(className, alt) => <img src={manga.cover} alt={alt} className={className} fetchPriority="high" referrerPolicy="no-referrer" />}
    authorLabel={animeCredits(anime)} yearLabel={anime.year ? 'Năm phát hành: ' + anime.year : 'Năm phát hành: Chưa có thông tin từ nguồn'} viewsLabel={(anime.views == null ? '…' : anime.views.toLocaleString('vi-VN'))+' lượt xem'} statusLabel={anime.status}
    genrePath={(g, i) => '/anime?genre=' + encodeURIComponent(anime.genreSlugs?.[i] || g)}
    rating={<div className="mt-3 space-y-2"><RatingStars rating={animeStars(anime)} count={anime.ratingCount || 0} size="md" mangaSlug={animeIdentity(anime.id)} interactive userScore={myRating.data?.score} onRated={()=>{void client.invalidateQueries({queryKey:['anime',owner,'stats']});void myRating.refetch();}} /><p className="text-xs text-muted-foreground">{!anime.ratingCount ? 'Chưa có đánh giá trên MangaHub. ' : ''}{anime.rating ? `IMDb ${anime.rating}/10 · ` : ''}{[anime.quality,anime.language].filter(Boolean).join(' · ')}</p></div>}
    actions={!pending && <>
      {watchEpisode && <Link to={'/watch/' + anime.id + '/' + encodeURIComponent(watchEpisode) + '?server=' + watchServer.index} className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-bold comic-shadow hover:brightness-110 transition-all"><Play className="w-4 h-4" />{resumeServer ? 'Xem tiếp' : 'Xem ngay'}</Link>}
      <LibraryActions isFollowed={(prefs.follows[owner] || []).includes(anime.id)} isBookmarked={(prefs.bookmarks[owner] || []).includes(anime.id)}
        handleToggleFollow={() => {prefs.remember(owner, anime);prefs.toggle(owner, 'follows', anime.id);}} handleToggleBookmark={() => {prefs.remember(owner, anime);prefs.toggle(owner, 'bookmarks', anime.id);}} bookmarkLabel="Lưu anime" />
    </>}>
    <div className="mt-12 bg-card rounded-xl comic-border p-6">{pending
      ? <p role="status" className="text-sm text-muted-foreground">Đang tải danh sách tập…</p>
      : <ChapterList chapters={chapters} mangaId={anime.id} mangaTitle={anime.title} unitLabel="Tập" defaultSortAsc onNavigateChapter={ch => navigate('/watch/' + anime.id + '/' + encodeURIComponent(ch.id) + '?server=' + server.index)} />}</div>
    {!pending && <div id="anime-comments" className="mt-12 mb-16 scroll-mt-20"><CommentSection mangaSlug={animeIdentity(anime.id)} chapterMap={chapterMap} /></div>}
  </MangaDetailLayout>;
}
