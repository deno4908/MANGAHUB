import { useFmpOwner } from '@/hooks/useFmpOwner';
import { fmpChapterNumber, isFmp, libraryId } from '@/lib/fmp';
import { lazy, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { BookOpen } from 'lucide-react';
import LibraryActions from '@/components/manga/LibraryActions';
import ChapterList from '@/components/manga/ChapterList';
import MangaDetailLayout, { MangaDetailLoader } from '@/components/manga/MangaDetailLayout';
import RatingStars from '@/components/manga/RatingStars';
import { mangaApi } from '@/lib/api';
import { adaptMangaItem } from '@/lib/adapters';
import { parseChapterNumber } from '@/lib/readerMetadata';
import { applyLibraryStats, libraryChapterOptions, libraryChapterPath, libraryDetailOptions, libraryPath, useLibraryHistory, useLibraryOwner, useLibraryPreferences } from '@/hooks/usePrivateLibrary';
import ChapterLoadState from '@/components/reader/ChapterLoadState';
import CommentSection from '@/components/manga/CommentSection';
import { useSettingsStore } from '@/store/settingsStore';
import type { Chapter } from '@/types/manga';

const loadReader = () => import('./ChapterReader');
const ChapterReader = lazy(loadReader);
const retryTemporary = (count: number, error: Error) =>
  count < 1 && [0, 408, 500, 502, 503, 504].includes((error as Error & { status?: number }).status || 0);

export default function LibraryPage({ chapterRoute = false }: { chapterRoute?: boolean }) {
  const params = useParams();
  const fmp = params.id?.startsWith('fmp--');
  const dcnOwner = useLibraryOwner();
  const fmpOwner = useFmpOwner();
  const owner = fmp ? fmpOwner : dcnOwner;
  const loaded = useSettingsStore(s => s.loaded);
  if (!owner && !loaded) return null;
  if (!owner) return <Navigate to="/manga" replace />;

  const legacy = params.book !== undefined;
  const parts = params.id?.slice('dcn--'.length).split('.') || [];
  const book = legacy ? params.book : fmp ? 'fmp:' + parts[0] : parts[0];
  const token = legacy ? params.token : parts[1];
  if (!book || (fmp ? !/^fmp:[a-z0-9_][a-z0-9_-]{0,159}$/.test(book) : !/^[\p{L}\p{N}_!-]{1,300}$/u.test(book))
    || (!legacy && parts.length !== (chapterRoute ? 2 : 1))
    || (token !== undefined && (fmp ? !token.startsWith('fmp-ch-' + parts[0] + '--') || !/^[a-z0-9_-]{1,240}$/.test(token.slice(9 + parts[0].length)) : !/^dcn-(ch|p)-[a-zA-Z0-9_-]{1,500}$/.test(token)))) {
    return <Navigate to="/manga" replace />;
  }
  if (legacy) {
    return <Navigate replace to={token ? libraryChapterPath(book, token) : libraryPath('dcn-' + book)} />;
  }
  return <LibraryContent key={owner + ':' + book + ':' + (token || '')} owner={owner} book={book} token={token} />;
}

function LibraryContent({ owner, book, token }: { owner: string; book: string; token?: string }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const detail = useQuery({ ...libraryDetailOptions(owner, book), refetchInterval: token ? false : isFmp(book) ? 30_000 : 180_000,
    refetchOnMount: query => token && query.state.data &&
      !query.state.data.chapters.some(ch => ch.token === token || ch.legacyToken === token) ? 'always' : true,
    refetchOnWindowFocus: true, retry: retryTemporary, retryDelay: 600 });
  const chapter = useQuery({
    ...libraryChapterOptions(owner, token || ''),
    enabled: Boolean(token && (isFmp(book) || token.startsWith('dcn-p-') || detail.data?.chapters.some(ch => ch.token === token))),
    retry: retryTemporary, retryDelay: 600,
  });
  const data = detail.data;
  // Load the shared reader bundle alongside the two existing API calls.
  useEffect(() => {
    if (token) void loadReader().catch(() => {});
  }, [token]);
  const pages = useMemo(() => chapter.data?.pages.map(page => page.startsWith('/api/')
    ? (window.location.origin === 'https://standby.mangahub.art'
      ? window.location.origin + page
      : (import.meta.env.VITE_API_URL || 'http://localhost:8000') + page)
    : page), [chapter.data?.pages]);
  const id = libraryId(book);
  const source = isFmp(book) ? 'fapmanga' : 'damconuong';
  const detailPath = libraryPath(id);
  const prefs = useLibraryPreferences(!token, isFmp(book));
  const history = useLibraryHistory(owner, book);
  const saved = history.data?.[0];
  const migratedId = saved?.chapter_id.startsWith('dcn-ch-')
    ? data?.chapters.find(ch => ch.legacyToken === saved.chapter_id)?.token : undefined;
  const latest = saved && migratedId ? { ...saved, chapter_id: migratedId } : saved;
  // Keep the newest-first source list intact for follow notifications.
  const chapters = useMemo<Chapter[]>(() => (data?.chapters || []).map(ch => {
    const number = isFmp(book) ? fmpChapterNumber(ch.name) : parseChapterNumber(ch.name) ?? ch.order ?? -1;
    const simple = /^(?:chap(?:ter)?|chương)?\s*\d+(?:[.,]\d+)?$/i.test(ch.name.trim());
    return {
      id: ch.token, mangaId: id, number, readOrder: isFmp(book) ? ch.order : undefined, title: ch.title || (simple ? 'Chương ' + number :
        (number >= 0 ? ch.name.replace(/^\s*\[(?:chap(?:ter)?|chương)\s*\d+(?:[.,]\d+)?\]\s*[-:]?\s*/i, '') || 'Chương ' + number : ch.name)),
      pages: [], uploadDate: ch.uploadDate || '', scanlationGroup: ch.group || data?.uploader || '',
      translationSourceLabel: isFmp(book) ? 'FapManga' : 'DCN',
    };
  }).sort((a, b) => (a.readOrder ?? a.number) - (b.readOrder ?? b.number)), [id, book, data?.chapters, data?.uploader]);
  const readerChapters = useMemo(() => token ? chapters.map(ch => ({ ...ch, translationSource: source, translationSourceLabel: isFmp(book) ? 'FapManga' : 'Dâm Cô Nương' })) : [], [chapters, token, book, source]);
  const migrated = token && data?.chapters.find(ch => ch.legacyToken === token);
  if (migrated) return <Navigate replace to={libraryChapterPath(book, migrated.token)} />;
  if (detail.isError && !data) {
    const missing = (detail.error as Error & { status?: number }).status === 404;
    if (token) return <ChapterLoadState missing={missing} retry={() => void detail.refetch()} />;
    return <div className="container mx-auto px-4 py-20 text-center">
      <BookOpen className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
      <p role="alert" className="text-muted-foreground font-medium">{missing ? 'Không tìm thấy truyện này.' : 'Chưa tải được chi tiết truyện.'}</p>
      {!missing && <button className="mt-3 text-primary font-bold" onClick={() => void detail.refetch()}>Thử lại</button>}
    </div>;
  }
  if (!data) return token ? <ChapterLoadState loading /> : <MangaDetailLoader />;

  const prepareChapter = (chapterId: string) => {
    void loadReader().catch(() => {});
    void client.prefetchQuery(libraryChapterOptions(owner, chapterId));
  };
  const openChapter = (chapterId: string) => {
    prepareChapter(chapterId);
    navigate(libraryChapterPath(book, chapterId));
  };
  if (token) {
    const listed = chapters.some(c => c.id === token);
    if (!listed && detail.isFetching) return <ChapterLoadState loading />;
    if (!listed && detail.isError) return <ChapterLoadState retry={() => void detail.refetch()} />;
    const missing = !listed || (chapter.error as { status?: number } | null)?.status === 404;
    if (!missing && !chapter.data?.pages.length && chapter.isFetching) return <ChapterLoadState loading />;
    if (missing || !pages?.length) {
      return <ChapterLoadState missing={missing} retry={() => void chapter.refetch()} />;
    }
    return <ChapterReader library={{ token, book, cover: data.cover_url, title: data.name, pages,
      history: { owner, data: history.isPlaceholderData ? undefined : latest,
        isPending: history.isPending || history.isPlaceholderData, isError: history.isError },
      chapters: readerChapters,
      detailPath, navigate: openChapter }} />;
  }

  const manga = adaptMangaItem({ ...data, source, id, slug: id });
  const resume = data.chapters.find(ch => ch.token === latest?.chapter_id);
  const start = chapters.find(ch => ch.id === resume?.token) || chapters[0];
  const followed = !!prefs.data?.follow.some(item => item.book === book);
  const bookmarked = !!prefs.data?.bookmark.some(item => item.book === book);
  const toggle = (kind: 'follow' | 'bookmark', active: boolean) =>
    prefs.mutation.mutate({ book, title: manga.title, cover: manga.cover, kind, active, head: kind === 'follow' ? data?.chapters[0]?.token : undefined });
  const primary = 'px-5 py-2.5 rounded-xl bg-manga-red text-white font-bold text-sm hover:bg-manga-red/90 transition-colors shadow-lg flex items-center gap-2';
  return (
    <MangaDetailLayout manga={manga} detailCover={manga.cover} description={manga.description}
      rating={<RatingStars rating={manga.rating} count={manga.ratingCount} size="md"
        interactive mangaSlug={id} userScore={data.my_score}
        submitRating={async score => applyLibraryStats(client, owner, book, await mangaApi.rateLibraryBook(book, score))} />}
      actions={<>
        {start && <Link className={primary} to={libraryChapterPath(book, start.id)}
          onPointerEnter={() => void loadReader().catch(() => {})}
          onPointerDown={event => { if (event.button === 0) prepareChapter(start.id); }}>
          <BookOpen className="w-4 h-4" /> {resume ? 'Đọc tiếp' : 'Đọc ngay'}</Link>}
        <LibraryActions isFollowed={followed} isBookmarked={bookmarked} disabled={!prefs.data}
          handleToggleFollow={() => toggle('follow', !followed)} handleToggleBookmark={() => toggle('bookmark', !bookmarked)} />
        {prefs.query.isError && <button onClick={() => prefs.query.refetch()}>Tải lại trạng thái lưu</button>}
      </>}
    >
      <div className="mt-12 bg-card rounded-xl comic-border p-6">
        <ChapterList chapters={chapters} mangaId={id} mangaTitle={manga.title}
          defaultSortAsc onPrepareChapter={isFmp(book) ? undefined : prepareChapter}
          onNavigateChapter={ch => openChapter(ch.id)} />
      </div>
      <div className="mt-12">
        <CommentSection privateBook={book} mangaSlug={id} chapterMap={Object.fromEntries(chapters.map(ch =>
          [ch.id, ch.number >= 0 ? 'Chương ' + ch.number : ch.title]))} />
      </div>
    </MangaDetailLayout>
  );
}
