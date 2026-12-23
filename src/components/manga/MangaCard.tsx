import { useFmpOwner } from '@/hooks/useFmpOwner';
import { privateSource, libraryBook } from '@/lib/fmp';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { Star, Eye, Clock, ArrowRight } from 'lucide-react';
import { Manga } from '@/types/manga';
import { mangaApi } from '@/lib/api';
import { mangaDetailOptions } from '@/hooks/useApi';
import { resolveCardCover } from '@/lib/savedManga';
import { MANGADEX_FAST_CHAPTER_LIMIT } from '@/lib/mangaDetailQuery';
import { getMangaDetailPath, getMangaSource, normalizeMangaDexId } from '@/lib/mangaLinks';
import OptimizedImage from '@/components/ui/OptimizedImage';
import { useCallback, useEffect, useRef, type TouchEvent } from 'react';
import { useCardMetadata } from '@/hooks/useCardMetadata';
import { useLibraryCard } from '@/hooks/useLibraryCard';
import { libraryDetailOptions, libraryPath, libraryPreferenceOptions, useLibraryOwner } from '@/hooks/usePrivateLibrary';
import { useCardChapter } from '@/hooks/useCardChapter';

interface MangaCardProps {
  manga: Manga;
  index?: number;
  variant?: 'default' | 'horizontal' | 'compact';
  animateEntrance?: boolean;
  paginated?: boolean;
  deferCover?: boolean;
}

const statusVi: Record<string, string> = { ongoing: 'Đang ra', completed: 'Hoàn thành', hiatus: 'Sắp ra mắt', cancelled: 'Đã huỷ' };
const statusClass: Record<string, string> = {
  ongoing: 'tag-ongoing',
  completed: 'tag-completed',
  hiatus: 'tag-hiatus',
  cancelled: 'tag-cancelled',
};
const DEFAULT_CARD_COVER_FALLBACK = '/no-cover.svg';

const formatCompactViews = (value: number): string => {
  const views = Math.max(0, Math.floor(Number(value) || 0));
  if (views < 1_000) return views.toLocaleString('vi-VN');
  if (views < 1_000_000) {
    const compact = views / 1_000;
    return `${compact >= 10 ? compact.toFixed(0) : compact.toFixed(1).replace(/\.0$/, '')}K`;
  }
  const compact = views / 1_000_000;
  return `${compact >= 10 ? compact.toFixed(0) : compact.toFixed(1).replace(/\.0$/, '')}M`;
};

const normalizeLooseText = (value: string): string =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const looksLikeRelativeTimeText = (value: string): boolean =>
  /\b(ago|truoc|trc|gio|phut|ngay|tuan|thang|nam|h)\b/.test(normalizeLooseText(value));

const isValidChapterNumber = (value: number): boolean =>
  Number.isFinite(value) && value >= 0;

const parseChapterNumberFromText = (value: string): number => {
  const raw = String(value ?? '').trim();
  if (!raw) return Number.NaN;

  const direct = Number(raw.replace(',', '.'));
  if (isValidChapterNumber(direct)) return direct;

  const normalized = normalizeLooseText(raw);
  if (!normalized) return Number.NaN;

  const keywordMatch = normalized.match(/\b(?:chapter|chuong|ch)\.?\s*(\d+(?:[.,]\d+)?)/i);
  if (keywordMatch) {
    const parsed = Number(keywordMatch[1].replace(',', '.'));
    if (isValidChapterNumber(parsed)) return parsed;
  }

  if (looksLikeRelativeTimeText(normalized)) return Number.NaN;

  const leadingMatch = normalized.match(/^(\d+(?:[.,]\d+)?)(?=$|[\s)\]-])/);
  if (!leadingMatch) return Number.NaN;

  const parsed = Number(leadingMatch[1].replace(',', '.'));
  return isValidChapterNumber(parsed) ? parsed : Number.NaN;
};

