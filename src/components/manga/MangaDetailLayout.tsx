import { privateSource } from '@/lib/fmp';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Eye, Users, Calendar, StickyNote, Loader2 } from 'lucide-react';
import OptimizedImage from '@/components/ui/OptimizedImage';
import TagBadge from '@/components/manga/TagBadge';
import type { Manga } from '@/types/manga';

const statusVi: Record<string, string> = {
  ongoing: 'Đang ra',
  completed: 'Hoàn thành',
  hiatus: 'Sắp ra mắt',
  cancelled: 'Đã huỷ',
};

interface DetailProps {
  manga: Manga;
  detailCover: string;
  detailCoverFallback?: string;
  description: string;
  adminNote?: string;
  rating: ReactNode;
  actions: ReactNode;
  children: ReactNode;
  genrePath?: (name: string, index: number) => string;
  statusLabel?: string;
  authorLabel?: string;
  yearLabel?: string;
  viewsLabel?: string;
  coverView?: (className: string, alt: string) => ReactNode;
}

export function MangaDetailLoader() {
  return (
    <div className="container mx-auto px-4 py-20 text-center" role="status" aria-label="Đang tải chi tiết truyện">
      <Loader2 className="w-8 h-8 animate-spin text-primary mx-auto" />
    </div>
  );
}

export default function MangaDetailLayout({
  manga, detailCover, detailCoverFallback, description, adminNote, rating, actions, children,
  genrePath, statusLabel, authorLabel, yearLabel, viewsLabel, coverView,
}: DetailProps) {
  const navigate = useNavigate();
  const [isDescExpanded, setIsDescExpanded] = useState(false);
  const [canToggleDescription, setCanToggleDescription] = useState(false);
  const descriptionRef = useRef<HTMLParagraphElement | null>(null);

  useLayoutEffect(() => {
    setIsDescExpanded(false);
  }, [manga.id, description]);

  useLayoutEffect(() => {
    const measure = () => {
      const el = descriptionRef.current;
      if (!el) {
        setCanToggleDescription(false);
        return;
      }
      const width = el.clientWidth;
      if (!width) {
        setCanToggleDescription(false);
        return;
      }
      const clone = el.cloneNode(true) as HTMLParagraphElement;
      clone.className = 'text-sm text-muted-foreground leading-relaxed line-clamp-4 md:line-clamp-5';
      clone.style.position = 'absolute';
      clone.style.visibility = 'hidden';
      clone.style.pointerEvents = 'none';
      clone.style.width = `${width}px`;
      clone.style.left = '-99999px';
      clone.style.top = '0';
      clone.style.height = 'auto';
      window.document.body.appendChild(clone);
      const needsToggle = clone.scrollHeight - clone.clientHeight > 1;
      window.document.body.removeChild(clone);
      setCanToggleDescription(needsToggle);
    };

    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [description]);

  return (
    <div className="min-h-screen -mt-16 pt-0">
      {/* Banner */}
      <div className="relative h-64 md:h-80 overflow-hidden">
        {coverView ? coverView('w-full h-full object-cover blur-xl scale-110 opacity-30', '') : <OptimizedImage src={detailCover} fallbackSrc={detailCoverFallback} alt="" className="w-full h-full object-cover blur-xl scale-110 opacity-30" priority />}
        <div className="absolute inset-0 bg-gradient-to-b from-background/50 to-background" />
        <div className="absolute inset-0 comic-dots" />
      </div>

      <div className="container mx-auto px-4 -mt-48 md:-mt-56 relative z-10">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="flex flex-col md:flex-row gap-6"
        >
          {/* Cover */}
          <motion.div
            initial={{ rotate: -2 }}
            animate={{ rotate: 1 }}
            className="w-48 md:w-56 shrink-0 mx-auto md:mx-0"
          >
            {coverView ? coverView('w-full aspect-[3/4] object-cover rounded-xl comic-border-accent', manga.title) : <OptimizedImage src={detailCover} fallbackSrc={detailCoverFallback} alt={manga.title} className="w-full aspect-[3/4] object-cover rounded-xl comic-border-accent" priority />}
          </motion.div>

          {/* Info */}
          <div className="flex-1 min-w-0">
            <h1 className="text-2xl md:text-3xl font-comic tracking-wide mb-1">{manga.title}</h1>
            {manga.altTitle && <p className="text-sm text-muted-foreground mb-3 italic">{manga.altTitle}</p>}

            {rating}

            <div className="flex flex-wrap items-center gap-4 mt-3 text-sm text-muted-foreground">
              <span className="flex items-center gap-1 font-medium"><Users className="w-4 h-4 text-primary" /> {authorLabel || manga.author}</span>
              <span className="flex items-center gap-1"><Eye className="w-4 h-4" /> {viewsLabel || `${manga.views.toLocaleString()} lượt xem`}</span>
              <span className="flex items-center gap-1"><Calendar className="w-4 h-4" /> {yearLabel || manga.year || '—'}</span>
              <span className={`px-2.5 py-0.5 rounded-lg text-xs font-bold uppercase comic-shadow ${
                manga.status === 'ongoing' ? 'bg-manga-green/20 text-manga-green border border-manga-green/30' :
                manga.status === 'completed' ? 'bg-primary/20 text-primary border border-primary/30' :
                'bg-manga-orange/20 text-manga-orange border border-manga-orange/30'
              }`}>{statusLabel || statusVi[manga.status] || manga.status}</span>
            </div>

            <motion.div
              layout
              transition={{ layout: { duration: 0.28, ease: 'easeInOut' } }}
              className="mt-4 max-w-2xl overflow-hidden"
            >
              <motion.p
                ref={descriptionRef}
                layout
                transition={{ layout: { duration: 0.28, ease: 'easeInOut' } }}
                className={`text-sm text-muted-foreground leading-relaxed ${!isDescExpanded && canToggleDescription ? 'line-clamp-4 md:line-clamp-5' : ''}`}
              >
                {description || '—'}
              </motion.p>
              {canToggleDescription && (
                <button
                  type="button"
                  onClick={() => setIsDescExpanded((v) => !v)}
                  className="mt-1 text-xs font-bold text-primary hover:underline"
                >
                  {isDescExpanded ? 'Thu gọn' : 'Hiển thêm'}
                </button>
              )}
            </motion.div>

            {adminNote && (
              <div className="mt-4 max-w-2xl rounded-xl border border-primary/30 bg-primary/10 p-3">
                <div className="flex items-center gap-2 mb-1.5">
                  <StickyNote className="w-4 h-4 text-primary" />
                  <p className="text-xs font-bold uppercase tracking-wide text-primary">Ghi chú từ Admin</p>
                </div>
                <p className="text-sm text-foreground/90 whitespace-pre-line leading-relaxed">{adminNote}</p>
              </div>
            )}

            <div className="flex flex-wrap gap-1.5 mt-4">
              {manga.genres.map((g, i) => <TagBadge key={g} tag={g} onClick={() => navigate(genrePath ? genrePath(g, i) : `/manga?${privateSource(manga.source) ? 'source=' + manga.source + '&' : ''}genre=${encodeURIComponent(manga.tags[i] || g)}`)} />)}
            </div>

            <div className="flex flex-wrap gap-3 mt-6">
              {actions}
            </div>
          </div>
        </motion.div>

        {children}
      </div>
    </div>
  );
}
