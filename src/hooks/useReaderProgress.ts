import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMangaReadingHistory } from './useApi';
import { useUserStore } from '@/store/userStore';
import { useReaderStore } from '@/store/readerStore';
import { historyIdentity, historyTime, latestReadingHistory, upsertReadingHistory, type ReadingHistory } from '@/lib/readingHistory';
import { syncReadingHistory } from '@/lib/readingHistorySync';
import { rememberLibraryRow } from '@/lib/libraryPending';
import { saveLibraryProgress } from './usePrivateLibrary';

type Options = {
  chapter: string; manga: string; mangaId: string; title: string; thumb: string; chapterName: string;
  totalPages: number; mode: string; currentPage: number; container: RefObject<HTMLDivElement>;
  resume?: ReadingHistory;
  resumeViewer?: string;
  privateHistory?: { data: ReadingHistory | undefined; isPending: boolean; isError: boolean; owner: string };
};

function readPosition(elements: ArrayLike<HTMLElement>, totalPages: number) {
  let low = 0, high = elements.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (elements[middle].getBoundingClientRect().bottom > 1) high = middle;
    else low = middle + 1;
  }
  const element = elements[low];
  const bounds = element?.getBoundingClientRect();
  const page = Math.min(Math.max(Number(element?.dataset.readerPage) || 0, 0), Math.max(0, totalPages - 1));
  return { page, pageOffset: bounds ? Math.min(1, Math.max(0, -bounds.top / Math.max(1, bounds.height))) : 0 };
}

export function readViewportPosition(container: HTMLElement | null, totalPages: number) {
  return readPosition(container?.querySelectorAll<HTMLElement>('[data-reader-page]') ?? [], totalPages);
}

