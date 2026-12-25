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
interface Queue {
  pending: Entry[];
  active: Set<Map<string, Entry>>;
  scheduled: boolean;
}
const queues = new WeakMap<QueryClient, Map<string, Queue>>();

// Let a newly visible row start if just one slow card holds up the stream.
// Never run two full batches together or enqueue a second request for a card.
function enqueue(client: QueryClient, owner: string, book: string, signal: AbortSignal, distance: () => number) {
  let byOwner = queues.get(client);
  if (!byOwner) { byOwner = new Map(); queues.set(client, byOwner); }
  const queue: Queue = byOwner.get(owner) ?? { pending: [], active: new Set(), scheduled: false };
  byOwner.set(owner, queue);
  const { pending, active } = queue;

  function schedule() {
    if (!pending.length && !active.size) { byOwner!.delete(owner); return; }
    if (!pending.length || queue.scheduled || active.size >= 2 || [...active].some(batch => batch.size > 1)) return;
    queue.scheduled = true;
    setTimeout(dispatch, 12);
  }

  async function dispatch() {
    queue.scheduled = false;
    const ranked = pending.splice(0).filter(e => {
      if (e.signal.aborted) e.done(null);
      return !e.signal.aborted;
    }).map(entry => ({ entry, distance: entry.distance() }));
    ranked.sort((a, b) => a.distance - b.distance);
    // Only overlap for on-screen content. Leave lookahead in the queue.
    const count = active.size ? Math.min(12, ranked.filter(r => r.distance === 0).length) : 12;
    const batch = ranked.slice(0, count).map(r => r.entry);
    pending.push(...ranked.slice(count).map(r => r.entry));
    if (!batch.length) {
      if (!active.size) schedule();
      return;
    }
    const waiting = new Map(batch.map(entry => ['dcn-' + entry.book, entry]));
    active.add(waiting);
    const controller = new AbortController();
    const cancel = () => { if (batch.every(e => e.signal.aborted)) controller.abort(); };
    batch.forEach(e => e.signal.addEventListener('abort', cancel));
    try {
      const accept = (row: LibraryMetadata) => {
        const entry = waiting.get(row.id);
        if (!entry) return;
        waiting.delete(row.id);
        if (waiting.size === 1) schedule();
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
      active.delete(waiting);
      schedule();
    }
  }

  return new Promise<Manga | null>(done => {
    pending.push({ book, signal, done, distance });
    schedule();
  });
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
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    const margin = connection?.saveData || connection?.effectiveType?.endsWith('2g')
      ? 320 : Math.min(900, Math.max(320, window.innerHeight));
    const observer = new IntersectionObserver(entries => {
      setNear(entries.some(e => e.isIntersecting));
    }, { rootMargin: `${margin}px 0px` });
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
