import { Link } from 'react-router-dom';
import { ArrowRight, ChevronDown } from 'lucide-react';
import type { Anime } from '@/lib/anime';
import { useAnimePreferences } from '@/lib/anime';
import { useUserStore } from '@/store/userStore';
import LibraryActions from '@/components/manga/LibraryActions';
import { AnimePoster } from './AnimeGrid';
import { animeCredits } from '@/lib/animePlayback';

export default function AnimeWatchInfo({anime}: {anime: Anime}) {
  const owner = useUserStore(s => s.user?.id || '');
  const prefs = useAnimePreferences();
  return <section aria-labelledby="anime-watch-info" className="ed-card p-4 sm:p-6 space-y-4">
    <div className="flex items-start gap-4 sm:gap-5">
      <Link to={'/anime/' + anime.id} aria-label={'Chi tiết ' + anime.title} className="w-20 sm:w-28 shrink-0 aspect-[2/3] overflow-hidden rounded-lg border border-border bg-muted">
        <AnimePoster anime={anime} />
      </Link>
      <div className="min-w-0 flex-1">
        <p className="text-[10px] font-bold uppercase tracking-widest text-primary mb-1.5">Thông tin phim</p>
        <h2 id="anime-watch-info" className="ed-heading text-lg sm:text-2xl leading-snug"><Link to={'/anime/' + anime.id} className="hover:text-primary transition-colors">{anime.title}</Link></h2>
        {anime.originalTitle && <p className="text-xs sm:text-sm text-muted-foreground mt-1.5">{anime.originalTitle}</p>}
        <div className="flex flex-wrap items-center gap-2 mt-3 text-[10px] sm:text-xs">
          <span className={anime.status === 'Hoàn thành' ? 'tag-pill tag-completed' : 'tag-pill tag-ongoing'}>{anime.status}</span>
          {anime.quality && <span className="rounded border border-border px-2 py-0.5 font-semibold">{anime.quality}</span>}
          {anime.language && <span className="text-muted-foreground">{anime.language}</span>}
          {anime.episodes > 0 && <span className="text-muted-foreground">{anime.episodes} tập</span>}
          <span className="text-muted-foreground">Năm phát hành: {anime.year > 0 ? anime.year : 'Chưa có thông tin từ nguồn'}</span>
          {!!anime.rating && <span className="text-manga-yellow">IMDb {anime.rating}/10</span>}
        </div>
        <p className="text-xs text-muted-foreground mt-3">{animeCredits(anime)}</p>
      </div>
    </div>
    {anime.genres.length > 0 && <div className="flex flex-wrap gap-1.5">{anime.genres.map((genre,i) => <Link key={genre} to={'/anime?genre=' + encodeURIComponent(anime.genreSlugs?.[i] || genre)} className="tag-pill hover:bg-primary/15 hover:text-primary transition-colors">{genre}</Link>)}</div>}
    {anime.description && <details className="group border-t border-border pt-3" open>
      <summary className="flex cursor-pointer list-none items-center justify-between text-sm font-semibold">Giới thiệu phim<ChevronDown className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-180" /></summary>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground whitespace-pre-line">{anime.description}</p>
    </details>}
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
      <LibraryActions isFollowed={(prefs.follows[owner] || []).includes(anime.id)} isBookmarked={(prefs.bookmarks[owner] || []).includes(anime.id)}
        handleToggleFollow={() => {prefs.remember(owner,anime);prefs.toggle(owner,'follows',anime.id);}}
        handleToggleBookmark={() => {prefs.remember(owner,anime);prefs.toggle(owner,'bookmarks',anime.id);}} bookmarkLabel="Lưu anime" />
      <Link to={'/anime/' + anime.id} className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-primary hover:underline sm:ml-auto">Xem chi tiết<ArrowRight className="h-3.5 w-3.5" /></Link>
    </div>
  </section>;
}
