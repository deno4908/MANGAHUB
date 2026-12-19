import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { chapterQueryOptions, prepareNextChapter, prepareReader, schedulePrimaryRead } from './chapterQuery';
import * as cache from './coverCache';
import { mangaApi, uploadApi } from './api';
import { loadMangaDexChapterPages } from './mangaDexImages';

vi.mock('./api', () => ({ mangaApi: { getChapter: vi.fn() }, uploadApi: { getUpload: vi.fn() } }));
vi.mock('./mangaDexImages', async importOriginal => ({
  ...await importOriginal<typeof import('./mangaDexImages')>(), loadMangaDexChapterPages: vi.fn(),
}));
const id = 'qq--reader-book-123--2';
const valid = { data: { item: { chapter_image: [{ image_file: '/api/manga/truyenqq/image/reader-book-123/2/1' }] } } };
afterEach(() => { cache.clearCoverCache(); vi.restoreAllMocks(); vi.resetAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('prepares just one confirmed QQ start on detail and shares both downloads when opening', async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:detail';
    static revokeObjectURL = vi.fn();
  });
  const transport = await import('./imageTransport');
  const fetchPage = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(async () =>
    new Response('bytes', { headers: { 'Content-Type':'image/jpeg' } }));
  vi.mocked(mangaApi.getChapter).mockResolvedValue(valid);
  try {
    schedulePrimaryRead(client, id)?.();
    expect(schedulePrimaryRead(client, 'not-qq')).toBeUndefined();
    vi.stubGlobal('navigator', {onLine:true, connection:{saveData:true}});
    expect(schedulePrimaryRead(client,id)).toBeUndefined();
    vi.stubGlobal('navigator', {onLine:true, connection:{effectiveType:'4g'}});
    await vi.advanceTimersByTimeAsync(500);
    expect(mangaApi.getChapter).not.toHaveBeenCalled();
    const leave = schedulePrimaryRead(client, id);
    await vi.advanceTimersByTimeAsync(160);
    expect(fetchPage).toHaveBeenCalledOnce();
    leave?.();
    await prepareReader(client, id);
    expect(mangaApi.getChapter).toHaveBeenCalledOnce();
    expect(fetchPage).toHaveBeenCalledOnce();
  } finally { client.clear(); }
});

it('primes only the selected MangaDex chapter on standby, shares it on navigation and skips Worker routes', async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const md = '9272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const pages = [1,2,3].map(i => 'https://test.mangadex.network/data-saver/abc/' + i + '.jpg');
  const images: HTMLImageElement[] = [];
  vi.stubGlobal('Image', class { constructor() {
    const img = document.createElement('img'); images.push(img); return img;
  } });
  vi.mocked(loadMangaDexChapterPages).mockResolvedValue(pages);
  try {
    expect(schedulePrimaryRead(client, md)).toBeUndefined();
    vi.stubGlobal('window', { location:new URL('https://standby.mangahub.art/'), setTimeout, clearTimeout });
    vi.stubEnv('VITE_MANGADEX_EDGE_URL', 'https://example.org/edge');
    expect(schedulePrimaryRead(client, md)).toBeUndefined();
    vi.stubEnv('VITE_MANGADEX_EDGE_URL', '');
    schedulePrimaryRead(client, md)?.();
    await vi.advanceTimersByTimeAsync(360);
    expect(loadMangaDexChapterPages).not.toHaveBeenCalled();
    schedulePrimaryRead(client, md);
    await vi.advanceTimersByTimeAsync(360);
    expect(images.map(img => img.src)).toEqual(pages.slice(0,1));
    expect(images[0].fetchPriority).toBe('low');
    await prepareReader(client, md);
    expect(images.map(img => img.src)).toEqual(pages.slice(0,2));
    expect(images[0].fetchPriority).toBe('high');
    expect(loadMangaDexChapterPages).toHaveBeenCalledOnce();
  } finally {
    images.forEach(img => img.dispatchEvent(new Event('load')));
    client.clear();
    vi.unstubAllEnvs();
  }
});

it('overlaps a QQ image with a cold manifest and shares the original transfer on reader mount', async () => {
  const client = new QueryClient();
  const first = (import.meta.env.VITE_API_URL || 'http://localhost:8000') + valid.data.item.chapter_image[0].image_file;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:qq-test';
    static revokeObjectURL = vi.fn();
  });
  const transport = await import('./imageTransport');
  let finishImage!: (response: Response) => void;
  const fetchPage = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(() =>
    new Promise(resolve => { finishImage = resolve; }));
  let finishManifest!: (data: typeof valid) => void;
  vi.mocked(mangaApi.getChapter).mockReturnValueOnce(new Promise(resolve => { finishManifest = resolve; }));
  try {
    const opening = prepareReader(client, id);
    expect(mangaApi.getChapter).toHaveBeenCalledOnce();
    expect(fetchPage).toHaveBeenCalledWith(first, expect.objectContaining({ priority: 'high' }), 25000);
    expect(client.getQueryData(chapterQueryOptions(id).queryKey)).toBeUndefined();
    finishManifest(valid);
    await opening;
    const reader = cache.acquireReaderImage(first, 'visible');
    finishImage(new Response('bytes', { headers:{ 'Content-Type':'image/jpeg' } }));
    expect(await reader.promise).toEqual('blob:qq-test');
    reader.release();
    expect(fetchPage).toHaveBeenCalledOnce();
  } finally { client.clear(); }
});

