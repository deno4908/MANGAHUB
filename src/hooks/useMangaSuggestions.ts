import { useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { librarySearchOptions } from '@/lib/librarySearch';
import { mangaApi } from '@/lib/api';
import { adaptMangaItem } from '@/lib/adapters';
import { isMatureManga } from '@/lib/contentFilter';
import type { Manga } from '@/types/manga';

type State = { items: Manga[]; loading: boolean; failed: boolean; settled: boolean };
const empty: State = { items: [], loading: false, failed: false, settled: false };
const keyOf = (text: string) => text.trim().toLocaleLowerCase();
const publicSources = ['uploaded', 'truyenqq', 'mangadex'] as const;

export function useMangaSuggestions(keyword: string, options: {
  enabled?: boolean; showMature?: boolean; viewerKey?: string; library?: boolean; client?: QueryClient;
} = {}) {
  const { enabled = true, showMature = false, viewerKey = 'guest', client } = options;
  const library = Boolean(options.library && showMature);
  const [state, setState] = useState<State>(empty);
  const cache = useRef(new Map<string, { items: Manga[]; expires: number }>());
  const owner = useRef({ viewerKey, showMature, library });
  const query = keyOf(keyword);

  useEffect(() => {
    const sources = library ? [...publicSources, 'damconuong'] as const : publicSources;
    const sameOwner = owner.current.library === library && owner.current.viewerKey === viewerKey && owner.current.showMature === showMature;
    if (!sameOwner) { cache.current.clear(); owner.current = { viewerKey, showMature, library }; }
    if (!enabled || query.length < 2) { setState(empty); return; }
    const controller = new AbortController();
    let live = true, failures = 0;
    const results: Manga[][] = sources.map(source => {
      const cached = cache.current.get(`${query}:${source}`);
      return cached && cached.expires > Date.now() ? cached.items : [];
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
            if (source === 'damconuong' && client) {
              const lookup = librarySearchOptions(viewerKey, query, 1);
              const cancelUnused = () => {
                // Allow the destination route to subscribe before cancelling a suggestion.
                window.setTimeout(() => {
                  void client.cancelQueries({ queryKey: lookup.queryKey, exact: true, type: 'inactive' });
                }, 100);
              };
              controller.signal.addEventListener('abort', cancelUnused, { once: true });
              try {
                items = (await client.fetchQuery(lookup)).items;
              } finally {
                controller.signal.removeEventListener('abort', cancelUnused);
              }
            } else {
              const payload = source === 'damconuong'
                ? await mangaApi.libraryPreview(query, controller.signal)
                : await mangaApi.searchSuggestions(query, source, { showMature, signal: controller.signal });
              items = (payload?.data?.items || []).map(adaptMangaItem);
            }
            if (!live) return;
            results[index] = items.filter(item => showMature || !isMatureManga(item));
            // Cache sources separately: a failed MDX request must not force a
            // successful QQ search to run again when reopening the same query.
            cache.current.set(`${query}:${source}`, { items: results[index], expires: Date.now() + 60_000 });
            while (cache.current.size > 120) cache.current.delete(cache.current.keys().next().value!);
          } catch { failures++; }
          finally { pending--; publish(); }
        })();
      }
    }, 120);
    return () => { live = false; window.clearTimeout(timer); controller.abort(); };
  }, [query, enabled, showMature, viewerKey, library, client]);

  return owner.current.library === library && owner.current.viewerKey === viewerKey ? state : empty;
}
