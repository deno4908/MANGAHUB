import { useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { librarySearchOptions, temporarySearchFailure } from '@/lib/librarySearch';
import { mangaApi } from '@/lib/api';
import { adaptMangaItem } from '@/lib/adapters';
import { isMatureManga } from '@/lib/contentFilter';
import type { Manga } from '@/types/manga';

type State = { items: Manga[]; loading: boolean; failed: boolean; settled: boolean };
const empty: State = { items: [], loading: false, failed: false, settled: false };
const keyOf = (text: string) => text.trim().toLocaleLowerCase();
const publicSources = ['uploaded', 'truyenqq', 'mangadex'] as const;
const searchText = (text: string) => text.toLowerCase().normalize('NFKD')
  .replace(/đ/g, 'd').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Only reuse matches already visible to this viewer. They stay local to the
// dropdown until the server returns the ranked list for the new keyword.
function instantMatches(query: string, previous: Manga[], home: Manga[]) {
  const text = searchText(query);
  if (text.length < 2) return [];
  const matches = new Map<string, Manga>();
  for (const item of [...previous, ...home]) {
    if (item.source !== 'damconuong' || !item.title || !searchText(item.title).includes(text)) continue;
    matches.set(item.id, item);
    if (matches.size === 6) break;
  }
  return [...matches.values()];
}

export function useMangaSuggestions(keyword: string, options: {
  enabled?: boolean; showMature?: boolean; viewerKey?: string; fmp?: boolean; library?: boolean; client?: QueryClient;
} = {}) {
  const { enabled = true, showMature = false, viewerKey = 'guest', client } = options;
  const fmp = Boolean(options.fmp && showMature);
  const library = Boolean(options.library && showMature);
  const [state, setState] = useState<State>(empty);
  const cache = useRef(new Map<string, { items: Manga[]; expires: number }>());
  const recent = useRef<{ items: Manga[]; expires: number }>();
  const owner = useRef({ viewerKey, showMature, library, fmp });
  const query = keyOf(keyword);

  useEffect(() => {
    const sources = [...publicSources, ...(library ? ['damconuong' as const] : []), ...(fmp ? ['fapmanga' as const] : [])];
    const sameOwner = owner.current.fmp === fmp && owner.current.library === library && owner.current.viewerKey === viewerKey && owner.current.showMature === showMature;
    if (!sameOwner) {
      cache.current.clear();
      recent.current = undefined;
      owner.current = { viewerKey, showMature, library, fmp };
    }
    if (!enabled || query.length < 2) { setState(empty); return; }
    const controller = new AbortController();
    let live = true, failures = 0;
    const results: Manga[][] = sources.map(source => {
      const cached = cache.current.get(`${query}:${source}`);
      if (cached && cached.expires > Date.now()) return cached.items;
      if (source !== 'damconuong' || !client) return [];
      const exact = client.getQueryState<{ items: Manga[] }>(librarySearchOptions(viewerKey, query, 1).queryKey);
      if (exact?.data?.items.length && !exact.isInvalidated && Date.now() - exact.dataUpdatedAt < 60_000) return exact.data.items;
      const home = client.getQueryState<Manga[]>(['private-library', viewerKey, 'preview', '']);
      return instantMatches(query, recent.current && recent.current.expires > Date.now() ? recent.current.items : [],
        home?.data && !home.isInvalidated && Date.now() - home.dataUpdatedAt < 60_000 ? home.data : []);
    });
    const missing = sources.map((source, index) => ({ source, index }))
      .filter(({ source }) => (cache.current.get(`${query}:${source}`)?.expires || 0) <= Date.now());
    let pending = missing.length;
    const publish = () => {
      if (!live) return;
      const merged: Manga[] = [], seen = new Set<string>();
      for (let index = 0; index < Math.max(...results.map(items => items.length)); index++) {
        for (const source of results) {
          const item = source[index];
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id); merged.push(item);
        }
      }
      setState({ items: merged.slice(0, 6), loading: pending > 0,
        failed: failures > 0 && !merged.length, settled: pending === 0 });
    };
    publish();
    const timer = window.setTimeout(() => {
      for (const { source, index } of missing) {
        void (async () => {
          try {
            let items: Manga[];
            let incomplete = false;
            if (source === 'damconuong' && client) {
              const lookup = librarySearchOptions(viewerKey, query, 1, partial => {
                if (!live) return;
                recent.current = { items: partial, expires: Date.now() + 60_000 };
                results[index] = partial;
                publish();
              });
              const cancelUnused = () => {
                // Allow the destination route to subscribe before cancelling a suggestion.
                window.setTimeout(() => {
                  void client.cancelQueries({ queryKey: lookup.queryKey, exact: true, type: 'inactive' });
                }, 100);
              };
              controller.signal.addEventListener('abort', cancelUnused, { once: true });
              try {
                const page = await client.fetchQuery(lookup);
                items = page.items;
                incomplete = page.sourceUnavailable;
              } finally {
                controller.signal.removeEventListener('abort', cancelUnused);
              }
            } else {
              const payload = source === 'fapmanga' ? await mangaApi.fmpCards(query, 1, 6, controller.signal) : source === 'damconuong'
                ? await mangaApi.libraryPreview(query, controller.signal)
                : await mangaApi.searchSuggestions(query, source, { showMature, signal: controller.signal });
              items = (payload?.data?.items || []).map(adaptMangaItem);
            }
            if (!live) return;
            results[index] = items.filter(item => showMature || !isMatureManga(item));
            if (source === 'damconuong') {
              if (!items.length) return;
              recent.current = { items: results[index], expires: Date.now() + 60_000 };
              if (incomplete) return;
            }
            // Cache sources separately: a failed MDX request must not force a
            // successful QQ search to run again when reopening the same query.
            cache.current.set(`${query}:${source}`, { items: results[index], expires: Date.now() + 60_000 });
            while (cache.current.size > 120) cache.current.delete(cache.current.keys().next().value!);
          } catch (error) {
            if (live && source === 'damconuong' && !temporarySearchFailure(error)) {
              results[index] = [];
              recent.current = undefined;
            }
            failures++;
          }
          finally { pending--; publish(); }
        })();
      }
    }, 120);
    return () => { live = false; window.clearTimeout(timer); controller.abort(); };
  }, [query, enabled, showMature, viewerKey, library, fmp, client]);

  return owner.current.fmp === fmp && owner.current.library === library && owner.current.viewerKey === viewerKey ? state : empty;
}
