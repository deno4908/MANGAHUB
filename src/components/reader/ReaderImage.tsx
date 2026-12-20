import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, memo } from 'react';
import { RefreshCw } from 'lucide-react';
import { getMangaDexImageFallback, getPreferredMangaDexImageUrl, isMangaDexImageUrl, rememberMangaDexImageFailure } from '@/lib/mangaDexImages';
import { acquireReaderImage, cachedCover, canCacheReaderImage, invalidateCover } from '@/lib/coverCache';
import { observeReaderPage, observeReaderRecovery } from '@/lib/readerViewport';
import { recordImageDemand, recordImagePaint, recordNativePage } from '@/lib/imageTiming';
import { watchImageReady } from '@/lib/imageReady';

interface ReaderImageProps {
  src: string;
  alt: string;
  index: number;
  imageFit: 'width' | 'height' | 'original';
  pageGap: number;
  onVisible?: (index: number) => void;
  priority?: boolean;
  ahead?: 'near' | 'prefetch';
  fallbackSrc?: string;
}

const RETRY_DELAYS = [1000, 2000, 4000, 8000];
const MIN_RECOVERY_MS = 30_000;
const RECOVERY_DEADLINE_MS = 60_000;
let nextVisibleRecovery = -Infinity;

const ReaderImage = memo(({ src, alt, index, imageFit, pageGap, onVisible, priority = false, ahead, fallbackSrc }: ReaderImageProps) => {
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [cycle, setCycle] = useState(0);
  const [recoveryWake, wakeRecovery] = useState(0);
  const [inView, setInView] = useState(priority || !!ahead);
  const [visible, setVisible] = useState(priority);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [download, setDownload] = useState<{ key: string; url: string }>();
  const imgRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const delivered = useRef<HTMLImageElement | null>(null);
  const resourceRef = useRef<ReturnType<typeof acquireReaderImage>>();
  const began = useRef(0);
  const failedAt = useRef(0);
  const retryAfterAt = useRef(0);
  const wasVisible = useRef(priority);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  // Mount the real native image for upcoming pages. Keep it mounted once
  // requested even if the reader jumps or turns around during a download.
  useEffect(() => { if (ahead) setInView(true); }, [ahead]);
  const nearViewport = useCallback(() => {
    const rect = imgRef.current?.getBoundingClientRect();
    return !!rect && rect.bottom >= -1000 && rect.top <= window.innerHeight + 1000;
  }, []);

  useEffect(() => {
    const el = imgRef.current;
    if (!el) return;
    return observeReaderPage(el, {
      near: () => setInView(true),
      visible: value => {
        setVisible(value);
        if (value) {
          // A jump can deliver the viewport callback before the wider observer.
          setInView(true);
          onVisibleRef.current?.(index);
        }
      },
    });
  }, [index]);

  useLayoutEffect(() => {
    delivered.current = null;
    began.current = 0;
    setLoaded(false);setError(false);setWaiting(false);setAttempt(0);setNaturalSize(null);
  }, [src, cycle]);

  // Resolve the route once when the page enters lookahead. Another page's
  // CDN failure must not remount a good image or abort a healthy transfer.
  const { preferred, fallback, firstProxyFallback } = useMemo(() => {
    if (!inView) return { preferred: src, fallback: null, firstProxyFallback: false };
    const preferred = getPreferredMangaDexImageUrl(src);
    const fallback = preferred === src ? fallbackSrc || getMangaDexImageFallback(src) : src;
    const firstProxyFallback = !cycle && preferred === src && !!fallback && isMangaDexImageUrl(src) &&
      canCacheReaderImage(fallback);
    return { preferred, fallback, firstProxyFallback };
  }, [inView, src, cycle, fallbackSrc]);
  const activeSrc = attempt % 2 === 1 && fallback ? fallback : preferred;
  const retry = cycle * (RETRY_DELAYS.length + 1) + attempt;
  // First use of the proxy is a different route, not a refresh. Join a
  // preloaded copy instead of manufacturing another cache key with retry=1.
  const url = retry && !(firstProxyFallback && attempt === 1)
    ? `${activeSrc}${activeSrc.includes('?') ? '&' : '?'}retry=${retry}` : activeSrc;
  const key = `${activeSrc}:${cycle}:${attempt}`;
  const managed = inView && canCacheReaderImage(activeSrc);
  const completeImage = useCallback((image: HTMLImageElement) => {
    if (image !== imageRef.current || delivered.current === image) return;
    delivered.current = image;
    if (managed) recordImagePaint(url);
    else recordNativePage(image.currentSrc || image.src, true);
    setNaturalSize({ w:image.naturalWidth, h:image.naturalHeight });setLoaded(true);
    // The decoded element keeps its pixels after the shared blob is released.
    resourceRef.current?.release();resourceRef.current=undefined;
  }, [managed, url]);
  const failed = useCallback((reason?: unknown) => {
    failedAt.current = Date.now();
    const cooldown = reason && typeof reason === 'object' && 'retryAfterMs' in reason ? Number(reason.retryAfterMs) : 0;
    retryAfterAt.current = failedAt.current + (Number.isFinite(cooldown) ? Math.max(0, Math.min(60_000, cooldown)) : 0);
    rememberMangaDexImageFailure(activeSrc);
    invalidateCover(url);setLoaded(false);setWaiting(true);
  }, [url, activeSrc]);

  // Own proxies need the verified website token and QQ relay recovery. Native
  // CDN URLs remain ordinary images, preserving their direct download speed.
  useEffect(() => {
    if (!inView || error || waiting || !managed || delivered.current) return;
    let disposed = false;
    // The observer already limits this to the lookahead window. Set the network
    // hint before dispatch, since promotion cannot reprioritize a sent fetch.
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    const constrained = document.hidden || connection?.saveData || connection?.effectiveType?.endsWith('2g');
    const resource = acquireReaderImage(url, visible ? 'visible' : constrained ? 'prefetch' : ahead ?? 'prefetch', index === 0);
    resourceRef.current = resource;
    void resource.promise.then(objectUrl => { if (!disposed) setDownload({ key, url: objectUrl }); },
      reason => { if (!disposed) failed(reason); });
    return () => { disposed = true;resource.release();if (resourceRef.current === resource) resourceRef.current = undefined; };
    // Visibility only sets the priority at acquisition. Scrolling must not
    // cancel an in-flight download or replace an already decoded <img>.
  }, [key, inView, managed, error, waiting, url, failed, index]);

  useEffect(() => {
    resourceRef.current?.setVisible(visible);
    if (!visible && ahead === 'near') resourceRef.current?.promote('near');
  }, [visible, ahead]);

  useEffect(() => {
    if (!inView || loaded || error || waiting || managed) return;
    const timer = window.setTimeout(() => {
      // A delayed timer can run before load when the browser resumes a tab.
      // Keep the completed image instead of retrying it through the proxy.
      const image = imageRef.current;
      if (image?.complete && image.naturalWidth > 0) completeImage(image);
      else failed();
    }, /\/truyenqq\/image\//.test(activeSrc) ? 25_000 : 18_000);
    return () => window.clearTimeout(timer);
  }, [key, activeSrc, inView, loaded, error, waiting, failed, managed, completeImage]);

  // A native MangaDex request can hang without firing onError. Give only
  // one visible, still blank page an early turn on the normal proxy route.
  // Keep the existing deadline for pages that have started decoding.
  useEffect(() => {
    if (!firstProxyFallback || attempt || !visible || !inView || managed || loaded || waiting || error) return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (connection?.saveData || connection?.effectiveType?.endsWith('2g')) return;
    const timer = window.setTimeout(() => {
      const image = imgRef.current?.querySelector('img');
      if (!image || image.complete || image.naturalWidth || document.hidden || navigator.onLine === false ||
          performance.now() < nextVisibleRecovery) return;
      nextVisibleRecovery = performance.now() + 3_000;
      failed();
    }, connection?.effectiveType === '3g' ? 5_000 : 3_500);
    return () => window.clearTimeout(timer);
  }, [key, firstProxyFallback, attempt, visible, inView, managed, loaded, waiting, error, failed]);

  useEffect(() => {
    if (!managed || download?.key !== key || loaded || error || waiting) return;
    // Fetching the blob already finished. Browser decode/load events can be
    // lost after suspension; that must not leave a downloaded page blank.
    const timer = window.setTimeout(() => {
      if (document.visibilityState === 'hidden') return;
      const image=imgRef.current?.querySelector('img');
      if (image?.complete && image.naturalWidth > 0) completeImage(image);
      else failed();
    }, 10000);
    return () => window.clearTimeout(timer);
  }, [managed, download?.key, key, loaded, error, waiting, failed, completeImage, recoveryWake]);

  useEffect(() => {
    if (!inView || loaded || error) return;
    if (!began.current) began.current = Date.now();
    // Managed fetches own a deadline starting when their queue slot opens.
    // Do not cancel a healthy queued/downloading page using wall-clock age.
    if (managed && !waiting) return;
    const elapsed = Date.now() - began.current;
    const budget = Math.max(RECOVERY_DEADLINE_MS - elapsed, retryAfterAt.current - Date.now() + 1000);
    const timer = window.setTimeout(() => setError(true), Math.max(0, budget));
    return () => window.clearTimeout(timer);
  }, [inView, loaded, error, cycle, src, managed, waiting]);

  useEffect(() => {
    if (!waiting || error || !inView) return;
    const backoff = firstProxyFallback && !attempt && visible ? 0 :
      attempt < RETRY_DELAYS.length ? Math.max(0, RETRY_DELAYS[attempt] - (Date.now() - failedAt.current))
      : Math.max(0, MIN_RECOVERY_MS - (Date.now() - began.current));
    const delay = Math.max(backoff, retryAfterAt.current - Date.now());
    const timer = window.setTimeout(() => {
      if (navigator.onLine === false || document.visibilityState === 'hidden' || !nearViewport()) return;
      if (attempt >= RETRY_DELAYS.length) setError(true);
      else { setAttempt(value => value + 1);setWaiting(false); }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [waiting, error, inView, attempt, cycle, visible, firstProxyFallback, nearViewport, recoveryWake]);

  useEffect(() => {
    const el = imgRef.current;
    if (!el || loaded || (!waiting && !error)) return;
    let wasNear = nearViewport();
    return observeReaderRecovery(el, near => {
      const returned = near && !wasNear;
      wasNear = near;
      if (!near) return;
      if (returned && error && navigator.onLine !== false && document.visibilityState !== 'hidden') setCycle(value => value + 1);
      else wakeRecovery(value => value + 1);
    });
  }, [loaded, waiting, error, nearViewport]);

  useEffect(() => {
    const recover = () => {
      if (!loaded && inView && nearViewport() && navigator.onLine !== false && document.visibilityState !== 'hidden') {
        if (waiting || error) {
          if (error || retryAfterAt.current <= Date.now()) setCycle(value => value + 1);
          else wakeRecovery(value => value + 1);
        } else if (!managed || download?.key === key) wakeRecovery(value => value + 1);
      }
    };
    // A long-hidden, distant page can exhaust its recovery window. Resume it
    // when the reader returns to that page, not all past failures at tab focus.
    // The transition check keeps a visible outage's retry budget bounded.
    if (visible && !wasVisible.current && error) recover();
    wasVisible.current = visible;
    window.addEventListener('online', recover);
    document.addEventListener('visibilitychange', recover);
    return () => { window.removeEventListener('online', recover);document.removeEventListener('visibilitychange', recover); };
  }, [loaded, inView, waiting, error, visible, nearViewport, managed, download?.key, key]);

  const fitClass = imageFit === 'width' ? 'block w-full h-auto' : imageFit === 'height'
    ? 'block max-h-screen max-w-full w-auto h-auto mx-auto object-contain' : 'block max-w-full h-auto mx-auto';
  const placeholder = { aspectRatio: naturalSize ? `${naturalSize.w}/${naturalSize.h}` : '2/3' };
  // Start decoding an already warmed page on the first render. The effect
  // above still acquires the same blob and owns its lifetime until load.
  const imageSrc = !managed ? url : download?.key === key ? download.url :
    inView && !waiting && !error ? cachedCover(url) : undefined;

  useLayoutEffect(() => {
    if (managed && imageSrc) recordImageDemand(url);
  }, [managed, imageSrc, url]);

  useEffect(() => {
    const image = imageRef.current;
    if (!image || !imageSrc || loaded || waiting || error || document.hidden) return;
    // Upcoming blobs already have a bounded speculative decode queue.
    // Never create parallel decode jobs for distant pages while scrolling.
    if (!priority && !visible) return;
    return watchImageReady(image, completeImage, priority);
  }, [imageSrc, key, loaded, waiting, error, priority, visible, recoveryWake, completeImage]);

  return (
    <div ref={imgRef} data-reader-page={index} style={{ marginBottom: `${pageGap}px` }} className="relative w-full min-w-0 max-w-full overflow-hidden">
      {!loaded && !error && <div className={`flex w-full items-center justify-center bg-secondary/50 ${inView ? 'animate-pulse' : ''}`} style={placeholder}>
        <div className="text-muted-foreground text-xs font-medium">Trang {index + 1}</div>
      </div>}
      {error ? <div className="w-full bg-secondary/30 flex flex-col items-center justify-center gap-3 border border-border rounded-lg" style={placeholder}>
        <p className="text-muted-foreground text-sm">Không thể tải ảnh</p>
        <button onClick={event => { event.stopPropagation();setCycle(value => value + 1); }}
          className="flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-bold hover:opacity-90 transition-opacity">
          <RefreshCw className="w-4 h-4" /> Thử lại
        </button>
      </div> : inView && !waiting && imageSrc ? <img ref={imageRef} key={key} src={imageSrc} alt={alt}
        className={`${fitClass} select-none ${loaded ? '' : 'invisible absolute'}`} loading="eager" decoding="async"
        fetchPriority={visible || ahead === 'near' ? 'high' : 'auto'} referrerPolicy="no-referrer" draggable={false}
        onLoad={event => completeImage(event.currentTarget)}
        onError={failed} /> : null}
    </div>
  );
});
ReaderImage.displayName = 'ReaderImage';
export default ReaderImage;