const formatChapterNumber = (value: number): string => {
  if (!isValidChapterNumber(value)) return '';
  if (Number.isInteger(value)) return String(value);
  return String(value)
    .replace(/(\.\d*?[1-9])0+$/, '$1')
    .replace(/\.0+$/, '');
};

const resolveReadableChapterNumber = (chapter: Manga['chapters'][number] | undefined): number => {
  if (!chapter) return Number.NaN;
  if (
    chapter.number !== null &&
    chapter.number !== undefined &&
    isValidChapterNumber(Number(chapter.number))
  ) {
    return Number(chapter.number);
  }
  return parseChapterNumberFromText(String(chapter.title || ''));
};

function chapterDisplay(
  lastChapter: Manga['chapters'][number] | undefined,
  status?: Manga['status'],
  isMangaDexItem = false,
): string {
  const fallbackLabel = isMangaDexItem
    ? 'Chưa có dữ liệu chương'
    : (status === 'hiatus' ? 'Sắp ra mắt' : 'Đang cập nhật');

  if (!lastChapter) return fallbackLabel;

  if (lastChapter.translationSource === 'fapmanga' && lastChapter.number < 0) {
    return lastChapter.title || fallbackLabel;
  }
  const chapterNumber = resolveReadableChapterNumber(lastChapter);
  if (isValidChapterNumber(chapterNumber)) {
    const formatted = formatChapterNumber(chapterNumber);
    return formatted ? `Chương ${formatted}` : fallbackLabel;
  }

  const title = String(lastChapter.title || '').trim();
  if (!title) return fallbackLabel;

  const normalizedTitle = normalizeLooseText(title);
  const isKnownPlaceholder =
    normalizedTitle === 'mangadex' ||
    normalizedTitle === 'sap ra mat' ||
    normalizedTitle === 'dang cap nhat' ||
    normalizedTitle === 'chua co du lieu chuong';
  const isNoisyPlaceholder = looksLikeRelativeTimeText(title);

  if (isKnownPlaceholder) return fallbackLabel;
  if (isNoisyPlaceholder && !isKnownPlaceholder) return fallbackLabel;

  return title;
}

function isPlaceholderChapter(ch: Manga['chapters'][number] | undefined): boolean {
  return !!ch && ch.number === -1;
}

function chapterTimeLabel(
  ch: Manga['chapters'][number] | undefined,
): string {
  if (!ch || (isPlaceholderChapter(ch) && !ch.translationSource)) return '';
  // Catalog crawl time is not chapter publication time.
  return timeAgoVi(ch.uploadDate);
}

function chapterSortTimestamp(ch?: Manga['chapters'][number]): number {
  if (!ch) return 0;
  const ts = Date.parse(String(ch.uploadDate || ''));
  return Number.isFinite(ts) ? ts : 0;
}

function pickLatestChapter(chapters: Manga['chapters']): Manga['chapters'][number] | undefined {
  if (!Array.isArray(chapters) || chapters.length === 0) return undefined;

  return [...chapters].sort((a, b) => {
    const numberDiff = Number(b?.number || 0) - Number(a?.number || 0);
    if (numberDiff !== 0) return numberDiff;

    const timeDiff = chapterSortTimestamp(b) - chapterSortTimestamp(a);
    if (timeDiff !== 0) return timeDiff;

    return String(b?.id || '').localeCompare(String(a?.id || ''));
  })[0];
}

function PublicCard(props: MangaCardProps) {
  const manga = useCardChapter(useCardMetadata(props.manga));
  return <CardView {...props} manga={manga} />;
}

function PrivateCard(props: MangaCardProps) {
  const dcn = useLibraryOwner();
  const fmp = useFmpOwner();
  const owner = props.manga.source === 'fapmanga' ? fmp : dcn;
  const { ref, card } = useLibraryCard(owner, props.manga);
  return owner ? <div className="h-full" ref={ref}><CardView {...props} manga={card} owner={owner} /></div> : null;
}

function MangaCard(props: MangaCardProps) {
  return privateSource(props.manga.source) ? <PrivateCard {...props} /> : <PublicCard {...props} />;
}

