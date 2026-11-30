import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mixedBrowseOptions, type MixedBrowseFilters } from '@/lib/mixedBrowse';

type Connection = { saveData?: boolean; effectiveType?: string };
export function allowBrowsePrefetch() {
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  return navigator.onLine !== false && document.visibilityState === 'visible'
    && !connection?.saveData && !['slow-2g', '2g'].includes(connection?.effectiveType || '');
}

export function useMixedBrowsePrefetch(enabled: boolean, filters: MixedBrowseFilters, mature: boolean, pages: number[]) {
  const client = useQueryClient();
  const filterKey = JSON.stringify(filters);
  const pagesKey = pages.join(',');
  useEffect(() => {
    if (!enabled || !pagesKey || !allowBrowsePrefetch()) return;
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
      if (client.isFetching() > 0) { timer = setTimeout(schedule, 1500); return; }
      const page = numbers.shift()!;
      owned.add(page);
      void client.prefetchQuery({ ...mixedBrowseOptions(client, JSON.parse(filterKey), mature, page), retry: false })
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
    timer = setTimeout(schedule, 3500);
    const hidden = () => {
      if (document.visibilityState !== 'visible') {
        void client.cancelQueries({ predicate: query => query.queryKey[0] === 'manga' && query.queryKey[1] === 'mixed-browse-v1'
          && query.queryKey[2] === filterKey && query.queryKey[3] === mature && owned.has(Number(query.queryKey[4]))
          && query.getObserversCount() === 0 });
      }
    };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      stopped = true; clearTimeout(timer); idleWindow.cancelIdleCallback?.(idle);
      document.removeEventListener('visibilitychange', hidden);
      void client.cancelQueries({ predicate: query => query.queryKey[0] === 'manga' && query.queryKey[1] === 'mixed-browse-v1'
        && query.queryKey[2] === filterKey && query.queryKey[3] === mature && owned.has(Number(query.queryKey[4]))
        && query.getObserversCount() === 0 });
    };
  }, [client, enabled, filterKey, mature, pagesKey]);
}
