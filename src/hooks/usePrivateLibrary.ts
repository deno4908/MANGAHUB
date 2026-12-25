import { useAdultAdmin, useFmpOwner } from '@/hooks/useFmpOwner';
import { isFmp, libraryBook, libraryId } from '@/lib/fmp';
import { toast } from 'sonner';
import { useEffect, useState } from 'react';
import { queryOptions, useMutation, useMutationState, useQueryClient, useQuery } from '@tanstack/react-query';
import { useUserStore } from '@/store/userStore';
import { useSettingsStore } from '@/store/settingsStore';
import { mangaApi, type LibraryStats, type LibraryDetail } from '@/lib/api';
import { adaptMangaItem } from '@/lib/adapters';
import type { Manga } from '@/types/manga';
import type { QueryClient } from '@tanstack/react-query';
import { historyTime, type ReadingHistory } from '@/lib/readingHistory';
import { forgetLibraryRow, pendingLibraryRows, rememberLibraryRow } from '@/lib/libraryPending';

// Keep in-flight writes isolated by session and never persist private records in
// the public reader store. A navigation can mount History before POST completes.
const pendingProgress = new WeakMap<QueryClient, Map<string, Set<Promise<void>>>>();

async function waitForProgress(client: QueryClient, owner: string) {
  const writes = pendingProgress.get(client)?.get(owner);
  if (writes?.size) await Promise.allSettled([...writes]);
}

export function useLibraryHistory(owner: string, book = '') {
  const client = useQueryClient();
  const prefix = ['private-library', owner, 'history'];
  return useQuery<ReadingHistory[]>({
    queryKey: [...prefix, book],
    placeholderData: () => {
      if (!owner) return undefined;
      const cached = book ? client.getQueryData<ReadingHistory[]>([...prefix, '']) || []
        : client.getQueriesData<ReadingHistory[]>({ queryKey: prefix }).flatMap(([, rows]) => rows || []);
      const rows = mergeHistory(cached, pendingLibraryRows(owner), book);
      return rows.length ? rows : undefined;
    },
    queryFn: async ({ signal }) => {
      const started = Date.now();
      const rows = isFmp(owner) ? await mangaApi.libraryHistory(book, signal, owner) : await mangaApi.libraryHistory(book, signal);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      // A write can finish while this GET is still returning an older list.
      const fresh = client.getQueriesData<ReadingHistory[]>({ queryKey: prefix,
        predicate: q => !!q.queryKey[3] && q.state.dataUpdatedAt >= started,
      }).flatMap(([, records]) => records || []);
      return mergeHistory(rows, [...fresh, ...pendingLibraryRows(owner)], book);
    },
    enabled: !!owner, staleTime: 15_000, retry: 1, retryDelay: 500,
  });
}

function mergeHistory(rows: ReadingHistory[], pending: ReadingHistory[], book: string) {
  const latest = new Map<string, ReadingHistory>();
  for (const row of [...rows, ...pending]) {
    if (book && row.manga_slug !== libraryId(book)) continue;
    if (!latest.has(row.manga_slug) || historyTime(row) > historyTime(latest.get(row.manga_slug))) {
      latest.set(row.manga_slug, row);
    }
  }
  return [...latest.values()].sort((a, b) => historyTime(b) - historyTime(a));
}

