import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { mixedBrowseOptions, type MixedBrowseFilters } from '@/lib/mixedBrowse';
import { warmCovers } from '@/lib/coverCache';
import { resolveCardCover } from '@/lib/savedManga';

type Connection = { saveData?: boolean; effectiveType?: string };
export function allowBrowsePrefetch() {
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  return navigator.onLine !== false && document.visibilityState === 'visible'
    && !connection?.saveData && !['slow-2g', '2g'].includes(connection?.effectiveType || '');
}

// Native CDN images use the same fetch mode and referrer policy as the card.
// Only warm the leading row on the admin's own DCN tab, never on public Home.
function warmLibraryRow(urls: string[]) {
  const images: HTMLImageElement[] = [];
  for (const src of new Set(urls)) {
    if (!/^https:\/\/zs\.wtcdn\.xyz\/aprtw\/(?:dcn|images\/covers)\//.test(src)) continue;
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    image.fetchPriority = 'low';
    image.decoding = 'async';
    image.src = src;
    images.push(image);
  }
  return () => {
    for (const image of images) if (!image.complete) image.removeAttribute('src');
    images.length = 0;
  };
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
    const numbers = pagesKey.split(',').map(Number).filter(n => n > 0).slice(0, small ? 1 : 2);
    const adjacent = numbers[0];
    const optionsFor = (page: number) => mixedBrowseOptions(client, JSON.parse(filterKey), mature, page, owner, onlyLibrary);
    const cancelUnused = (except?: number) => {
      for (const page of owned) {
        if (page === except) continue;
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
        release = warmLibraryRow(data.items.slice(0, small ? 2 : 4)
          .filter(item => item.source === 'damconuong').map(item => item.cover));
        return;
      }
      const urls = data.items.slice(0, small ? 2 : 4)
        .filter(item => item.source !== 'damconuong' && item.source !== 'uploaded')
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
      cancelUnused(target);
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
        if (fromHome && numbers[0] === 1 && owner &&
            ((scope === 'rating' && typeof kind === 'string' && kind.startsWith('home')) ||
              (scope === 'site-announcements' && user === 'active-home-popup'))) return false;
        return !(owner && scope === 'private-library' && user === owner &&
          (kind === 'card' || kind === 'count' || kind === 'updates' || kind === 'preview'));
      } });
      // A single adjacent directory read can overlap unrelated activity
      // (notifications, preferences, etc.). Do not delay it behind long polls.
      if (busy > 0 && !(onlyLibrary && numbers[0] === adjacent)) {
        timer = setTimeout(schedule, fromHome || adjacent > 1 ? 400 : 1500);
        return;
      }
      const page = numbers.shift()!;
      if (fromHome && page === 1) {
        void import('@/pages/MixedBrowseManga').catch(() => {});
      }
      void read(page)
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
    if (numbers.length && !(owner && filters.search)) {
      if (onlyLibrary) timer = setTimeout(next, 80);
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
        cancelUnused(fromHome && document.visibilityState === 'visible' ? 1 : undefined);
      });
    };
  }, [client, enabled, filterKey, mature, pagesKey, owner, onlyLibrary, fromHome]);
  return onIntent;
}
