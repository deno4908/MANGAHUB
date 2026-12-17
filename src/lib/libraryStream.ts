// One request can deliver a number of small records before the final result.
// The decoder must retain half-read UTF-8 characters between network chunks.
export async function readLibraryLines<T>(response: Response, signal: AbortSignal, accept: (value: T) => void) {
  const parse = (line: string) => {
    if (!signal.aborted && line.trim()) accept(JSON.parse(line));
  };
  const reader = response.body?.getReader();
  if (!reader) {
    (await response.text()).split('\n').forEach(parse);
    return;
  }
  const stop = () => { void reader.cancel().catch(() => {}); };
  const timer = setTimeout(stop, 12_000);
  const decode = new TextDecoder();
  let buffer = '';
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) { stop(); return; }
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (buffer + decode.decode(value, { stream: true })).split('\n');
      buffer = lines.pop() || '';
      lines.forEach(parse);
    }
    parse(buffer + decode.decode());
  } catch (error) {
    stop();
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    reader.releaseLock();
  }
}

type Suggestion = { source: 'damconuong'; id: string; slug: string; name: string; cover_url: string };
type SearchPage = { data: { items: Suggestion[]; params: { pagination: { totalItems: number } } } };

export async function readLibrarySuggestions(response: Response, signal: AbortSignal,
  onItems: (items: Suggestion[]) => void) {
  if (!response.headers.get('content-type')?.includes('application/x-ndjson')) return response.json();
  const matches: Suggestion[] = [];
  let page: SearchPage | undefined;
  await readLibraryLines<SearchPage | { rank: number; item: Suggestion }>(response, signal, row => {
    if ('data' in row) {
      page = row;
    } else if (Number.isInteger(row.rank) && row.rank >= 0 && row.rank < 6 && row.item?.source === 'damconuong') {
      matches[row.rank] = row.item;
      onItems(matches.filter(Boolean));
    }
  });
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  // Never cache a partial dropdown as a page in the full search screen.
  if (!Array.isArray(page?.data?.items) || !page.data.params?.pagination) throw new Error('Incomplete search response');
  return page;
}
