// Source-specific keys cannot collide with a DCN slug or a MangaDex UUID.
// The API's order is a dense reading position, even when chapter numbers skip.
export function fmpChapterNumber(label: string): number {
  const match = /^(?:chap(?:ter)?|chương|ch\.?)?\s*(\d+(?:[.,]\d+)?)$/iu.exec(label.trim());
  return match ? Number(match[1].replace(',', '.')) : -1;
}

export const isFmp = (key?: string) => !!key?.startsWith('fmp:');
export const libraryBook = (id: string) => id.startsWith('fmp-') ? 'fmp:' + id.slice(4) : id.slice(4);
export const libraryId = (book: string) => isFmp(book) ? 'fmp-' + book.slice(4) : 'dcn-' + book;
export const privateSource = (source?: string) => source === 'fapmanga' || source === 'damconuong';
export const libraryBase = (key: string) => isFmp(key) || key.startsWith('fmp-ch-') ? '/api/fmp' : '/api/admin/library';
