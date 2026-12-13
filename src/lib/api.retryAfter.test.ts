import { afterEach, expect, it, vi } from 'vitest';
import { mangaApi } from './api';

afterEach(() => vi.unstubAllGlobals());
it('preserves a source cooldown when a chapter API response becomes a retryable error', async () => {
  const send = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail:'Temporary source failure' }),
    { status:503, headers:{ 'Content-Type':'application/json', 'Retry-After':'30' } }));
  vi.stubGlobal('fetch',send);
  await expect(mangaApi.getChapter('qq--cooldown-123--1')).rejects.toMatchObject({ status:503,retryAfterMs:30000 });
  expect(send).toHaveBeenCalledTimes(1);
});
