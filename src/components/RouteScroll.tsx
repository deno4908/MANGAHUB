import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

type Position = { x: number; y: number; href?: string; top?: number };
// History entries, rather than URLs, keep different pages/filter visits separate.
const positions = new Map<string, Position>();
const remember = (key: string, position: Position) => {
  positions.delete(key);
  positions.set(key, position);
  if (positions.size > 40) positions.delete(positions.keys().next().value!);
};

export default function RouteScroll() {
  const location = useLocation();
  const navigation = useNavigationType();
  const previousPath = useRef<string>();

  useLayoutEffect(() => {
    const previous = history.scrollRestoration;
    history.scrollRestoration = 'manual';
    return () => { history.scrollRestoration = previous; };
  }, []);

  useLayoutEffect(() => {
    const catalog = location.pathname === '/manga';
    const key = `${location.key}:${location.pathname}${location.search}`;
    const saved = catalog && navigation === 'POP' ? positions.get(key) : undefined;
    const target = saved ? { ...saved } : undefined;
    let restoring = Boolean(target);
    let frame = 0;
    let settleTimer = 0;
    let missingAnchorTimer = 0;
    let allowMissingAnchor = false;
    let deadline = 0;
    let mutations: MutationObserver | undefined;
    let sizes: ResizeObserver | undefined;
    const previousAnchor = document.documentElement.style.overflowAnchor;

    const stop = () => {
      restoring = false;
      cancelAnimationFrame(frame);
      window.clearTimeout(settleTimer);
      window.clearTimeout(missingAnchorTimer);
      window.clearTimeout(deadline);
      mutations?.disconnect();
      sizes?.disconnect();
      if (target) document.documentElement.style.overflowAnchor = previousAnchor;
    };
    const restore = () => {
      frame = 0;
      if (!restoring || !target) return;
      const root = document.querySelector('[data-browse-scroll][data-browse-ready="true"]');
      if (!root) return; // The route/data may still be loading, or QQ may be rendering batches.
      const anchor = target.href
        ? Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'))
          .find(link => link.getAttribute('href') === target.href)
        : undefined;
      if (target.href && !anchor && !allowMissingAnchor) {
        // A refreshed catalog can remove a title or replace its legacy QQ URL.
        // Give normal card batches time to appear, then retain the old offset.
        if (!missingAnchorTimer) missingAnchorTimer = window.setTimeout(() => {
          allowMissingAnchor = true;
          schedule();
        }, 2000);
        return;
      }
      const y = Math.max(0, anchor && target.top !== undefined
        ? window.scrollY + anchor.getBoundingClientRect().top - target.top
        : target.y);
      if (document.documentElement.scrollHeight - window.innerHeight < y - 1) return;
      window.scrollTo({ left: target.x, top: y, behavior: 'instant' });
      // Fixed-aspect covers do not need downloading. Observe brief layout changes
      // from card metadata/batched rendering, without polling or fetching anything.
      if (!settleTimer) settleTimer = window.setTimeout(() => { restore(); stop(); }, 2000);
    };
    const schedule = () => {
      if (restoring && !frame) frame = requestAnimationFrame(restore);
    };
    const record = () => {
      if (catalog && !restoring) remember(key, { x: window.scrollX, y: window.scrollY });
    };
    const captureLink = (event: MouseEvent) => {
      if (!catalog || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link || link.target === '_blank' || !link.closest('[data-browse-scroll]')) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin || !/^\/(manga|chapter)\//.test(url.pathname)) return;
      stop();
      remember(key, { x: window.scrollX, y: window.scrollY,
        href: link.getAttribute('href')!, top: link.getBoundingClientRect().top });
    };
    const userInput = () => { if (restoring) stop(); };
    const keyInput = (event: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) userInput();
    };

    if (target) {
      document.documentElement.style.overflowAnchor = 'none';
      mutations = new MutationObserver(schedule);
      mutations.observe(document.body, { subtree: true, childList: true,
        attributes: true, attributeFilter: ['data-browse-ready'] });
      if (typeof ResizeObserver !== 'undefined') {
        sizes = new ResizeObserver(schedule);
        sizes.observe(document.body);
      }
      deadline = window.setTimeout(stop, 30000);
      schedule();
    } else if (catalog || previousPath.current !== location.pathname) {
      window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
    }
    previousPath.current = location.pathname;
    if (catalog) {
      window.addEventListener('scroll', record, { passive: true });
      document.addEventListener('click', captureLink, true);
      window.addEventListener('pagehide', record);
      window.addEventListener('wheel', userInput, { passive: true });
      window.addEventListener('touchmove', userInput, { passive: true });
      window.addEventListener('pointerdown', userInput, { passive: true });
      window.addEventListener('keydown', keyInput);
    }
    return () => {
      stop();
      window.removeEventListener('scroll', record);
      document.removeEventListener('click', captureLink, true);
      window.removeEventListener('pagehide', record);
      window.removeEventListener('wheel', userInput);
      window.removeEventListener('touchmove', userInput);
      window.removeEventListener('pointerdown', userInput);
      window.removeEventListener('keydown', keyInput);
    };
  }, [location.key, location.pathname, location.search, navigation]);
  return null;
}
