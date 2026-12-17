import { toast } from 'sonner';
import { useEffect } from 'react';
import { useMutation, useQueryClient, useQuery } from '@tanstack/react-query';
import { useUserStore } from '@/store/userStore';
import { useSettingsStore } from '@/store/settingsStore';
import { mangaApi, type LibraryStats, type LibraryDetail } from '@/lib/api';
import { adaptMangaItem } from '@/lib/adapters';
import type { Manga } from '@/types/manga';
import type { QueryClient } from '@tanstack/react-query';
import { historyTime, type ReadingHistory } from '@/lib/readingHistory';

// Keep in-flight writes isolated by session and never persist private records in
// the public reader store. A navigation can mount History before POST completes.
const pendingProgress = new WeakMap<QueryClient, Map<string, Set<Promise<void>>>>();

async function waitForProgress(client: QueryClient, owner: string) {
  const writes = pendingProgress.get(client)?.get(owner);
  if (writes?.size) await Promise.allSettled([...writes]);
}

export function useLibraryHistory(owner: string, book = '') {
  const client = useQueryClient();
  return useQuery({
    queryKey: ['private-library', owner, 'history', book],
    queryFn: async ({ signal }) => {
      await waitForProgress(client, owner);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      return mangaApi.libraryHistory(book, signal);
    },
    enabled: !!owner, staleTime: 15_000, retry: 1, retryDelay: 500,
  });
}

export function saveLibraryProgress(client: QueryClient, owner: string, row: ReadingHistory, keepalive: boolean) {
  const book = row.manga_slug.slice(4);
  const prefix = ['private-library', owner, 'history'];
  const update = (value: ReadingHistory) => (rows: ReadingHistory[] = []) => {
    const previous = rows.find(r => r.manga_slug === value.manga_slug);
    if (historyTime(previous) > historyTime(value)) return rows;
    return [value, ...rows.filter(r => r.manga_slug !== value.manga_slug)];
  };
  void client.cancelQueries({ queryKey: prefix, predicate: q => q.queryKey[3] === book || q.queryKey[3] === '' });
  client.setQueryData([...prefix, book], update(row));
  client.setQueriesData<ReadingHistory[]>({ queryKey: [...prefix, ''], exact: true }, update(row));
  const write = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const state = useUserStore.getState();
      if (state.user?.id !== owner || state.user.role !== 'admin' || !state.isLoggedIn) return;
      const current = () => client.getQueryData<ReadingHistory[]>([...prefix, book])?.[0]?.client_read_at === row.client_read_at;
      if (!current()) return;
      try {
        const saved = await mangaApi.saveLibraryProgress(row, keepalive);
        if (current()) client.setQueriesData<ReadingHistory[]>({ queryKey: prefix,
          predicate: q => q.queryKey[3] === book || q.queryKey[3] === '' }, update(saved));
        return;
      } catch {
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

export async function removeLibraryHistory(client: QueryClient, owner: string, book: string) {
  if (!owner) return;
  const key = ['private-library', owner, 'history'];
  await waitForProgress(client, owner);
  if (useUserStore.getState().user?.id !== owner) return;
  await client.cancelQueries({ queryKey: key });
  await mangaApi.clearLibraryHistory(book);
  client.setQueriesData<ReadingHistory[]>({ queryKey: key }, rows => book === '*' ? [] :
    rows?.filter(row => row.manga_slug !== 'dcn-' + book));
}

export function useLibraryOwner(): string {
  const mature = useSettingsStore(s => s.settings.privacy.showMatureContent);
  const admin = useUserStore(s => s.isLoggedIn && s.hasCheckedSession && !s.isRestoringSession
    && s.user?.role === 'admin' ? s.user.id : '');
  return mature ? admin : '';
}

export const libraryPath = (id: string) => '/manga/dcn--' + encodeURIComponent(id.slice(4));
export const libraryChapterPath = (book: string, token: string) =>
  '/chapter/dcn--' + encodeURIComponent(book) + '.' + encodeURIComponent(token);

export function libraryDetailOptions(owner: string, book: string) {
  return {
    queryKey: ['private-library', owner, 'detail', book],
    queryFn: ({ signal }: { signal: AbortSignal }) => mangaApi.libraryDetail(book, signal),
    enabled: Boolean(owner && book), staleTime: 180_000, retry: false,
  };
}

export function applyLibraryStats(client: QueryClient, owner: string, book: string, stats: LibraryStats) {
  const state = useUserStore.getState();
  if (!state.isLoggedIn || state.user?.id !== owner || state.user.role !== 'admin') return;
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
    enabled: Boolean(owner && enabled), staleTime: 60_000, gcTime: 120_000, retry: false,
    refetchOnWindowFocus: true, refetchInterval: owner && enabled && !keyword ? 60_000 : false,
  });
  return owner && enabled ? result.data : undefined;
}

export function useLibraryPreferences(enabled = true) {
  const owner = useLibraryOwner();
  const client = useQueryClient();
  const queryKey = ['private-library', owner, 'preferences'];
  const query = useQuery({
    queryKey, enabled: !!owner && enabled, staleTime: 60_000, retry: 1,
    queryFn: ({ signal }) => mangaApi.libraryPreferences(signal),
  });
  const mutation = useMutation({
    scope: { id: 'library-preferences-' + owner },
    mutationFn: mangaApi.setLibraryPreference,
    onSuccess: (data, choice) => {
      client.setQueryData(queryKey, data);
      if (choice.kind === 'follow') void client.invalidateQueries({ queryKey: ['private-library', owner, 'updates'] });
    },
    onError: () => toast.error('Chưa lưu được thay đổi. Vui lòng thử lại.'),
  });
  return { data: owner ? query.data : undefined, query, mutation };
}

export function useLibraryList(kind: 'follow' | 'bookmark') {
  const { data, query, mutation } = useLibraryPreferences();
  const items = (data?.[kind] || []).map(choice => ({
    privateBook: choice.book, manga_slug: 'dcn-' + choice.book, manga_title: choice.title, manga_thumb: choice.cover,
  }));
  const remove = (book: string) => mutation.mutate({ kind, book, title: '', cover: '', active: false });
  return { items, remove, loading: query.isLoading };
}

export function useLibraryNotifications() {
  const owner = useLibraryOwner();
  const active = useSettingsStore(s => s.settings.notifications.newChapter);
  const client = useQueryClient();
  const store = useUserStore();
  const key = ['private-library', owner, 'updates'];
  const enabled = Boolean(owner && active);
  const updates = useQuery({
    queryKey: key, queryFn: ({ signal }) => mangaApi.libraryUpdates(signal),
    enabled, staleTime: 60_000, refetchInterval: enabled ? 60_000 : false, retry: false,
  });
  const edit = useMutation({
    scope: { id: 'library-alerts-' + owner },
    mutationFn: mangaApi.editLibraryUpdates,
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: data => client.setQueryData(key, data),
    onError: () => toast.error('Chưa cập nhật được thông báo.'),
  });
  const extra = enabled ? updates.data || [] : [];
  return {
    notifications: extra.length ? [...extra, ...store.notifications].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)) : store.notifications,
    markNotificationRead: (id: string) => {
      if (id.startsWith('dcn:')) edit.mutate({ id, op: 'read' });
      else store.markNotificationRead(id);
    },
    markAllNotificationsRead: () => {
      if (extra.some(n => !n.read)) edit.mutate({ id: '*', op: 'read' });
      store.markAllNotificationsRead();
    },
    deletePrivate: (id: string) => extra.length ? edit.mutateAsync({ id, op: 'delete' }) : Promise.resolve(),
  };
}