export function saveLibraryProgress(client: QueryClient, owner: string, row: ReadingHistory, keepalive: boolean, recovering = false) {
  const book = libraryBook(row.manga_slug);
  if (!canEditLibrary(owner) || isFmp(owner) !== isFmp(book)) return;
  const prefix = ['private-library', owner, 'history'];
  const previous = client.getQueryData<ReadingHistory[]>([...prefix, book])?.[0];
  if (historyTime(previous) > historyTime(row)) {
    forgetLibraryRow(owner, book, row.client_read_at);
    return;
  }
  if (!recovering) rememberLibraryRow(owner, row);
  const update = (value: ReadingHistory) => (rows: ReadingHistory[] = []) => {
    const previous = rows.find(r => r.manga_slug === value.manga_slug);
    if (previous?.client_read_at !== row.client_read_at && historyTime(previous) > historyTime(value)) return rows;
    return [value, ...rows.filter(r => r.manga_slug !== value.manga_slug)];
  };
  // Never cancel the initial full list or replace it with just one book.
  void client.cancelQueries({ queryKey: [...prefix, book], exact: true });
  client.setQueryData([...prefix, book], update(row));
  client.setQueriesData<ReadingHistory[]>({ queryKey: [...prefix, ''], exact: true },
    rows => rows && update(row)(rows));
  const write = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!canEditLibrary(owner)) return;
      const current = () => client.getQueryData<ReadingHistory[]>([...prefix, book])?.[0]?.client_read_at === row.client_read_at;
      if (!current()) return;
      try {
        const saved = await mangaApi.saveLibraryProgress(row, keepalive);
        forgetLibraryRow(owner, book, row.client_read_at);
        if (current()) client.setQueriesData<ReadingHistory[]>({ queryKey: prefix,
          predicate: q => q.queryKey[3] === book || q.queryKey[3] === '' }, rows => rows && update(saved)(rows));
        return;
      } catch (error) {
        const status = (error as {status?: number})?.status;
        if (status && [400, 403, 404, 422].includes(status)) {
          forgetLibraryRow(owner, book, row.client_read_at);
          if (current()) toast.error('Chưa đồng bộ được tiến trình đọc.');
          return;
        }
        if (recovering) return;
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 900));
        else if (current()) toast.error('Chưa đồng bộ được tiến trình đọc.');
      }
    }
  };
  const sessions = pendingProgress.get(client) ?? new Map<string, Set<Promise<void>>>();
  pendingProgress.set(client, sessions);
  const writes = sessions.get(owner) ?? new Set<Promise<void>>();
  sessions.set(owner, writes);
  const task = write().finally(() => {
    writes.delete(task);
    if (!writes.size) sessions.delete(owner);
  });
  writes.add(task);
}

export function recoverLibraryProgress(client: QueryClient, owner: string) {
  if (!owner || pendingProgress.get(client)?.get(owner)?.size) return;
  for (const row of pendingLibraryRows(owner)) saveLibraryProgress(client, owner, row, false, true);
}

export async function removeLibraryHistory(client: QueryClient, owner: string, book: string) {
  if (!owner) return;
  const key = ['private-library', owner, 'history'];
  await waitForProgress(client, owner);
  if (!canEditLibrary(owner)) return;
  await client.cancelQueries({ queryKey: key });
  if (isFmp(owner)) await mangaApi.clearLibraryHistory(book, owner);
  else await mangaApi.clearLibraryHistory(book);
  forgetLibraryRow(owner, book);
  client.setQueriesData<ReadingHistory[]>({ queryKey: key }, rows => book === '*' ? [] :
    rows?.filter(row => row.manga_slug !== libraryId(book)));
}

export function useLibraryOwner(): string {
  return useAdultAdmin();
}

export const libraryPath = (id: string) => (id.startsWith('fmp-') ? '/manga/fmp--' : '/manga/dcn--') + encodeURIComponent(id.slice(4));
export const libraryChapterPath = (book: string, token: string) =>
  (isFmp(book) ? '/chapter/fmp--' + book.slice(4) : '/chapter/dcn--' + encodeURIComponent(book)) + '.' + encodeURIComponent(token);

export function libraryChapterOptions(owner: string, token: string) {
  return queryOptions({
    queryKey: ['private-library', owner, 'chapter', token],
    queryFn: ({ signal }) => mangaApi.libraryChapter(token, signal),
    staleTime: query => query.state.data?.pages.length ? 600_000 : 0,
    retry: false,
  });
}

export function libraryDetailOptions(owner: string, book: string) {
  return {
    queryKey: ['private-library', owner, 'detail', book],
    queryFn: ({ signal }: { signal: AbortSignal }) => mangaApi.libraryDetail(book, signal),
    enabled: Boolean(owner && book), staleTime: 180_000, retry: false,
  };
}