const CardView = ({ manga, owner, index = 0, variant = 'default', animateEntrance = true, paginated, deferCover }: MangaCardProps & { owner?: string }) => {
  const displayTags = owner && manga.libraryCardTags?.length
    ? [...new Set([...manga.genres, ...manga.libraryCardTags])] : manga.genres;
  const lastChapter = manga.releaseChapter || pickLatestChapter(manga.chapters);
  const chapterTime = manga.chapterAvailability ? '' : chapterTimeLabel(lastChapter);
  const queryClient = useQueryClient();
  const isMangaDexItem = getMangaSource(manga.id, manga.source) === 'mangadex';
  const isOTruyenItem = !owner && !isMangaDexItem && manga.source !== 'uploaded';
  const chapterLabel = manga.chapterAvailability === 'unavailable' ? 'Chưa tìm thấy trên QQ'
    : manga.chapterAvailability === 'empty' ? (isMangaDexItem ? 'Chưa có chương tiếng Việt' : 'Chưa có chương')
    : chapterDisplay(lastChapter, manga.status, isMangaDexItem);
  const chapterMetaLabel = chapterTime ? `${chapterLabel} - ${chapterTime}` : chapterLabel;
  const safeCoverFallback = String(manga.coverProxy || '').trim() || DEFAULT_CARD_COVER_FALLBACK;
  const mangaDexCover = owner ? { primary: manga.cover, fallback: safeCoverFallback } : resolveCardCover(manga);
  const coverSrc = isMangaDexItem || isOTruyenItem ? mangaDexCover.primary : manga.cover;
  const coverFallbackSrc = isMangaDexItem || isOTruyenItem ? mangaDexCover.fallback : safeCoverFallback;
  const coverFallbackDelayMs = isMangaDexItem ? 8000 : isOTruyenItem ? 10_000 : undefined;
  const coverPriority = !deferCover && (variant === 'horizontal' ? index < 3 : index < 4);
  const coverMaxRetries = isMangaDexItem || isOTruyenItem ? 2 : 1;
  const detailLinkState = owner ? undefined : { previewManga: manga };
  const detailPath = owner ? libraryPath(manga.id) : getMangaDetailPath(manga.id);
  const ratingLabel = manga.ratingPending ? '…' : Number(manga.rating).toFixed(1);
  const rawViewCount = Math.max(0, Math.floor(Number(manga.views) || 0));
  const localMangaDexViewCount = Math.max(
    0,
    Math.floor(Number((manga as any).localViewCount ?? (manga as any).local_view_count ?? 0) || 0),
  );
  const mangaDexPopularityScore = Math.max(
    0,
    Number(
      (manga as any).mangadexPopularityScore ??
      (manga as any).mangadex_popularity_score ??
      (manga as any).popularityScore ??
      (manga as any).popularity_score ??
      0,
    ) || 0,
  );
  const viewCount =
    isMangaDexItem && localMangaDexViewCount <= 0 && mangaDexPopularityScore > 0 && rawViewCount > 0
      ? 0
      : isMangaDexItem && rawViewCount >= 900_000
      ? localMangaDexViewCount
      : rawViewCount;
  const viewCountLabel = manga.viewsPending ? '…' : formatCompactViews(viewCount);
  const fullViewCountLabel = manga.viewsPending ? 'Đang tải lượt xem' : `${viewCount.toLocaleString('vi-VN')} lượt xem`;
  const coverMetrics = (
    <div className="absolute top-2 right-2 flex flex-col items-end gap-1">
      <div className="flex items-center gap-0.5 bg-card/90 backdrop-blur-sm rounded px-1.5 py-0.5 border border-border">
        <Star className="w-3 h-3 text-manga-yellow fill-manga-yellow" />
        <span className="text-[10px] font-bold">{ratingLabel}</span>
      </div>
      <div
        className="flex items-center gap-0.5 bg-card/90 backdrop-blur-sm rounded px-1.5 py-0.5 border border-border"
        title={fullViewCountLabel}
      >
        <Eye className="w-3 h-3 text-primary" />
        <span className="text-[10px] font-bold">{viewCountLabel}</span>
      </div>
    </div>
  );

  const prefetchDetail = useCallback((opening = false) => {
    const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (!opening && (document.hidden || navigator.onLine === false || network?.saveData || network?.effectiveType?.includes('2g'))) return;
    if (owner) {
      void import('@/pages/LibraryPage').catch(() => {});
      if (opening) void queryClient.prefetchQuery({ ...libraryPreferenceOptions(owner), retry: false });
      const options = libraryDetailOptions(owner, libraryBook(manga.id));
      const cached = queryClient.getQueryData<Awaited<ReturnType<typeof mangaApi.libraryDetail>>>(options.queryKey);
      const latest = manga.chapters[0]?.id;
      if (cached && latest && /^(dcn-p|fmp-ch)-/.test(latest) && !cached.chapters.some(ch => ch.token === latest)) {
        void queryClient.invalidateQueries({ queryKey: options.queryKey, refetchType: 'none' });
      }
      void queryClient.prefetchQuery(options);
      return;
    }
    if (manga.externalUrl || manga.source === 'uploaded') return;
    // Hovering a row of cards can start several full chapter lists while
    // the grid is still loading. A deliberate click/tap always goes through.
    if (!opening && queryClient.isFetching({ queryKey: ['manga', 'detail'] }) >= 2) return;
    const id = isMangaDexItem ? normalizeMangaDexId(manga.id) : manga.slug || manga.id;
    if (!id) return;
    void import('@/pages/MangaDetail').catch(() => {});
    // Warm the same first page as the route, leaving large chapter lists
    // and user-specific sidebar requests to the actual detail screen.
    const options = mangaDetailOptions(id, { maxMangaDexChapters: isMangaDexItem ? MANGADEX_FAST_CHAPTER_LIMIT : 'all' });
    void queryClient.prefetchQuery({ ...options, retry: false });
  }, [owner, isMangaDexItem, manga.externalUrl, manga.id, manga.slug, queryClient, manga]);

  const prefetchTimer = useRef<ReturnType<typeof setTimeout>>();
  const touchIntent = useRef<{ x: number; y: number; moved: boolean }>();
  const cancelScheduledPrefetch = useCallback(() => {
    clearTimeout(prefetchTimer.current);
    prefetchTimer.current = undefined;
  }, []);
  const schedulePrefetch = () => {
    cancelScheduledPrefetch();
    prefetchTimer.current = setTimeout(prefetchDetail, isMangaDexItem ? 240 : 120);
  };
  useEffect(() => cancelScheduledPrefetch, [prefetchDetail, cancelScheduledPrefetch]);
  const detailIntent = {
    onMouseEnter: schedulePrefetch,
    onMouseLeave: cancelScheduledPrefetch,
    onFocus: () => prefetchDetail(),
    onMouseDown: (event: { button: number }) => { if (event.button === 0) prefetchDetail(true); },
    onTouchStart: (event: TouchEvent<HTMLAnchorElement>) => {
      const point = event.touches[0];
      touchIntent.current = { x: point?.clientX || 0, y: point?.clientY || 0, moved: false };
      schedulePrefetch();
    },
    onTouchMove: (event: TouchEvent<HTMLAnchorElement>) => {
      const point = event.touches[0], start = touchIntent.current;
      if (start && point && Math.hypot(point.clientX - start.x, point.clientY - start.y) > 8) {
        start.moved = true;
        cancelScheduledPrefetch();
      }
    },
    onTouchEnd: () => {
      cancelScheduledPrefetch();
      if (touchIntent.current && !touchIntent.current.moved) prefetchDetail(true);
      touchIntent.current = undefined;
    },
    onTouchCancel: () => { cancelScheduledPrefetch(); touchIntent.current = undefined; },
  };

  if (isOTruyenItem && manga.chapterAvailability === 'unavailable') return null;

  if (variant === 'horizontal') {
    if (manga.externalUrl) {
      return (
        <motion.div initial={animateEntrance ? { opacity: 0, x: -8 } : false} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.3, delay: animateEntrance ? index * 0.04 : 0 }}>
          <a href={manga.externalUrl} target="_blank" rel="noreferrer" className="group flex gap-3.5 p-3 rounded-lg hover:bg-muted/60 transition-all border border-transparent hover:border-border">
            <OptimizedImage src={coverSrc} fallbackSrc={coverFallbackSrc} fallbackDelayMs={coverFallbackDelayMs} maxRetries={coverMaxRetries} alt={manga.title} className="w-14 h-[78px] object-cover rounded shrink-0 border border-border" priority={coverPriority} rootMargin="320px" />
            <div className="flex-1 min-w-0 py-0.5">
              <h3 className="text-sm font-semibold line-clamp-2 group-hover:text-primary transition-colors">{manga.title}</h3>
              <div className="flex items-center gap-2.5 mt-1.5 text-[11px] text-muted-foreground">
                <span className="flex items-center gap-1"><Star className="w-3 h-3 text-manga-yellow fill-manga-yellow" /> {ratingLabel}</span>
                <span className="flex items-center gap-1" title={fullViewCountLabel}><Eye className="w-3 h-3" /> {viewCountLabel}</span>
              </div>
              {manga.myRating != null && (
                <p className="text-[11px] font-semibold text-primary mt-1">Bạn: {manga.myRating}★</p>
              )}
              {lastChapter && (
                <p className="text-[11px] text-primary font-medium mt-1.5 flex items-center gap-1">
                    <Clock className="w-3 h-3" /> {chapterMetaLabel}
                </p>
              )}
            </div>
          </a>
        </motion.div>
      );
    }
    return (
      <motion.div initial={animateEntrance ? { opacity: 0, x: -8 } : false} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.3, delay: animateEntrance ? index * 0.04 : 0 }}>
        <Link to={detailPath} state={detailLinkState} className="group flex gap-3.5 p-3 rounded-lg hover:bg-muted/60 transition-all border border-transparent hover:border-border" {...detailIntent}>
          <OptimizedImage src={coverSrc} fallbackSrc={coverFallbackSrc} fallbackDelayMs={coverFallbackDelayMs} maxRetries={coverMaxRetries} alt={manga.title} className="w-14 h-[78px] object-cover rounded shrink-0 border border-border" priority={coverPriority} rootMargin="320px" />
          <div className="flex-1 min-w-0 py-0.5">
            <h3 className="text-sm font-semibold line-clamp-2 group-hover:text-primary transition-colors">{manga.title}</h3>
            <div className="flex items-center gap-2.5 mt-1.5 text-[11px] text-muted-foreground">
              <span className="flex items-center gap-1"><Star className="w-3 h-3 text-manga-yellow fill-manga-yellow" /> {ratingLabel}</span>
              <span className="flex items-center gap-1" title={fullViewCountLabel}><Eye className="w-3 h-3" /> {viewCountLabel}</span>
            </div>
            {manga.myRating != null && (
              <p className="text-[11px] font-semibold text-primary mt-1">Bạn: {manga.myRating}★</p>
            )}
            {lastChapter && (
              <p className="text-[11px] text-primary font-medium mt-1.5 flex items-center gap-1">
                <Clock className="w-3 h-3" /> {chapterMetaLabel}
              </p>
            )}
          </div>
        </Link>
      </motion.div>
    );
  }

  if (variant === 'compact') {
    if (manga.externalUrl) {
      return (
        <motion.div initial={animateEntrance ? { opacity: 0, y: 8 } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2, delay: animateEntrance ? index * 0.03 : 0 }}>
          <a href={manga.externalUrl} target="_blank" rel="noreferrer" className="group flex items-center gap-3 py-2 px-2 rounded-lg hover:bg-muted/60 transition-all">
            <OptimizedImage src={coverSrc} fallbackSrc={coverFallbackSrc} fallbackDelayMs={coverFallbackDelayMs} maxRetries={coverMaxRetries} alt={manga.title} className="w-10 h-14 object-cover rounded shrink-0 border border-border" priority={coverPriority} rootMargin="320px" />
            <div className="flex-1 min-w-0">
              <h3 className="text-xs font-semibold line-clamp-1 group-hover:text-primary transition-colors">{manga.title}</h3>
              {lastChapter && isValidChapterNumber(Number(lastChapter.number)) ? (
                <p className="text-[10px] text-muted-foreground mt-0.5">Chương {lastChapter.number}</p>
              ) : (
                <p className="text-[10px] text-muted-foreground mt-0.5">{manga.author}</p>
              )}
            </div>
            <div className="shrink-0 flex flex-col items-end gap-0.5 text-[10px]">
              <span className="text-manga-yellow font-bold flex items-center gap-0.5">
                <Star className="w-2.5 h-2.5 fill-manga-yellow" /> {ratingLabel}
              </span>
              <span className="text-muted-foreground font-semibold flex items-center gap-0.5" title={fullViewCountLabel}>
                <Eye className="w-2.5 h-2.5" /> {viewCountLabel}
              </span>
            </div>
          </a>
        </motion.div>
      );
    }
    return (
      <motion.div initial={animateEntrance ? { opacity: 0, y: 8 } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2, delay: animateEntrance ? index * 0.03 : 0 }}>
        <Link to={detailPath} state={detailLinkState} className="group flex items-center gap-3 py-2 px-2 rounded-lg hover:bg-muted/60 transition-all" {...detailIntent}>
          <OptimizedImage src={coverSrc} fallbackSrc={coverFallbackSrc} fallbackDelayMs={coverFallbackDelayMs} maxRetries={coverMaxRetries} alt={manga.title} className="w-10 h-14 object-cover rounded shrink-0 border border-border" priority={coverPriority} rootMargin="320px" />
          <div className="flex-1 min-w-0">
            <h3 className="text-xs font-semibold line-clamp-1 group-hover:text-primary transition-colors">{manga.title}</h3>
            {lastChapter && isValidChapterNumber(Number(lastChapter.number)) ? (
              <p className="text-[10px] text-muted-foreground mt-0.5">Chương {lastChapter.number}</p>
            ) : (
              <p className="text-[10px] text-muted-foreground mt-0.5">{manga.author}</p>
            )}
          </div>
          <div className="shrink-0 flex flex-col items-end gap-0.5 text-[10px]">
            <span className="text-manga-yellow font-bold flex items-center gap-0.5">
              <Star className="w-2.5 h-2.5 fill-manga-yellow" /> {ratingLabel}
            </span>
            <span className="text-muted-foreground font-semibold flex items-center gap-0.5" title={fullViewCountLabel}>
              <Eye className="w-2.5 h-2.5" /> {viewCountLabel}
            </span>
          </div>
        </Link>
      </motion.div>
    );
  }

  // Keep the entrance motion, without making the 24th card wait 920 ms.
  const delay = paginated ? Math.min(index, 5) * 0.012 : index * 0.04;
  return (
    <motion.div className="h-full" initial={animateEntrance ? { opacity: 0, y: 14 } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: paginated ? 0.16 : 0.3, delay: animateEntrance ? delay : 0 }}>
      {manga.externalUrl ? (
        <a href={manga.externalUrl} target="_blank" rel="noreferrer" className="group block h-full">
          <div className="ed-card h-full flex flex-col">
            <div className="relative aspect-[2/3] overflow-hidden">
              <OptimizedImage src={coverSrc} fallbackSrc={coverFallbackSrc} fallbackDelayMs={coverFallbackDelayMs} maxRetries={coverMaxRetries} alt={manga.title} className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105" priority={coverPriority} rootMargin="320px" />
              <div className="absolute inset-0 bg-gradient-to-t from-foreground/90 via-foreground/40 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex flex-col justify-end p-3">
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-primary-foreground bg-primary px-3 py-1 rounded w-fit">
                  Đọc ngay <ArrowRight className="w-3 h-3" />
                </span>
              </div>
              <div className="absolute top-2 left-2">
                <span className={`tag-pill ${statusClass[manga.status] || 'tag-pill'}`}>
                  {statusVi[manga.status]}
                </span>
              </div>
              {coverMetrics}
            </div>
            <div className="p-2.5 flex flex-col flex-1">
              <h3 className="text-[13px] font-semibold line-clamp-2 leading-snug min-h-[36px] group-hover:text-primary transition-colors">
                {manga.title}
              </h3>
              <p className="text-[10px] text-muted-foreground font-medium mt-1 truncate min-h-[16px]">
                {chapterMetaLabel}
              </p>
              {manga.myRating != null && (
                <p className="text-[10px] font-semibold text-primary mt-1">Bạn: {manga.myRating}★</p>
              )}
              <div className="flex flex-wrap gap-1 mt-auto pt-1.5 min-h-[24px]">
                {displayTags.slice(0, 2).map(g => (
                  <span key={g} className="px-1.5 py-0.5 rounded text-[8px] bg-muted text-muted-foreground font-medium uppercase tracking-wide">
                    {g}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </a>
      ) : (
      <Link to={detailPath} state={detailLinkState} className="group block h-full" {...detailIntent}>
        <div className="ed-card h-full flex flex-col">
          <div className="relative aspect-[2/3] overflow-hidden">
            <OptimizedImage src={coverSrc} fallbackSrc={coverFallbackSrc} fallbackDelayMs={coverFallbackDelayMs} maxRetries={coverMaxRetries} alt={manga.title} className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105" priority={coverPriority} rootMargin="320px" />
            
            {/* Hover overlay */}
            <div className="absolute inset-0 bg-gradient-to-t from-foreground/90 via-foreground/40 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex flex-col justify-end p-3">
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-primary-foreground bg-primary px-3 py-1 rounded w-fit">
                Đọc ngay <ArrowRight className="w-3 h-3" />
              </span>
            </div>

            {/* Status */}
            <div className="absolute top-2 left-2">
              <span className={`tag-pill ${statusClass[manga.status] || 'tag-pill'}`}>
                {statusVi[manga.status]}
              </span>
            </div>

            {/* Rating */}
            {coverMetrics}
          </div>

          <div className="p-2.5 flex flex-col flex-1">
            <h3 className="text-[13px] font-semibold line-clamp-2 leading-snug min-h-[36px] group-hover:text-primary transition-colors">
              {manga.title}
            </h3>
            <p className="text-[10px] text-muted-foreground font-medium mt-1 truncate min-h-[16px]">
              {chapterMetaLabel}
            </p>
            {manga.myRating != null && (
              <p className="text-[10px] font-semibold text-primary mt-1">Bạn: {manga.myRating}★</p>
            )}
            <div className="flex flex-wrap gap-1 mt-auto pt-1.5 min-h-[24px]">
              {displayTags.slice(0, 2).map(g => (
                <span key={g} className="px-1.5 py-0.5 rounded text-[8px] bg-muted text-muted-foreground font-medium uppercase tracking-wide">
                  {g}
                </span>
              ))}
            </div>
          </div>
        </div>
      </Link>
      )}
    </motion.div>
  );
};

function timeAgoVi(dateStr: string): string {
  const ts = Date.parse(String(dateStr || ''));
  if (!Number.isFinite(ts)) return '';
  const diff = Date.now() - ts;
  if (diff < 0) {
    if (Math.abs(diff) < 5 * 60 * 1000) return 'Vừa xong';
    return new Date(ts).toLocaleDateString('vi-VN');
  }
  const hours = Math.floor(diff / 3600000);
  if (hours < 1) return 'Vừa xong';
  if (hours < 24) return `${hours} giờ trước`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} ngày trước`;
  if (days < 30) return `${Math.floor(days / 7)} tuần trước`;
  return new Date(ts).toLocaleDateString('vi-VN');
}

export default MangaCard;