export function useReaderProgress(options: Options) {
  const viewer = useUserStore(s => s.isLoggedIn && !s.isRestoringSession ? s.user?.id : undefined);
  const client = useQueryClient();
  const publicHistory = useMangaReadingHistory(options.privateHistory ? [] : [options.manga, options.mangaId],
    !options.privateHistory && !!options.manga);
  const history = options.privateHistory ?? publicHistory;
  const values = useRef(options);
  values.current = options;
  const restored = useRef('');
  const restoring = useRef(false);
  const captureCurrent = useRef<() => void>(() => {});
  const [interacted, setInteracted] = useState('');
  const key = `${viewer || ''}:${options.manga}:${options.chapter}:${options.mode}`;
  const ready = !!options.totalPages && (!viewer || !!history.data || !history.isPending || interacted === key);
  const waitForInteraction = !ready || (!!options.privateHistory && history.isError && interacted !== key);

  useEffect(() => {
    if (!waitForInteraction) return;
    const reading = () => setInteracted(key);
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    events.forEach(event => window.addEventListener(event, reading, { passive: true }));
    return () => events.forEach(event => window.removeEventListener(event, reading));
  }, [key, waitForInteraction]);

  useEffect(() => {
    if (!ready || restored.current === key) return;
    restored.current = key;
    // A slow lookup must not jump backwards after the user starts reading.
    if (interacted === key) return;
    const current = values.current;
    const candidates = [history.data, current.resumeViewer === viewer ? current.resume : undefined].filter(Boolean) as ReadingHistory[];
    const saved = candidates.sort((a, b) => historyTime(b) - historyTime(a))
      .find(row => current.privateHistory ? row.chapter_id === current.chapter
        : historyIdentity(row.chapter_id) === historyIdentity(current.chapter));
    if (!saved) return;
    const page = Math.min(Math.max(Math.trunc(saved.page || 0), 0), current.totalPages - 1);
    if (current.mode === 'horizontal') {
      useReaderStore.getState().setCurrentPage(page);
      return;
    }
    if (page === 0 && !saved.pageOffset && !saved.progress) return;
    restoring.current = true;
    let stopped = false;
    let frame = 0;
    const anchor = () => {
      if (stopped) return;
      const element = current.container.current?.querySelector<HTMLElement>(`[data-reader-page="${page}"]`);
      if (!element) return;
      const bounds = element.getBoundingClientRect();
      if (bounds.height <= 0) return;
      const y = window.scrollY + bounds.top + (saved.pageOffset || 0) * bounds.height;
      if (Math.abs(y - window.scrollY) > 0.5) window.scrollTo(0, y);
      window.dispatchEvent(new Event('scroll'));
    };
    const schedule = () => {
      if (!stopped && !frame) frame = requestAnimationFrame(() => { frame = 0; anchor(); });
    };
    const stop = () => { stopped = true; restoring.current = false; cancelAnimationFrame(frame); };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : undefined;
    current.container.current?.querySelectorAll<HTMLElement>('[data-reader-page]').forEach(element => {
      if (Number(element.dataset.readerPage) <= page) observer?.observe(element);
    });
    const container = current.container.current;
    container?.addEventListener('load', schedule, true);
    // Stop anchoring as soon as the reader moves, including touch and keyboard.
    const interactions = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    interactions.forEach(event => window.addEventListener(event, stop, { passive: true }));
    schedule();
    const timeout = window.setTimeout(stop, current.privateHistory ? 30_000 : 8_000);
    return () => {
      stop(); clearTimeout(timeout); observer?.disconnect();
      container?.removeEventListener('load', schedule, true);
      interactions.forEach(event => window.removeEventListener(event, stop));
    };
  }, [key, ready]);

  // Read the final viewport before React detaches the reader and RouteScroll
  // resets the new route. A fling can finish before the last scroll event.
  useLayoutEffect(() => () => {
    captureCurrent.current();
  }, [key]);

  useEffect(() => {
    if (!viewer || !options.manga || !options.chapter || !options.totalPages || !ready) return;
    const identity = { ...values.current };
    let lastPosition = '';
    let snapshot: ReadingHistory | undefined;
    // The reader keys page wrappers by chapter and index. Keep the nodes
    // for this chapter only, and read live bounds as images resize.
    let pages: NodeListOf<HTMLElement> | undefined;
    const viewport = (container: HTMLElement, total: number) => {
      if (!pages || pages.length !== total || !container.contains(pages[0]) ||
          !container.contains(pages[total - 1])) {
        pages = container.querySelectorAll<HTMLElement>('[data-reader-page]');
      }
      if (!pages.length) return undefined;
      return readPosition(pages, total);
    };
    const capture = () => {
      if (restoring.current || restored.current !== key) return;
      const current = values.current;
      // Never read the next chapter's reset page into the old chapter's flush.
      if (current.chapter !== identity.chapter || current.manga !== identity.manga || current.mode !== identity.mode) return;
      // React may already have detached the page nodes during navigation.
      // Flush the last scroll sample in that case instead of writing page zero.
      if (current.mode !== 'horizontal' && !current.container.current) return;
      const position = current.mode === 'horizontal'
        ? { page: Math.min(useReaderStore.getState().currentPage, current.totalPages - 1), pageOffset: 0 }
        : viewport(current.container.current!, current.totalPages);
      if (!position) return;
      const height = document.documentElement.scrollHeight - window.innerHeight;
      const progress = current.mode === 'horizontal' ? ((position.page + 1) / current.totalPages) * 100
        : height > 0 ? window.scrollY / height * 100 : 0;
      // Once history has answered, a first-page visit is still reading history.
      // A failed lookup must not overwrite a remote checkpoint at page zero
      // until the reader actually interacts with the chapter.
      if (history.isError && interacted !== key && position.page === 0) return;
      const signature = `${position.page}:${position.pageOffset.toFixed(3)}:${Math.round(progress)}`;
      if (signature === lastPosition) return;
      lastPosition = signature;
      const now = new Date().toISOString();
      snapshot = { manga_slug: identity.manga, manga_title: current.title, manga_thumb: current.thumb,
        chapter_id: identity.chapter, chapter_name: current.chapterName, ...position,
        scrollY: window.scrollY, progress: Math.min(100, Math.max(0, Math.round(progress))),
        client_read_at: now, read_at: now, synced: false };
    };
    const flush = (keepalive = false) => {
      capture();
      const state = useUserStore.getState();
      if (!state.isLoggedIn || state.user?.id !== viewer) return;
      if (identity.privateHistory) {
        if (snapshot && state.user.role === 'admin' && (identity.privateHistory.owner === 'fmp:' + viewer || identity.privateHistory.owner === viewer)) {
          saveLibraryProgress(client, identity.privateHistory.owner, snapshot, keepalive);
        }
        snapshot = undefined;
        return;
      }
      if (snapshot) {
        useReaderStore.getState().saveProgress(viewer, snapshot);
        upsertReadingHistory(client, snapshot, viewer);
      }
      const pending = latestReadingHistory(Object.values(useReaderStore.getState().readingProgress[viewer] || {}), [identity.manga, identity.mangaId]);
      if (pending && !pending.synced) void syncReadingHistory(viewer, pending, client, keepalive);
      snapshot = undefined;
    };
    captureCurrent.current = capture;
    if (identity.privateHistory) {
      // Record a real visit as soon as the chapter is ready. A short visit
      // must not depend on the next timer tick or a mobile pagehide event.
      if (!history.isError && !history.isPending && history.data?.chapter_id !== identity.chapter) flush();
      else capture();
    }
    // A fixed timer still fires during continuous scrolling and auto-scroll.
    // Keep the visit and final checkpoint immediate. During long DCN scrolls
    // leave the mobile connection available for the next visible pages.
    const dcn = identity.privateHistory && identity.manga.startsWith('dcn-');
    let ticks = 0;
    const timer = window.setInterval(() => {
      if (!dcn || ++ticks % 3 === 0) return flush();
      capture();
      const state = useUserStore.getState();
      if (snapshot && viewer && state.isLoggedIn && state.user?.role === 'admin' &&
          state.user.id === viewer && identity.privateHistory?.owner === viewer) {
        rememberLibraryRow(viewer, snapshot);
      }
    }, 3_000);
    const hide = () => flush(true);
    const visibility = () => { if (document.hidden) hide(); };
    window.addEventListener('scroll', capture, { passive: true });
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener('scroll', capture);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', visibility);
      flush(true);
    };
  }, [viewer, key, options.totalPages, ready, client, history.isError, interacted]);
  // The chapter manifest/history may arrive after mount without a page change.
  // Capture that first position before a quick Back detaches the page nodes.
  useEffect(() => { if (ready) captureCurrent.current(); }, [options.currentPage, key, ready, options.totalPages]);
  return history;
}
