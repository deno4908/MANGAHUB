import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mixedBrowseOptions, type MixedBrowseFilters } from '@/lib/mixedBrowse';

type Connection = { saveData?: boolean; effectiveType?: string };
export function allowBrowsePrefetch() {
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  return navigator.onLine !== false && document.visibilityState === 'visible'
    && !connection?.saveData && !['slow-2g', '2g'].includes(connection?.effectiveType || '');
}

export function useMixedBrowsePrefetch(enabled: boolean, filters: MixedBrowseFilters, mature: boolean, pages: number[], owner = '', onlyLibrary = false, fromHome = false) {
  const client = useQueryClient();
  const filterKey = JSON.stringify(filters);
  const cacheKey = owner ? JSON.stringify([owner, onlyLibrary, filters]) : filterKey;
  const namespace = owner ? 'private-browse' : 'manga';
  const pagesKey = pages.join(',');
  useEffect(() => {
    if (!enabled || !pagesKey || (owner && filters.search) || !allowBrowsePrefetch()) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let idle = 0;
    const owned = new Set<number>();
    // One small JSON page at a time; no DOM/image decoding or automatic source
    // retry. Native images continue using their existing loader and limits.
    const numbers = pagesKey.split(',').map(Number).filter(n => n > 0).slice(0, navigator.hardwareConcurrency <= 2 ? 1 : 2);
    const idleWindow = window as Window & { requestIdleCallback?: (fn: (deadline: { timeRemaining(): number }) => void) => number;
      cancelIdleCallback?: (id: number) => void };
    const next = () => {
      if (stopped || !allowBrowsePrefetch() || !numbers.length) return;
      // A streamed card batch or directory count can run for several seconds.
      // These optional reads should not starve the public ranking prefetch.
      const busy = client.isFetching({ predicate: query => {
        const [scope, user, kind] = query.queryKey;
        // Home already rendered. Its optional rating/announcement batches
        // may still be streaming when the reader opens All.
        if (fromHome && numbers[0] === 1 && owner &&
            ((scope === 'rating' && typeof kind === 'string' && kind.startsWith('home')) ||
              (scope === 'site-announcements' && user === 'active-home-popup'))) return false;
        return !(owner && scope === 'private-library' && user === owner &&
          (kind === 'card' || kind === 'count' || kind === 'updates' || kind === 'preview'));
      } });
      if (busy > 0) { timer = setTimeout(schedule, fromHome && numbers[0] === 1 ? 400 : 1500); return; }
      const page = numbers.shift()!;
      if (fromHome && page === 1) {
        void import('@/pages/MixedBrowseManga').catch(() => {});
      }
      owned.add(page);
      void client.prefetchQuery({ ...mixedBrowseOptions(client, JSON.parse(filterKey), mature, page, owner, onlyLibrary), retry: false })
        .finally(() => { if (!stopped && numbers.length) timer = setTimeout(schedule, 1500); });
    };
    const schedule = () => {
      if (stopped || !allowBrowsePrefetch()) return;
      if (idleWindow.requestIdleCallback) idle = idleWindow.requestIdleCallback(deadline => {
        if (deadline.timeRemaining() >= 12) next();
        else timer = setTimeout(schedule, 1500);
      });
      else next();
    };
    timer = setTimeout(schedule, fromHome ? 350 : owner && !onlyLibrary && filters.sort === 'popular' ? 1200 : 3500);
    const hidden = () => {
      if (document.visibilityState !== 'visible') {
        void client.cancelQueries({ predicate: query => query.queryKey[0] === namespace && query.queryKey[1] === 'mixed-browse-v1'
          && query.queryKey[2] === cacheKey && query.queryKey[3] === mature && owned.has(Number(query.queryKey[4]))
          && query.getObserversCount() === 0 });
      }
    };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      stopped = true; clearTimeout(timer); idleWindow.cancelIdleCallback?.(idle);
      document.removeEventListener('visibilitychange', hidden);
      void client.cancelQueries({ predicate: query => query.queryKey[0] === namespace && query.queryKey[1] === 'mixed-browse-v1'
        && query.queryKey[2] === cacheKey && query.queryKey[3] === mature && owned.has(Number(query.queryKey[4]))
        // The lazy route may mount after Home unmounts. Let it join the
        // current first-page request instead of cancelling and restarting.
        && !(fromHome && query.queryKey[4] === 1 && document.visibilityState === 'visible')
        && query.getObserversCount() === 0 });
    };
  }, [client, enabled, filterKey, mature, pagesKey, namespace, cacheKey, owner, onlyLibrary, fromHome]);
}