export function applyLibraryStats(client: QueryClient, owner: string, book: string, stats: LibraryStats) {
  if (!canEditLibrary(owner)) return;
  client.setQueryData<LibraryDetail>(libraryDetailOptions(owner, book).queryKey,
    old => old && { ...old, ...stats });
  client.setQueryData(['private-library', owner, 'stats', book], stats);
}

export function useLibraryPreview(keyword = '', enabled = true) {
  const owner = useLibraryOwner();
  useEffect(() => {
    // Only warm the private cover connection during an authorized Home load.
    // No image or identifying book URL is sent in this hint.
    if (!owner || !enabled || keyword || document.hidden) return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (connection?.saveData || connection?.effectiveType?.includes('2g')) return;
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = 'https://zs.wtcdn.xyz';
    document.head.append(link);
    return () => link.remove();
  }, [owner, enabled, keyword]);
  const result = useQuery<Manga[]>({
    queryKey: ['private-library', owner, 'preview', keyword],
    queryFn: async ({ signal }) => {
      const payload = await mangaApi.libraryPreview(keyword, signal);
      return payload.data.items.map(adaptMangaItem);
    },
    enabled: Boolean(owner && enabled), staleTime: 60_000, gcTime: keyword ? 120_000 : 15 * 60_000, retry: false,
    refetchOnWindowFocus: true, refetchInterval: owner && enabled && !keyword ? 60_000 : false,
  });
  return owner && enabled ? result.data : undefined;
}

type ChoiceChange = Parameters<typeof mangaApi.setLibraryPreference>[0];

export function libraryPreferenceOptions(owner: string) {
  return queryOptions({
    queryKey: ['private-library', owner, 'preferences'],
    staleTime: 60_000,
    queryFn: ({ signal }) => isFmp(owner) ? mangaApi.libraryPreferences(signal, owner) : mangaApi.libraryPreferences(signal),
  });
}

export function canEditLibrary(owner: string) {
  const state = useUserStore.getState();
  const settings = useSettingsStore.getState();
  const viewer = state.user?.id;
  return !!viewer && state.isLoggedIn && state.user?.role === 'admin' &&
    (owner === viewer || owner === 'fmp:' + viewer) &&
    settings.loaded && settings.matureViewer === viewer && settings.settings.privacy.showMatureContent;
}

export function useLibraryPreferences(enabled = true, fmp = false) {
  const dcnOwner = useLibraryOwner();
  const fmpOwner = useFmpOwner();
  const owner = fmp ? fmpOwner : dcnOwner;
  const client = useQueryClient();
  const options = libraryPreferenceOptions(owner);
  const queryKey = options.queryKey;
  const query = useQuery({ ...options, enabled: !!owner && enabled, retry: 1 });
  // Overlay the user's edits on the last confirmed list, including edits
  // queued on another screen. Failed mutations drop out independently.
  const pending = useMutationState({
    filters: { mutationKey: ['private-library'], status: 'pending',
      predicate: m => m.options.mutationKey?.[2] === 'preferences' },
    select: m => ({ owner: m.options.mutationKey?.[1], change: m.state.variables as ChoiceChange }),
  });
  const mutation = useMutation({
    mutationKey: queryKey,
    scope: { id: 'library-preferences-' + owner },
    mutationFn: (choice: ChoiceChange) => {
      if (!canEditLibrary(owner)) throw new Error('Account changed');
      return mangaApi.setLibraryPreference(choice);
    },
    onSuccess: async (data, choice) => {
      await client.cancelQueries({ queryKey, exact: true });
      if (!canEditLibrary(owner)) return;
      client.setQueryData(queryKey, data);
      if (choice.kind === 'follow') void client.invalidateQueries({ queryKey: ['private-library', owner, 'updates'] });
    },
    onError: () => { if (canEditLibrary(owner)) toast.error('Chưa lưu được thay đổi. Vui lòng thử lại.'); },
  });
  let data = owner ? query.data : undefined;
  for (const edit of pending) {
    if (!data) break;
    if (edit.owner !== owner) continue;
    const { kind, active, ...choice } = edit.change;
    const list = data[kind].filter(item => item.book !== choice.book);
    if (active) list.unshift(choice);
    data = { ...data, [kind]: list };
  }
  return { data, query, mutation };
}

