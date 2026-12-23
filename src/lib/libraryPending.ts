import { isFmp, libraryId } from '@/lib/fmp';
import { historyTime, type ReadingHistory } from './readingHistory';

// Only unacknowledged writes survive a reload of this tab. Never put DCN
// activity into the public reader store or the public history sync queue.
const key = 'mh:pending-library:v1';
const storageKey = (owner: string) => isFmp(owner) ? key + ':fmp' : key;
const lifetime = 30 * 60_000;

export function pendingLibraryRows(owner: string): ReadingHistory[] {
  if (!owner) return [];
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey(owner)) || 'null');
    if (value?.owner !== owner || !Array.isArray(value.rows)) return [];
    return value.rows.filter((row: ReadingHistory) => row?.manga_slug?.startsWith(isFmp(owner) ? 'fmp-' : 'dcn-') &&
      row.chapter_id?.startsWith(isFmp(owner) ? 'fmp-' : 'dcn-') && historyTime(row) > Date.now() - lifetime);
  } catch { return []; }
}

export function clearPendingLibrary() {
  try { sessionStorage.removeItem(key); sessionStorage.removeItem(key + ':fmp'); } catch { /* Storage can be disabled. */ }
}

function store(owner: string, rows: ReadingHistory[]) {
  try {
    if (!rows.length) return sessionStorage.removeItem(storageKey(owner));
    sessionStorage.setItem(storageKey(owner), JSON.stringify({ owner, rows: rows.slice(0, 12) })); }
  catch { /* The in-memory checkpoint and server write still work. */ }
}

export function rememberLibraryRow(owner: string, row: ReadingHistory) {
  const rows = pendingLibraryRows(owner);
  if (rows.some(r => r.manga_slug === row.manga_slug && historyTime(r) > historyTime(row))) return;
  store(owner, [row, ...rows.filter(r => r.manga_slug !== row.manga_slug)]);
}

export function forgetLibraryRow(owner: string, book: string, stamp?: string) {
  const rows = pendingLibraryRows(owner);
  const keep = rows.filter(r => (book !== '*' && r.manga_slug !== libraryId(book)) ||
    (stamp && stamp !== r.client_read_at));
  if (keep.length !== rows.length) store(owner, keep);
}
