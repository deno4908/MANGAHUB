import { privateSource } from '@/lib/fmp';
import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mixedBrowseOptions, type MixedBrowseFilters } from '@/lib/mixedBrowse';
import { warmCovers } from '@/lib/coverCache';
import { resolveCardCover } from '@/lib/savedManga';
import { warmLibraryRow } from '@/lib/nativeCoverWarmup';

type Connection = { saveData?: boolean; effectiveType?: string };
export function allowBrowsePrefetch() {
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  return navigator.onLine !== false && document.visibilityState === 'visible'
    && !connection?.saveData && !['slow-2g', '2g'].includes(connection?.effectiveType || '');
}

export function useMixedBrowsePrefetch(enabled: boolean, filters: MixedBrowseFilters, mature: boolean, pages: number[], owner = '', onlyLibrary = false, fromHome = false) {
  const client = useQueryClient();
  const filterKey = JSON.stringify(filters);
  const pagesKey = pages.join(',');
  const intent = useRef<(target: number) => void>();
  const onIntent = useCallback((target: number) => intent.current?.(target), []);
  useEffect(() => {
    if (!enabled || !allowBrowsePrefetch()) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let idle = 0;
    let intended = 0;
    let warmed = 0;
    let release: (() => void) | undefined;
    const owned = new Set<number>();
    const small = navigator.hardwareConcurrency <= 2;
    const network = (navigator as Navigator & { connection?: Connection }).connection;
    const fast = !small && (!network?.effectiveType || network.effectiveType === '4g');
    const fastLibrary = onlyLibrary && !!owner && mature && fast && !filters.search;
    const numbers = pagesKey.split(',').map(Number).filter(n => n > 0).slice(0, small ? 1 : 2);
    const adjacent = numbers[0];
    const optionsFor = (page: number) => mixedBrowseOptions(client, JSON.parse(filterKey), mature, page, owner, onlyLibrary);
    const cancelUnused = (except?: number, keepNext = false) => {
      for (const page of owned) {
        if (page === except || (keepNext && page === adjacent + 1)) continue;
        void client.cancelQueries({ queryKey: optionsFor(page).queryKey, exact: true,
          predicate: query => query.getObserversCount() === 0 });
        owned.delete(page);
      }
    };
    const read = async (page: number) => {
      const options = optionsFor(page);
      if (client.getQueryState(options.queryKey)?.fetchStatus !== 'fetching') owned.add(page);
      await client.prefetchQuery({ ...options, retry: false });
      if (stopped || fromHome || !allowBrowsePrefetch() ||
          page !== (intended || adjacent) || page === warmed) return;
      const data = client.getQueryData(options.queryKey);
      if (!data || data.currentPage !== page) return;
      if (onlyLibrary) {
        if (!owner || !mature) return;
        warmed = page;
        release?.();
        release = warmLibraryRow(data.items.slice(0, small ? 2 : fast ? 6 : 4)
          .filter(item => privateSource(item.source)).map(item => item.cover));
        return;
      }
      const urls = data.items.slice(0, small ? 2 : fast && !owner ? 6 : 4)
        .filter(item => !privateSource(item.source) && item.source !== 'uploaded')
        .map(item => resolveCardCover(item).primary);
      if (urls.length) {
        warmed = page;
        release?.();
        release = warmCovers(urls);
      }
    };
    // Join the foreground query on click, including arbitrary jumps and Back
    // from the last page. A deliberate intent supersedes the scheduled pages.
    if (!fromHome) intent.current = target => {
      if (!allowBrowsePrefetch() || !Number.isInteger(target) || target < 1 || intended === target) return;
      if (warmed && warmed !== target) {
        release?.();
        release = undefined;
        warmed = 0;
      }
      // During 1 → 2 the pending read of 3 is the next grid's own prefetch.
      // Keep it until the new observer takes over, even on touch-down.
      cancelUnused(target, fastLibrary && target === adjacent);
      intended = target;
      numbers.length = 0;
      clearTimeout(timer);
      void read(target);
    };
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
        if (fromHome && numbers[0] === 1 &&
            ((scope === 'rating' && typeof kind === 'string' && kind.startsWith('home')) ||
              (scope === 'manga' && (user === 'card-chapter' || user === 'card-metadata')) ||
              (scope === 'site-announcements' && user === 'active-home-popup'))) return false;
        return !(owner && scope === 'private-library' && user === owner &&
          (kind === 'card' || kind === 'count' || kind === 'updates' || kind === 'preview'));
      } });
      // A single adjacent directory read can overlap unrelated activity
      // (notifications, preferences, etc.). Do not delay it behind long polls.
      if (busy > 0 && !(onlyLibrary && numbers[0] === adjacent) && !fastLibrary) {
        timer = setTimeout(schedule, fromHome || adjacent > 1 ? 400 : 1500);
        return;
      }
      const page = numbers.shift()!;
      if (fromHome && page === 1) {
        void import('@/pages/MixedBrowseManga').catch(() => {});
      }
      void read(page)
        .finally(() => {
          if (stopped || !numbers.length) return;
          if (fastLibrary && client.getQueryData(optionsFor(page).queryKey)?.currentPage === page) {
            timer = setTimeout(next, 250);
          } else timer = setTimeout(schedule, 1500);
        });
    };
    const schedule = () => {
      if (stopped || !allowBrowsePrefetch()) return;
      // A busy animation or scrolling Home can leave no long idle window.
      // Only the first All JSON page gets a deadline. Still gate on foreground
      // reads and network conditions in next().
      if (fromHome && numbers[0] === 1 && window.requestIdleCallback) {
        idle = window.requestIdleCallback(() => next(), { timeout: 650 });
      } else if (idleWindow.requestIdleCallback) idle = idleWindow.requestIdleCallback(deadline => {
        if (deadline.timeRemaining() >= 12) next();
        else timer = setTimeout(schedule, 1500);
      });
      else next();
    };
    if (numbers.length && !(owner && filters.search)) {
      // Let the foreground cards mount first and skip transient route mounts.
      if (onlyLibrary) timer = setTimeout(next, fastLibrary ? 16 : 80);
      else timer = setTimeout(schedule, fromHome ? 350 : adjacent > 1 ? 600 :
        owner && filters.sort === 'popular' ? 1200 : 3500);
    }
    const hidden = () => {
      if (document.visibilityState !== 'visible') {
        release?.();
        intended = warmed = 0;
        cancelUnused();
      }
    };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      intent.current = undefined;
      stopped = true; clearTimeout(timer); idleWindow.cancelIdleCallback?.(idle);
      document.removeEventListener('visibilitychange', hidden);
      // React cleans up the previous page before subscribing to the next.
      // Give the destination this commit to adopt both JSON and thumbnails.
      queueMicrotask(() => {
        release?.();
        if (fastLibrary && adjacent && document.visibilityState === 'visible' &&
            client.getQueryCache().find({ queryKey: optionsFor(adjacent).queryKey })?.getObserversCount()) {
          owned.delete(adjacent + 1);
        }
        cancelUnused(fromHome && document.visibilityState === 'visible' ? 1 : undefined);
      });
    };
  }, [client, enabled, filterKey, mature, pagesKey, owner, onlyLibrary, fromHome]);
  return onIntent;
}