export function useLibraryList(kind: 'follow' | 'bookmark') {
  const { data, query, mutation } = useLibraryPreferences();
  const fmp = useLibraryPreferences(true, true);
  const items = [...(data?.[kind] || []), ...(fmp.data?.[kind] || [])].map(choice => ({
    privateBook: choice.book, manga_slug: libraryId(choice.book), manga_title: choice.title, manga_thumb: choice.cover,
  }));
  const remove = (book: string) => (isFmp(book) ? fmp.mutation : mutation).mutate({ kind, book, title: '', cover: '', active: false });
  return { items, remove, loading: query.isLoading || fmp.query.isLoading };
}

function useAlerts(owner: string, deferInitialCheck: boolean) {
  const active = useSettingsStore(s => s.settings.notifications.newChapter);
  const client = useQueryClient();
  const key = ['private-library', owner, 'updates'];
  const enabled = Boolean(owner && active);
  // Checking followed series can start three source lookups. Give Home and
  // Browse the first source slots, unless the user opens notifications.
  const [readyOwner, setReadyOwner] = useState('');
  const waiting = enabled && deferInitialCheck && readyOwner !== owner;
  useEffect(() => {
    if (!enabled) { setReadyOwner(''); return; }
    if (!waiting) { setReadyOwner(owner); return; }
    const timer = setTimeout(() => setReadyOwner(owner), 1000);
    return () => clearTimeout(timer);
  }, [enabled, owner, waiting]);
  const updates = useQuery({
    queryKey: key, queryFn: ({ signal }) => isFmp(owner) ? mangaApi.libraryUpdates(signal, owner) : mangaApi.libraryUpdates(signal),
    enabled: enabled && !waiting, staleTime: isFmp(owner) ? 25_000 : 60_000, refetchInterval: enabled ? (isFmp(owner) ? 30_000 : 60_000) : false, retry: false,
  });
  const edit = useMutation({
    scope: { id: 'library-alerts-' + owner },
    mutationFn: (change: Parameters<typeof mangaApi.editLibraryUpdates>[0]) => mangaApi.editLibraryUpdates(change, owner),
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: data => client.setQueryData(key, data),
    onError: () => toast.error('Chưa cập nhật được thông báo.'),
  });
  return { edit, extra: enabled ? updates.data || [] : [] };
}

export function useLibraryNotifications(deferInitialCheck = false, enabled = true) {
  const store = useUserStore();
  const dcnOwner = useLibraryOwner();
  const fmpOwner = useFmpOwner();
  const dcn = useAlerts(enabled ? dcnOwner : '', deferInitialCheck);
  const fmp = useAlerts(enabled ? fmpOwner : '', deferInitialCheck);
  const extra = [...dcn.extra, ...fmp.extra];
  return {
    notifications: !enabled ? [] : extra.length ? [...extra, ...store.notifications].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)) : store.notifications,
    markNotificationRead: (id: string) => {
      if (!enabled) return;
      if (isFmp(id)) fmp.edit.mutate({ id, op: 'read' });
      else if (id.startsWith('dcn:')) dcn.edit.mutate({ id, op: 'read' });
      else store.markNotificationRead(id);
    },
    markAllNotificationsRead: () => {
      if (!enabled) return;
      for (const { extra, edit } of [dcn, fmp]) if (extra.some(n => !n.read)) edit.mutate({ id: '*', op: 'read' });
      store.markAllNotificationsRead();
    },
    deletePrivate: (id: string) => Promise.all([dcn, fmp].filter(group => group.extra.some(n => id === '*' || n.id === id))
      .map(group => group.edit.mutateAsync({ id, op: 'delete' }))),
  };
}
