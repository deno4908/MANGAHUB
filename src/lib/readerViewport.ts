import { imageNetworkLead, subscribeImageNetwork } from './imageTiming';

type PageObserver = {
  near: () => void;
  visible: (value: boolean) => void;
};

const pages = new Map<Element, PageObserver>();
const recovering = new Map<Element, (near: boolean) => void>();
let preload: IntersectionObserver | undefined;
let viewport: IntersectionObserver | undefined;
let recovery: IntersectionObserver | undefined;
const awaiting = new Set<Element>();
let stopNetwork: (() => void) | undefined;
let preloadMargin = '';

// Extend only the forward margin. The regular viewport observer continues
// to own progress tracking, so a prefetched page is never counted as read.
export function imageLookahead(base: number, reader = false): string {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string; downlink?: number } }).connection;
  if (connection?.saveData || /^(slow-)?2g$/.test(connection?.effectiveType || '')) return reader ? '1000px 0px' : `${base}px`;
  if (!reader && navigator.hardwareConcurrency <= 2) return `${base}px`;
  // Phones fit more narrow comic pages per screen. Give a fling an extra
  // screen of runway while keeping the same bounded background queue.
  const phone = window.innerWidth <= 768;
  // Chrome can classify high-latency Wi-Fi as 3G. Such a connection needs
  // more runway, while the shared download queue keeps the same four-slot cap.
  const moderate = navigator.hardwareConcurrency <= 2 ||
    connection?.effectiveType === '3g' && !(Number(connection.downlink) >= 2);
  const networkLead = imageNetworkLead();
  const screens = moderate ? 2.5 : Math.max(networkLead, phone ? 4 : 3);
  const maxAhead = moderate ? 2400 : phone ? networkLead ? 8000 : 4000 : networkLead ? 6400 : 3200;
  const ahead = reader ? Math.min(maxAhead, Math.max(moderate ? 1600 : 2000, window.innerHeight * screens))
    : Math.min(phone ? 1440 : 1200, Math.max(800, Math.round(window.innerHeight * (phone ? 1.5 : 1))));
  const side = reader ? 0 : base;
  return `${base}px ${side}px ${ahead}px ${side}px`;
}

/** Only failed pages need repeat near-view notifications. Healthy pages retain
 * their one-shot preload observers and never cause repeated network work.
 */
export function observeReaderRecovery(element: Element, changed: (near: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  if (!recovery) recovery = new IntersectionObserver(entries => {
    for (const entry of entries) recovering.get(entry.target)?.(entry.isIntersecting);
  }, { rootMargin: '1000px 0px', threshold: 0 });
  recovering.set(element, changed);
  recovery.observe(element);
  return () => {
    recovering.delete(element); recovery?.unobserve(element);
    if (!recovering.size) { recovery?.disconnect(); recovery = undefined; }
  };
}

/** Two observers for the whole reader, including chapters with hundreds of pages. */
export function observeReaderPage(element: Element, callbacks: PageObserver): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    callbacks.near();callbacks.visible(true);
    return () => {};
  }
  if (!preload) {
    const update = () => {
      const margin = imageLookahead(1000, true);
      if (preload && preloadMargin === margin) return;
      preloadMargin = margin;
      preload?.disconnect();
      preload = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting || !awaiting.delete(entry.target)) continue;
          pages.get(entry.target)?.near();
          // Loaded or already queued pages keep their one-shot transition.
          preload?.unobserve(entry.target);
        }
      }, { rootMargin: margin, threshold: 0 });
      for (const target of awaiting) preload.observe(target);
    };
    update();
    stopNetwork = subscribeImageNetwork(update);
  }
  if (!viewport) viewport = new IntersectionObserver(entries => {
    for (const entry of entries) pages.get(entry.target)?.visible(entry.isIntersecting);
  }, { rootMargin: '0px', threshold: .05 });
  pages.set(element, callbacks);
  awaiting.add(element);
  preload.observe(element);viewport.observe(element);
  return () => {
    pages.delete(element);
    awaiting.delete(element);
    preload?.unobserve(element);viewport?.unobserve(element);
    if (!pages.size) {
      preload?.disconnect();viewport?.disconnect();
      preload = viewport = undefined;
      stopNetwork?.();stopNetwork = undefined;
      preloadMargin = '';
    }
  };
}