it('starts one imminent QQ image before the next list returns and adopts it on an early click', async () => {
  const client = new QueryClient();
  const first = (import.meta.env.VITE_API_URL || 'http://localhost:8000') + valid.data.item.chapter_image[0].image_file;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:next-first';
    static revokeObjectURL = vi.fn();
  });
  const transport = await import('./imageTransport');
  let finishImage!: (response: Response) => void;
  const fetchPage = vi.spyOn(transport, 'fetchImageResponse').mockImplementation(() =>
    new Promise(resolve => { finishImage = resolve; }));
  let finishManifest!: (data: typeof valid) => void;
  vi.mocked(mangaApi.getChapter).mockReturnValueOnce(new Promise(resolve => { finishManifest = resolve; }));
  try {
    let current = true;
    const prefetch = prepareNextChapter(client, id, () => current);
    expect(fetchPage).toHaveBeenCalledWith(first, expect.objectContaining({ priority: 'high' }), 25000);
    current = false;
    const opening = prepareReader(client, id);
    finishManifest(valid);
    await Promise.all([prefetch, opening]);
    const reader = cache.acquireReaderImage(first, 'visible');
    finishImage(new Response('bytes', { headers: { 'Content-Type': 'image/jpeg' } }));
    expect(await reader.promise).toBe('blob:next-first');
    reader.release();
    expect(mangaApi.getChapter).toHaveBeenCalledOnce();
    expect(fetchPage).toHaveBeenCalledOnce();
  } finally { client.clear(); }
});

it('releases a denied or mismatched QQ next page and never uses it instead of the manifest', async () => {
  const client = new QueryClient();
  const release = vi.fn();
  const warm = vi.spyOn(cache, 'warmReaderImages').mockReturnValue(release);
  vi.mocked(mangaApi.getChapter).mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }));
  try {
    await prepareNextChapter(client, id, () => true);
    expect(release).toHaveBeenCalledOnce();
    expect(warm).toHaveBeenCalledOnce();
    vi.mocked(mangaApi.getChapter).mockResolvedValueOnce({ data: { item: {
      chapter_image: [{ image_file: '/api/manga/truyenqq/image/reader-book-123/2/2' }],
    } } });
    await prepareNextChapter(client, id, () => false);
    expect(warm).toHaveBeenCalledOnce();
  } finally { client.clear(); }
});

it('releases the early image on a denial, cancellation or a different first page', async () => {
  const release = vi.fn();
  const warm = vi.spyOn(cache, 'warmReaderImages').mockReturnValue(release);
  const options = chapterQueryOptions('qq--long--name-45--1-5', true);
  const controller = new AbortController();
  const denied = Object.assign(new Error(), {status:403});
  vi.mocked(mangaApi.getChapter).mockRejectedValueOnce(denied).mockResolvedValueOnce(valid)
    .mockImplementationOnce(() => new Promise(() => {}));
  await expect(options.queryFn({signal:controller.signal})).rejects.toBe(denied);
  expect(warm.mock.calls[0][0][0]).toMatch(/long--name-45\/1-5\/1$/);
  expect(release).toHaveBeenCalledTimes(1);
  await options.queryFn({signal:controller.signal});
  expect(release).toHaveBeenCalledTimes(2);
  void options.queryFn({signal:controller.signal});
  controller.abort();
  expect(release).toHaveBeenCalledTimes(3);
});

it('does not guess a page during background prefetch, on invalid IDs or under data saver', async () => {
  const warm = vi.spyOn(cache, 'warmReaderImages');
  const signal = new AbortController().signal;
  vi.mocked(mangaApi.getChapter).mockResolvedValue(valid);
  await chapterQueryOptions(id).queryFn({signal});
  await chapterQueryOptions('qq--invalid--1',true).queryFn({signal});
  vi.stubGlobal('navigator',{ connection: { saveData:true } });
  await chapterQueryOptions(id,true).queryFn({signal});
  expect(warm).not.toHaveBeenCalled();
});

