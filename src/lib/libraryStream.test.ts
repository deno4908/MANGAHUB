import { expect, it, vi } from 'vitest';
import { readLibrarySuggestions } from './libraryStream';

const headers = { 'content-type': 'application/x-ndjson' };
const one = { source: 'damconuong', id: 'dcn-1', name: 'Đường về' };
const two = { source: 'damconuong', id: 'dcn-2', name: 'Hai' };
const page = { data: { items: [one, two], params: { pagination: { totalItems: 2 } } } };

it('decodes split Vietnamese text, publishes early and restores rank before caching', async () => {
  const accept = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const body = [JSON.stringify({ rank: 1, item: two }), JSON.stringify({ rank: 0, item: one }), JSON.stringify(page)].join('\n');
      for (const byte of new TextEncoder().encode(body)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const result = await readLibrarySuggestions(new Response(stream, { headers }), new AbortController().signal, accept);
  expect(accept.mock.calls).toEqual([[[two]], [[one, two]]]);
  expect(result).toEqual(page);
});

it('does not cache an interrupted stream as a complete search page', async () => {
  const response = new Response(JSON.stringify({ rank: 0, item: one }), { headers });
  await expect(readLibrarySuggestions(response, new AbortController().signal, vi.fn())).rejects.toThrow(/Incomplete/);
});

it('accepts normal JSON from an older server without a second request', async () => {
  const accept = vi.fn();
  const response = new Response(JSON.stringify(page));
  expect(await readLibrarySuggestions(response, new AbortController().signal, accept)).toEqual(page);
  expect(accept).not.toHaveBeenCalled();
});
