import { useState, useRef, useEffect, useLayoutEffect, useCallback, useContext, memo } from 'react';
import { ImageFailureContext } from './ImageFailureContext';
import { acquireCover, cachedCover, canCacheCover, invalidateCover, pendingCover } from '@/lib/coverCache';
import { imageLookahead } from '@/lib/readerViewport';
import { nativeCoverState } from '@/lib/nativeCoverWarmup';
import { recordImageDemand, recordImagePaint } from '@/lib/imageTiming';
import { motion } from 'framer-motion';
import { ImageOff, RefreshCw } from 'lucide-react';
import { useThemeStore } from '@/store/themeStore';
import { cn } from '@/lib/utils';

// The lazy-load margin includes offscreen cards. Prioritize a queued cover
// as it actually enters the viewport, without releasing its shared request.
const queuedCovers = new Map<Element, () => void>();
let coverViewport: IntersectionObserver | undefined;
function watchQueuedCover(element: Element, promote: () => void) {
  if (!coverViewport) coverViewport = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) queuedCovers.get(entry.target)?.();
    }
  });
  const stop = () => {
    if (!queuedCovers.delete(element)) return;
    coverViewport?.unobserve(element);
    if (!queuedCovers.size) { coverViewport?.disconnect(); coverViewport = undefined; }
  };
  queuedCovers.set(element, () => { stop(); promote(); });
  coverViewport.observe(element);
  return stop;
}

interface OptimizedImageProps {
  src: string;
  /** Fallback URL used if the primary image fails or stays too slow */
  fallbackSrc?: string;
  fallbackDelayMs?: number;
  alt: string;
  className?: string;
  priority?: boolean;
  aspectRatio?: string;
  rootMargin?: string;
  maxRetries?: number;
  cacheCover?: boolean;
  onClick?: () => void;
  draggable?: boolean;
  style?: React.CSSProperties;
}

/** Browser-level memory cache — avoids re-fetching known-good URLs */
const loadedCache = new Set<string>();
const LIGHT_FALLBACK_SRC = '/no-cover.svg';
const DARK_FALLBACK_SRC = '/no-cover-dark.svg';

function isNoCoverSrc(value?: string): boolean {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return false;
  return raw.endsWith('/no-cover.svg') || raw.endsWith('/no-cover-dark.svg');
}

function isRemoteUrl(value?: string): boolean {
  const raw = String(value || '').trim();
  return /^https?:\/\//i.test(raw) || raw.startsWith('//');
}