it('warms the first native MangaDex pages on navigation with the reader referrer policy, without a proxy race', async () => {
  const client = new QueryClient();
  const images: HTMLImageElement[] = [];
  vi.stubGlobal('Image', class { constructor() {
    const img = document.createElement('img'); images.push(img); return img;
  } });
  const mdx = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const pages = [1,2,3].map(n => 'https://a.mangadex.network/data-saver/h/' + n + '.jpg');
  const warm = vi.spyOn(cache, 'warmReaderImages');
  vi.mocked(loadMangaDexChapterPages).mockResolvedValue(pages);
  try {
    await prepareReader(client,mdx);
    await prepareReader(client,mdx);
    expect(images.map(img => img.src)).toEqual(pages.slice(0,2));
    expect(images.map(img => img.fetchPriority)).toEqual(['high','high']);
    expect(images.every(img => img.referrerPolicy === 'no-referrer')).toBe(true);
    expect(warm).not.toHaveBeenCalled();
    expect(loadMangaDexChapterPages).toHaveBeenCalledOnce();
  } finally {
    images.forEach(img => img.dispatchEvent(new Event('load')));
    client.clear();
  }
});

it('starts only the first two images before the reader mounts and shares the manifest', async () => {
  const client = new QueryClient();
  const warm = vi.spyOn(cache, 'warmReaderImages').mockReturnValue(() => {});
  const mdx = '5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const pages = ['one', 'two', 'three', 'four'];
  vi.mocked(loadMangaDexChapterPages).mockResolvedValue(pages);
  try {
    await prepareReader(client, mdx);
    expect(warm.mock.calls).toEqual([[['one'], 'visible'], [['two'], 'near']]);
    expect((await client.fetchQuery(chapterQueryOptions(mdx))).pages).toEqual(pages);
    expect(loadMangaDexChapterPages).toHaveBeenCalledTimes(1);
  } finally { client.clear(); }
});

it('does not cache an empty prefetch as a valid chapter and recovers without reloading the app', async () => {
  const client = new QueryClient();
  try {
    vi.mocked(mangaApi.getChapter).mockResolvedValueOnce({ data: { item: { chapter_image: [] } } }).mockResolvedValueOnce(valid);
    const options = { ...chapterQueryOptions(id), retry: false as const };
    await client.prefetchQuery(options);
    expect(client.getQueryData(options.queryKey)).toBeUndefined();
    expect(client.getQueryState(options.queryKey)?.error).toMatchObject({ status: 502 });
    expect((await client.fetchQuery(options)).pages).toHaveLength(1);
    expect(mangaApi.getChapter).toHaveBeenCalledTimes(2);
  } finally { client.clear(); }
});

it('shares one verified result between next-chapter prefetch and navigation', async () => {
  const client = new QueryClient();
  try {
    vi.mocked(mangaApi.getChapter).mockResolvedValue(valid);
    const options = chapterQueryOptions(id);
    await client.prefetchQuery(options);
    expect((await client.fetchQuery(options)).pages).toHaveLength(1);
    expect(mangaApi.getChapter).toHaveBeenCalledTimes(1);
    expect(mangaApi.getChapter).toHaveBeenCalledWith(id, expect.any(AbortSignal));
  } finally { client.clear(); }
});

it('bounds transient retries and never retries missing chapters or access denials', () => {
  const options = chapterQueryOptions(id);
  for (const status of [401, 403, 404]) expect(options.retry(0, Object.assign(new Error(), { status }))).toBe(false);
  expect(options.retry(0, Object.assign(new Error(), { status: 503 }))).toBe(true);
  expect(options.retry(1, Object.assign(new Error(), { status: 503 }))).toBe(false);
});

it('validates MangaDex and uploaded pages through the same prefetch path', async () => {
  const signal = new AbortController().signal;
  vi.mocked(loadMangaDexChapterPages).mockResolvedValue([]);
  await expect(chapterQueryOptions('66666666-6666-4666-8666-666666666666').queryFn({ signal })).rejects.toMatchObject({ status: 502 });
  vi.mocked(uploadApi.getUpload).mockResolvedValue({ upload: { pages: ['https://images.example/page.jpg'] } });
  expect((await chapterQueryOptions('upload-123').queryFn({ signal })).pages).toEqual(['https://images.example/page.jpg']);
});

it('uses its existing single retry after the QQ source cooldown rather than wasting it during the cached failure', async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  try {
    vi.mocked(mangaApi.getChapter).mockRejectedValueOnce(Object.assign(new Error('source cooldown'), { status:503,retryAfterMs:30000 }))
      .mockResolvedValueOnce(valid);
    const result = client.fetchQuery(chapterQueryOptions(id));
    await vi.advanceTimersByTimeAsync(29999);
    expect(mangaApi.getChapter).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).pages).toHaveLength(1);
    expect(mangaApi.getChapter).toHaveBeenCalledTimes(2);
  } finally { client.clear(); }
});
