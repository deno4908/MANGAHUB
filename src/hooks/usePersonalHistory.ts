import { useMemo } from 'react';
import { useHistory } from './useApi';
import { libraryChapterPath, useLibraryHistory, useLibraryOwner } from './usePrivateLibrary';
import { historyTime, type ReadingHistory } from '@/lib/readingHistory';
import { getSavedMangaDetailPath } from '@/lib/savedManga';

export function historyLink(item: ReadingHistory & { privateBook?: string }) {
  return item.privateBook ? libraryChapterPath(item.privateBook, item.chapter_id) : getSavedMangaDetailPath(item);
}

// Only personal screens use this union. Keep public profiles, stats and API
// enrichment separate so private identifiers never reach a public endpoint.
export function usePersonalHistory() {
  const { data: publicHistory, isLoading } = useHistory();
  const owner = useLibraryOwner();
  const library = useLibraryHistory(owner);
  const history = useMemo(() => {
    const rows = publicHistory || [];
    if (!owner || !library.data?.length) return rows;
    const personal = library.data.map(row => ({ ...row, privateBook:row.manga_slug.slice(4), last_read_at:row.read_at }));
    return [...rows, ...personal].sort((a,b) => historyTime(b) - historyTime(a));
  }, [owner, publicHistory, library.data]);
  return { history, owner, isLoading, library, publicHistory };
}