const OptimizedImage = memo(({
  src,
  fallbackSrc,
  fallbackDelayMs,
  alt,
  className = '',
  priority = false,
  aspectRatio,
  rootMargin = '400px',
  maxRetries = 2,
  cacheCover = true,
  onClick,
  draggable,
  style,
}: OptimizedImageProps) => {
  const reportUnavailable = useContext(ImageFailureContext);
  const mode = useThemeStore((s) => s.mode);
  const themedFallbackSrc = mode === 'dark' ? DARK_FALLBACK_SRC : LIGHT_FALLBACK_SRC;

  const normalizedSrc = isNoCoverSrc(src) ? themedFallbackSrc : src;
  const normalizedFallbackSrc = (() => {
    const raw = String(fallbackSrc || '').trim();
    if (!raw) return themedFallbackSrc;
    return isNoCoverSrc(raw) ? themedFallbackSrc : raw;
  })();

  // Prefetch may have the bytes before any <img> has decoded them. Prefer
  // that primary over a previously loaded fallback, even before intersection.
  const warmPrimary = cacheCover && cachedCover(normalizedSrc);
  const native = nativeCoverState(normalizedSrc);
  const cachedInitialSrc = native || warmPrimary || loadedCache.has(normalizedSrc)
    ? normalizedSrc
    : (normalizedFallbackSrc && loadedCache.has(normalizedFallbackSrc) ? normalizedFallbackSrc : normalizedSrc);
  // A previously decoded private URL is not a browser cache hit once its
  // bounded blob cache expired (or was cleared on access loss).
  const alreadyCached = native === 'ready' || loadedCache.has(cachedInitialSrc) &&
    (!(cacheCover && canCacheCover(cachedInitialSrc)) || !!cachedCover(cachedInitialSrc));

  const [activeSrc, setActiveSrc]   = useState(cachedInitialSrc);
  const [loaded, setLoaded]         = useState(alreadyCached);
  const [error, setError]           = useState(false);
  const [inView, setInView]         = useState(() => priority || alreadyCached || !!warmPrimary || !!native ||
    (cacheCover && pendingCover(normalizedSrc)));
  const [retryCount, setRetryCount] = useState(0);
  const [needsRecover, setNeedsRecover] = useState(false);
  const [recoverAttempts, setRecoverAttempts] = useState(0);
  const [coverResource, setCoverResource] = useState<{ source: string; attempt: number; url: string }>();
  const [visible, setVisible] = useState(priority || alreadyCached);
  const [retryAfterAt, setRetryAfterAt] = useState(0);
  const [recoveryWake, setRecoveryWake] = useState(0);

  const hasRemoteCandidate =
    isRemoteUrl(normalizedSrc) || isRemoteUrl(normalizedFallbackSrc);
  const maxRecoverAttempts = Math.max(1, maxRetries + 1);
  const fallbackSwitchDelayMs =
    typeof fallbackDelayMs === 'number'
      ? Math.max(0, fallbackDelayMs)
      : (isRemoteUrl(normalizedSrc) ? 10_000 : 0);

  const containerRef = useRef<HTMLDivElement>(null);
  const onScreen = useRef(false);
  const distant = useRef(false);
  // Mobile cards with native CDN covers (including DCN) need the same head
  // start. Only mount the existing img earlier, never fetch a second copy.
  const mobileCard = rootMargin === '320px' && typeof window !== 'undefined' &&
    window.innerWidth <= 768 && isRemoteUrl(normalizedSrc);
  const extendMargin = cacheCover && (mobileCard ||
    ((rootMargin === '320px' || rootMargin === '400px') && canCacheCover(normalizedSrc)));
  const imageRef = useRef<HTMLImageElement>(null);
  const loadedRef = useRef(alreadyCached);
  const previousSrc = useRef<string>();

  useEffect(() => {
    loadedRef.current = loaded;
  }, [loaded]);

  // ── Intersection observer ──────────────────────────────────────────────────
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') { setInView(true); setVisible(true); return; }
    const base = parseInt(rootMargin, 10);
    const observer = new IntersectionObserver(
      ([entry]) => {
        // The observer includes a lookahead margin. Use the actual viewport
        // for the first fetch hint without forcing a synchronous layout.
        const rect = entry.boundingClientRect;
        onScreen.current = entry.isIntersecting && !!rect && rect.bottom > 0 && rect.top < window.innerHeight
          && rect.right > 0 && rect.left < window.innerWidth;
        distant.current = extendMargin && !!rect && rect.top > window.innerHeight + base;
        setVisible(entry.isIntersecting);
        if (entry.isIntersecting) setInView(true);
      },
      { rootMargin: extendMargin ? imageLookahead(base) : rootMargin, threshold: 0 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [rootMargin, extendMargin]);

  // ── Delayed fallback ───────────────────────────────────────────────────────
  // Give the primary CDN a fair chance before switching. If the remote
  // fallback also stalls, show a local cover instead of leaving a permanent
  // skeleton; recovery below keeps trying the remote sources in background.
  useEffect(() => {
    if (!inView || loaded || error || !isRemoteUrl(activeSrc)) return;
    // Managed downloads have a deadline that starts when a queue slot opens.
    // Do not abandon healthy covers just because visible images were ahead.
    if (cacheCover && canCacheCover(activeSrc)) return;

    const isPrimarySource = activeSrc === normalizedSrc;
    const timeoutMs = isPrimarySource ? fallbackSwitchDelayMs : 12_000;
    if (timeoutMs <= 0) return;

    const timer = window.setTimeout(() => {
      if (loadedRef.current) return;
      loadedRef.current = false;
      setLoaded(false);
      setError(false);

      if (isPrimarySource && normalizedFallbackSrc && activeSrc !== normalizedFallbackSrc) {
        if (isNoCoverSrc(normalizedFallbackSrc)) {
          reportUnavailable?.(normalizedSrc);
          if (hasRemoteCandidate) setNeedsRecover(true);
        }
        setActiveSrc(normalizedFallbackSrc);
        return;
      }

      if (activeSrc !== themedFallbackSrc) {
        reportUnavailable?.(normalizedSrc);
        if (hasRemoteCandidate) setNeedsRecover(true);
        setActiveSrc(themedFallbackSrc);
      }
    }, timeoutMs);

    return () => window.clearTimeout(timer);
  }, [
    inView,
    loaded,
    error,
    activeSrc,
    normalizedSrc,
    normalizedFallbackSrc,
    fallbackSwitchDelayMs,
    themedFallbackSrc,
    hasRemoteCandidate,
    reportUnavailable,
    cacheCover,
  ]);

  // ── Reset when src prop changes ────────────────────────────────────────────
  useEffect(() => {
    // Metadata often supplies a better fallback while a cover is loading (or
    // already recovering). Updating that URL must not restart the primary.
    if (previousSrc.current === normalizedSrc) return;
    previousSrc.current = normalizedSrc;
    const cachedSrc = cachedInitialSrc;
    setActiveSrc(cachedSrc);
    const cached = alreadyCached;
    loadedRef.current = cached;
    setLoaded(cached);
    setError(false);
    setRetryCount(0);
    setNeedsRecover(false);
    setRecoverAttempts(0);
    setRetryAfterAt(0);
    if (cached || warmPrimary || native) setInView(true);
  }, [normalizedSrc, cachedInitialSrc, alreadyCached, warmPrimary, native]);

  useEffect(() => {
    if (!isNoCoverSrc(activeSrc)) return;
    if (activeSrc === themedFallbackSrc) return;
    setActiveSrc(themedFallbackSrc);
  }, [activeSrc, themedFallbackSrc]);

  // ── Visible <img> handlers ─────────────────────────────────────────────────
  const handleLoad = useCallback(() => {
    recordImagePaint(activeSrc);
    if (!isNoCoverSrc(activeSrc)) {
      loadedCache.add(activeSrc);
      setRetryAfterAt(0);
    }
    loadedRef.current = true;
    setLoaded(true);
    const loadedPlaceholder = isNoCoverSrc(activeSrc);
    if (loadedPlaceholder && hasRemoteCandidate) {
      setNeedsRecover(recoverAttempts < maxRecoverAttempts);
      return;
    }
    setNeedsRecover(false);
    setRecoverAttempts(0);
  }, [activeSrc, hasRemoteCandidate, recoverAttempts, maxRecoverAttempts]);

  const handleError = useCallback((reason?: unknown) => {
    loadedCache.delete(activeSrc);
    if (cacheCover) invalidateCover(activeSrc);
    loadedRef.current = false;
    const retryAfter = Number((reason as { retryAfterMs?: number } | undefined)?.retryAfterMs);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      // The source is cooling down. A different alias/proxy is still the same
      // source, so show the local cover and wait instead of retrying immediately.
      setRetryAfterAt(Date.now() + Math.min(60_000, retryAfter));
      setLoaded(false);
      setError(false);
      setNeedsRecover(true);
      setActiveSrc(themedFallbackSrc);
      return;
    }
    // Primary failed; switch to the fallback source if available.
    if (activeSrc === normalizedSrc && normalizedFallbackSrc && activeSrc !== normalizedFallbackSrc) {
      if (isNoCoverSrc(normalizedFallbackSrc)) {
        reportUnavailable?.(normalizedSrc);
        if (hasRemoteCandidate) setNeedsRecover(true);
      }
      setLoaded(false);
      setActiveSrc(normalizedFallbackSrc);
      return;
    }
    // Final local fallback when upstream sources fail.
    if (activeSrc !== themedFallbackSrc) {
      reportUnavailable?.(normalizedSrc);
      setLoaded(false);
      if (hasRemoteCandidate) setNeedsRecover(true);
      setActiveSrc(themedFallbackSrc);
      return;
    }
    // Both sources failed
    if (hasRemoteCandidate) setNeedsRecover(true);
    setError(true);
  }, [normalizedSrc, normalizedFallbackSrc, activeSrc, themedFallbackSrc, hasRemoteCandidate, reportUnavailable, cacheCover]);

  const useCoverCache = cacheCover && canCacheCover(activeSrc);
  // Metadata can update recovery URLs while the primary is still loading.
  // Keep its shared download attached and use the newest recovery handler
  // only if it fails, rather than aborting and starting the same URL again.
  const coverErrorRef = useRef(handleError);
  coverErrorRef.current = handleError;
  useEffect(() => {
    if (!inView || error || !useCoverCache) return;
    let mounted = true;
    const urgent = priority || onScreen.current;
    const resource = acquireCover(activeSrc, urgent ? 'visible' : distant.current ? 'prefetch' : 'near');
    const stop = !urgent && containerRef.current && typeof IntersectionObserver !== 'undefined'
      ? watchQueuedCover(containerRef.current, () => resource.promote('visible')) : undefined;
    void resource.promise.then(url => {
      if (!mounted) return;
      stop?.();
      setCoverResource({ source: activeSrc, attempt: retryCount, url });
    }, reason => {
      if (!mounted) return;
      stop?.();
      coverErrorRef.current(reason);
    });
    return () => { mounted = false; stop?.(); resource.release(); };
  }, [activeSrc, retryCount, inView, error, useCoverCache, priority]);

  const handleManualRetry = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    loadedRef.current = false;
    setLoaded(false);
    setActiveSrc(normalizedSrc);
    setError(false);
    setNeedsRecover(false);
    setRecoverAttempts(0);
    setRetryCount(r => r + 1);
  }, [normalizedSrc]);

  // ── Auto-retry with back-off ───────────────────────────────────────────────
  useEffect(() => {
    if (!error || retryCount >= maxRetries) return;
    if (!visible || document.hidden || navigator.onLine === false) return;
    const delay = Math.max(retryCount === 0 ? 1000 : 2500, retryAfterAt - Date.now());
    const t = setTimeout(() => {
      if (document.hidden || navigator.onLine === false) return;
      loadedRef.current = false;
      setLoaded(false);
      setActiveSrc(normalizedSrc);
      setError(false);
      setRetryCount(r => r + 1);
    }, delay);
    return () => clearTimeout(t);
  }, [error, retryCount, maxRetries, normalizedSrc, visible, retryAfterAt, recoveryWake]);

  // If a card ended up showing placeholder cover, keep trying to recover real cover in background.
  useEffect(() => {
    // Wait for the current attempt to finish. Previously this timer kept
    // rotating sources while a download was still queued or in flight.
    if (!visible || document.hidden || navigator.onLine === false || !needsRecover || !hasRemoteCandidate || (!isNoCoverSrc(activeSrc) && !error)) return;
    if (recoverAttempts >= maxRecoverAttempts) {
      setNeedsRecover(false);
      return;
    }

    const backoff = recoverAttempts === 0
      ? 800
      : Math.min(6000, 1200 * (recoverAttempts + 1));
    const delay = Math.max(backoff, retryAfterAt - Date.now());

    const t = setTimeout(() => {
      if (document.hidden || navigator.onLine === false) return;
      // Alternate between proxy and CDN on each attempt for better recovery odds
      const candidates = [normalizedSrc, normalizedFallbackSrc].filter(
        (u) => isRemoteUrl(u) && !isNoCoverSrc(u),
      );
      const nextSrc = candidates.length > 0
        ? candidates[recoverAttempts % candidates.length]
        : '';

      if (!nextSrc || isNoCoverSrc(nextSrc)) {
        setNeedsRecover(false);
        return;
      }

      loadedRef.current = false;
      setLoaded(false);
      setError(false);
      setNeedsRecover(false);
      setActiveSrc(nextSrc);
      setRetryCount((r) => r + 1);
      setRecoverAttempts((count) => count + 1);
    }, delay);

    return () => clearTimeout(t);
  }, [
    inView,
    needsRecover,
    hasRemoteCandidate,
    recoverAttempts,
    maxRecoverAttempts,
    normalizedSrc,
    normalizedFallbackSrc,
    activeSrc,
    error,
    visible,
    retryAfterAt,
    recoveryWake,
  ]);

  // A temporary CDN outage must not pin a mounted card to the placeholder
  // forever. Retry quietly at a bounded rate, only near the viewport and while
  // the tab is visible. Navigating to a detail page is no longer needed.
  useEffect(() => {
    if (!visible || !hasRemoteCandidate || recoverAttempts < maxRecoverAttempts
        || (!isNoCoverSrc(activeSrc) && !error)) return;
    const recover = () => {
      if (document.visibilityState === 'hidden' || navigator.onLine === false) return;
      setRecoverAttempts(0);
      setNeedsRecover(true);
    };
    const timer = window.setInterval(recover, 30_000);
    window.addEventListener('online', recover);
    window.addEventListener('focus', recover);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', recover);
      window.removeEventListener('focus', recover);
    };
  }, [visible, activeSrc, error, hasRemoteCandidate, recoverAttempts, maxRecoverAttempts]);

  useEffect(() => {
    if (!visible || loaded && !error && !needsRecover) return;
    const wake = () => {
      if (!document.hidden && navigator.onLine !== false) setRecoveryWake(value => value + 1);
    };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [visible, loaded, error, needsRecover]);

  // Build src with cache-buster on retries
  const remoteSrc = retryCount === 0
    ? activeSrc
    : `${activeSrc}${activeSrc.includes('?') ? '&' : '?'}retry=${retryCount}`;
  const imgSrc = useCoverCache
    ? (coverResource?.source === activeSrc && coverResource.attempt === retryCount
      ? coverResource.url : cachedCover(activeSrc))
    : remoteSrc;

  useLayoutEffect(() => {
    if (useCoverCache && inView && imgSrc) recordImageDemand(activeSrc);
  }, [useCoverCache, inView, imgSrc, activeSrc]);

  // A completed private blob can miss the browser load/error event after a tab
  // resumes. Reveal decoded bytes directly; only a genuinely stalled decode
  // enters the existing bounded recovery. Queued/network downloads have their
  // own deadline and must never be cancelled by this timer.
  useEffect(() => {
    if (!useCoverCache || !imgSrc || loaded || error || document.hidden) return;
    const check = () => {
      const image = imageRef.current;
      if (image?.complete && image.naturalWidth > 0) { handleLoad(); return true; }
      return false;
    };
    if (check()) return;
    const timer = window.setTimeout(() => {
      if (!document.hidden && !check()) coverErrorRef.current();
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [useCoverCache, imgSrc, loaded, error, handleLoad, recoveryWake]);

  return (
    <div
      ref={containerRef}
      className={cn('relative overflow-hidden', className)}
      style={{ aspectRatio, ...style }}
      onClick={onClick}
    >
      {!loaded && !error && (
        <div className="absolute inset-0 bg-secondary/60 animate-pulse" />
      )}

      {error && retryCount >= maxRetries && (
        <div className="absolute inset-0 bg-secondary/40 flex flex-col items-center justify-center gap-2">
          <ImageOff className="w-6 h-6 text-muted-foreground/50" />
          <button
            onClick={handleManualRetry}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary/90 text-primary-foreground text-xs font-bold hover:bg-primary transition-colors"
          >
            <RefreshCw className="w-3 h-3" /> Thử lại
          </button>
        </div>
      )}

      {inView && !error && imgSrc && (
        <motion.img
          ref={imageRef}
          initial={alreadyCached ? false : { opacity: 0 }}
          animate={{ opacity: loaded ? 1 : 0 }}
          transition={{ duration: alreadyCached || warmPrimary ? 0 : 0.25, ease: 'easeOut' }}
          src={imgSrc}
          alt={alt}
          className={cn('w-full h-full', className)}
          loading={priority || visible || useCoverCache || native ? 'eager' : 'lazy'}
          decoding="async"
          fetchPriority={priority ? 'high' : 'auto'}
          referrerPolicy="no-referrer"
          draggable={draggable}
          onLoad={handleLoad}
          onError={handleError}
        />
      )}
    </div>
  );
});

OptimizedImage.displayName = 'OptimizedImage';
export default OptimizedImage;
