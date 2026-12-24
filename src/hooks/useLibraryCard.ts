import { libraryBook } from '@/lib/fmp';
import { canEditLibrary, libraryDetailOptions } from './usePrivateLibrary';
import { useEffect, useRef, useState } from 'react';
import { skipToken, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { mangaApi, type LibraryDetail, type LibraryMetadata } from '@/lib/api';
import { adaptMangaItem } from '@/lib/adapters';
import type { Manga } from '@/types/manga';

interface Entry {
  book: string;
  signal: AbortSignal;
  done: (item: Manga | null) => void;
  distance: () => number;
}
const queues = new WeakMap<QueryClient, Map<string, Entry[]>>();

// Only enrich cards close to the viewport. One batch at a time leaves slots
// free on the origin for detail navigation and reader requests.
function enqueue(client: QueryClient, owner: string, book: string, signal: AbortSignal, distance: () => number) {
  let byOwner = queues.get(client);
  if (!byOwner) { byOwner = new Map(); queues.set(client, byOwner); }
  const pending = byOwner.get(owner) || [];
  if (!byOwner.has(owner)) {
    byOwner.set(owner, pending);
    setTimeout(async () => {
      while (pending.length) {
        // The lookahead margin can contain a whole row above the viewport.
        // Recheck once at dispatch, including after a fast scroll or a jump.
        const ranked = pending.splice(0).filter(e => {
          if (e.signal.aborted) e.done(null);
          return !e.signal.aborted;
        }).map(entry => ({ entry, distance: entry.distance() }));
        ranked.sort((a, b) => a.distance - b.distance);
        const batch = ranked.slice(0, 12).map(r => r.entry);
        pending.push(...ranked.slice(12).map(r => r.entry));
        if (!batch.length) continue;
        const controller = new AbortController();
        const cancel = () => { if (batch.every(e => e.signal.aborted)) controller.abort(); };
        batch.forEach(e => e.signal.addEventListener('abort', cancel));
        try {
          const waiting = new Map(batch.map(entry => ['dcn-' + entry.book, entry]));
          const accept = (row: LibraryMetadata) => {
            const entry = waiting.get(row.id);
            if (!entry) return;
            waiting.delete(row.id);
            const detail = row.detail;
            if (detail && detail.id === row.id && detail.chapters?.length && detail.ttl > 0 &&
                !entry.signal.aborted && canEditLibrary(owner)) {
              const key = libraryDetailOptions(owner, entry.book).queryKey;
              const state = client.getQueryState(key);
              if (!state?.data && !state?.isInvalidated && state?.fetchStatus !== 'fetching') {
                client.setQueryData(key, detail, {
                  updatedAt: Date.now() - Math.max(0, 180 - detail.ttl) * 1000,
                });
              }
            }
            entry.done(adaptMangaItem({ ...row, source: 'damconuong', slug: row.id }));
          };
          const rows = await mangaApi.libraryMetadata(batch.map(e => e.book), controller.signal, accept);
          rows.forEach(accept);
          waiting.forEach(e => e.done(null));
        } catch {
          batch.forEach(e => e.done(null));
        } finally {
          batch.forEach(e => e.signal.removeEventListener('abort', cancel));
        }
      }
      byOwner.delete(owner);
    }, 12);
  }
  return new Promise<Manga | null>(done => pending.push({ book, signal, done, distance }));
}

export function useLibraryCard(owner: string, manga: Manga) {
  const client = useQueryClient();
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const book = libraryBook(manga.id);
  const fmp = manga.source === 'fapmanga';
  const enoughTags = manga.genres.length >= 2 || (!!manga.libraryCardTags?.length &&
    new Set([...manga.genres, ...manga.libraryCardTags]).size >= 2);
  const needsTags = !fmp && !manga.libraryTagsResolved && !enoughTags;
  const detail = owner && (needsTags || (fmp && !manga.genres.length))
    ? client.getQueryState<LibraryDetail>(['private-library', owner, 'detail', book]) : undefined;
  const known = detail?.data && !detail.isInvalidated && Date.now() - detail.dataUpdatedAt < 180_000
    ? detail.data : undefined;
  const { data } = useQuery({
    queryKey: ['private-library', owner, 'card', book],
    enabled: Boolean(owner && book && near && needsTags),
    queryFn: ({ signal }) => enqueue(client, owner, book, signal, () => {
      const rect = ref.current?.getBoundingClientRect();
      return rect ? Math.max(0, -rect.bottom, rect.top - window.innerHeight) : Infinity;
    }),
    initialData: () => {
      if (!owner || fmp) return;
      if (!needsTags) return manga;
      if (known) return adaptMangaItem({ ...known, source: 'damconuong', id: manga.id, slug: manga.id });
    },
    initialDataUpdatedAt: known ? detail?.dataUpdatedAt : undefined,
    staleTime: query => query.state.data ? 60 * 60_000 : 30_000,
    gcTime: 20 * 60_000, retry: false,
  });
  const observe = Boolean(owner && book && needsTags && !data);
  useEffect(() => {
    if (!observe || !ref.current) return;
    if (!window.IntersectionObserver) { setNear(true); return; }
    const observer = new IntersectionObserver(entries => {
      setNear(entries.some(e => e.isIntersecting));
    }, { rootMargin: '320px 0px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [observe, owner, book]);
  const { data: stats } = useQuery<import('@/lib/api').LibraryStats>({
    queryKey: ['private-library', owner, 'stats', book],
    queryFn: skipToken, gcTime:180_000,
  });
  const card = fmp && known?.category?.length
    ? { ...manga, genres: known.category.map(tag => tag.name), libraryCardTags: [] }
    : data && needsTags
    ? { ...manga, libraryCardTags: data.libraryCardTags?.length ? data.libraryCardTags : manga.libraryCardTags,
        genres: data.genres.length ? data.genres : manga.genres,
        tags: data.tags.length ? data.tags : manga.tags, author: data.author, status: data.status,
        chapters: manga.chapters[0]?.uploadDate ? manga.chapters : data.chapters }
    : manga;
  return { ref, card: stats ? { ...card, rating:stats.rating_average, ratingCount:stats.rating_count, views:stats.views } : card };
}
