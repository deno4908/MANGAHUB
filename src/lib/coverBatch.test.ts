import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { coverBatchKey, deliverCovers, type CoverJob } from './coverBatch';
import { imageHeaderWait } from './imageTiming';

const qq = 'q:test-comic-123';
const id = 'b1111111-1111-4111-8111-111111111111';
const md = 'm:' + id + '/' + id + '.jpg.256.jpg';
const single = vi.fn(async () => new Response('individual'));
const send = vi.fn();
function group(keys: string[], controller = new AbortController()) {
  const jobs: CoverJob[] = [];
  const results = keys.map((key, i) => new Promise<Response>((resolve, reject) => jobs.push({
    key, signal: (i === 0 ? controller : new AbortController()).signal, priority: 'high', reject,
    resolve: response => resolve(response ?? single()),
  })));
  void deliverCovers(jobs, 'Bearer fixture');
  return results;
}
const packet = (parts: string, data: BodyInit) => new Response(data, {
  headers: { 'Content-Type': 'application/octet-stream', 'X-Cover-Parts': parts },
});

let now = 100_000;
beforeEach(() => {
  now += 120_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubGlobal('fetch', send.mockReset());
  single.mockClear();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('matches only canonical QQ and MangaDex cards', () => {
  const a = 'https://api.mangahub.art/api/manga/truyenqq/cover/test-comic-123?size=256';
  const b = 'https://api.mangahub.art/api/images/img?url=' +
    encodeURIComponent('https://uploads.mangadex.org/covers/' + md.slice(2));
  expect(coverBatchKey(new URL(a))).toBe(qq);
  expect(coverBatchKey(new URL(b))).toBe(md);
  for (const url of [a + '&retry=1', b + '&foo=bar', a.replace('256','512'), b.replace('256','512'),
    b.replace('uploads.mangadex.org', 'other.example'), a.replace('cover/', 'image/'), b.replace('covers','data')]) {
    expect(coverBatchKey(new URL(url))).toBeUndefined();
  }
});

it('streams a mixed group in order, releases hits before the end and starts a miss at headers', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  send.mockResolvedValue(packet('w3,0,j4', new ReadableStream({ start(c) { stream = c; } })));
  const started = performance.now();
  const [a, b, c] = group([qq,'q:missing-2',md]);
  expect(await (await b).text()).toBe('individual');
  expect(single).toHaveBeenCalledOnce();
  stream.enqueue(new Uint8Array([1]));
  stream.enqueue(new Uint8Array([2, 3, 4]));
  const first = await a;
  expect(first.headers.get('Content-Type')).toBe('image/webp');
  expect(imageHeaderWait(first, started)).toBeGreaterThanOrEqual(0);
  expect([...new Uint8Array(await first.arrayBuffer())]).toEqual([1,2,3]);
  stream.enqueue(new Uint8Array([5, 6, 7]));
  stream.close();
  const last = await c;
  expect(last.headers.get('Content-Type')).toBe('image/jpeg');
  expect([...new Uint8Array(await last.arrayBuffer())]).toEqual([4,5,6,7]);
  expect(send).toHaveBeenCalledOnce();
  expect(new URL(send.mock.calls[0][0]).searchParams.getAll('c')).toEqual([qq,'q:missing-2',md]);
  expect(send.mock.calls[0][1]).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { Authorization: 'Bearer fixture' }, priority: 'high' });
});

it('rejects singletons, oversized and duplicate key groups', async () => {
  await Promise.all([...group([qq]), ...group([qq,qq]), ...group(Array.from({ length: 7 }, (_, i) => 'q:test-' + i))]);
  expect(send).not.toHaveBeenCalled();
  expect(single).toHaveBeenCalledTimes(10);
});

it('caps groups at six and avoids extra calls for simple hits', async () => {
  send.mockImplementation(() => packet('j1,j1,j1,j1,j1,j1','123456'));
  const results = await Promise.all(group(Array.from({ length: 6 }, (_, i) => 'q:test-' + i)));
  expect(send).toHaveBeenCalledOnce();
  expect(single).not.toHaveBeenCalled();
  expect(await Promise.all(results.map(r => r.text()))).toEqual('123456'.split(''));
});

it('skips cancelled parts without shifting later images or starting new requests', async () => {
  const controller = new AbortController();
  send.mockImplementation(async () => { controller.abort(); return packet('p3,j2', 'abcde'); });
  const [a,b] = group([qq,md], controller);
  await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  expect(await (await b).text()).toBe('de');
  expect(single).not.toHaveBeenCalled();
});

it.each([401,403,429])('preserves access/limit status %s without reissuing requests', async status => {
  send.mockResolvedValue(new Response(null, { status }));
  const results = await Promise.all(group([qq,md]));
  expect(results.map(r => r.status)).toEqual([status,status]);
  expect(single).not.toHaveBeenCalled();
});

it('retries only incomplete parts and pauses batching after a transport failure', async () => {
  send.mockResolvedValue(packet('j2,j4','abc'));
  const [a,b] = await Promise.all(group([qq, md]));
  expect(await a.text()).toBe('ab');
  expect(await b.text()).toBe('individual');
  expect(single).toHaveBeenCalledOnce();
  await Promise.all(group([qq,md]));
  expect(send).toHaveBeenCalledOnce();
  expect(single).toHaveBeenCalledTimes(3);
});
