import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { mangaApi } from './api';
import { mixedBrowseOptions, mixedFilters } from './mixedBrowse';

let client: QueryClient;
const payload = (items = [{slug:'story-1',name:'Ready',source:'truyenqq'}], total = items.length) => ({
  data: {items, feed_snapshot:'selection', params:{pagination:{totalItems:total,currentPage:1,totalItemsPerPage:24}}},
});
const wrapper = ({children}: {children:ReactNode}) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
beforeEach(() => { client=new QueryClient(); });
afterEach(() => {cleanup();client.clear();vi.restoreAllMocks();vi.useRealTimers();});

it('retains the last valid page when a transient response has no rows but a populated total',async()=>{
  const send=vi.spyOn(mangaApi,'getMixedBrowse').mockResolvedValueOnce(payload())
    .mockResolvedValueOnce(payload([],25000));
  const options={...mixedBrowseOptions(client,mixedFilters(),true,1),retry:false as const,staleTime:0};
  const first=await client.fetchQuery(options);
  await expect(client.fetchQuery(options)).rejects.toThrow();
  expect(client.getQueryData(options.queryKey)).toEqual(first);
  expect(send).toHaveBeenCalledTimes(2);
});

it('accepts a confirmed empty filtered selection and rejects a missing unfiltered catalog',async()=>{
  const send=vi.spyOn(mangaApi,'getMixedBrowse').mockResolvedValueOnce(payload([],0))
    .mockResolvedValueOnce({data:{items:[],params:{pagination:{totalItems:0}}}});
  const filtered=mixedFilters(new URLSearchParams('q=no-match'));
  expect((await client.fetchQuery({...mixedBrowseOptions(client,filtered,true,1),retry:false})).items).toEqual([]);
  await expect(client.fetchQuery({...mixedBrowseOptions(client,mixedFilters(),true,1),retry:false})).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
});

it('recovers a temporary first-load failure without requiring reload',async()=>{
  vi.useFakeTimers();
  const error=Object.assign(new Error('temporary'),{status:503});
  const send=vi.spyOn(mangaApi,'getMixedBrowse').mockRejectedValueOnce(error).mockRejectedValueOnce(error)
    .mockResolvedValue(payload());
  const {result}=renderHook(()=>useQuery(mixedBrowseOptions(client,mixedFilters(),true,1)),{wrapper});
  await act(async()=>{await vi.advanceTimersByTimeAsync(3500);});
  expect(result.current.data?.items[0].title).toBe('Ready');
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([401,403,429,503])('bounds automatic recovery for status %s and respects access denials',async status=>{
  vi.useFakeTimers();
  const error=Object.assign(new Error('failure'),{status});
  const send=vi.spyOn(mangaApi,'getMixedBrowse').mockRejectedValue(error);
  renderHook(()=>useQuery(mixedBrowseOptions(client,mixedFilters(),true,1)),{wrapper});
  await act(async()=>{await vi.advanceTimersByTimeAsync(60000);});
  const count=send.mock.calls.length;
  expect(count).toBeLessThanOrEqual(status===401||status===403?1:8);
  await act(async()=>{await vi.advanceTimersByTimeAsync(60000);});
  expect(send).toHaveBeenCalledTimes(count);
});
