import { historyTime, type ReadingHistory } from './readingHistory';

// Only unacknowledged writes survive a reload of this tab. Never put DCN
// activity into the public reader store or the public history sync queue.
const key = 'mh:pending-library:v1';
const lifetime = 30 * 60_000;

export function pendingLibraryRows(owner: string): ReadingHistory[] {
  if (!owner) return [];
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (value?.owner !== owner || !Array.isArray(value.rows)) return [];
    return value.rows.filter((row: ReadingHistory) => row?.manga_slug?.startsWith('dcn-') &&
      row.chapter_id?.startsWith('dcn-') && historyTime(row) > Date.now() - lifetime);
  } catch { return []; }
}

export function clearPendingLibrary() {
  try { sessionStorage.removeItem(key); } catch { /* Storage can be disabled. */ }
}

function store(owner: string, rows: ReadingHistory[]) {
  if (!rows.length) return clearPendingLibrary();
  try { sessionStorage.setItem(key, JSON.stringify({ owner, rows: rows.slice(0, 12) })); }
  catch { /* The in-memory checkpoint and server write still work. */ }
}

export function rememberLibraryRow(owner: string, row: ReadingHistory) {
  const rows = pendingLibraryRows(owner);
  if (rows.some(r => r.manga_slug === row.manga_slug && historyTime(r) > historyTime(row))) return;
  store(owner, [row, ...rows.filter(r => r.manga_slug !== row.manga_slug)]);
}

export function forgetLibraryRow(owner: string, book: string, stamp?: string) {
  const rows = pendingLibraryRows(owner);
  const keep = rows.filter(r => (book !== '*' && r.manga_slug !== 'dcn-' + book) ||
    (stamp && stamp !== r.client_read_at));
  if (keep.length !== rows.length) store(owner, keep);
}
