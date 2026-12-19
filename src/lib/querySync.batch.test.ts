import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { patchMangaBatchInQueryCache, patchMangaInQueryCache } from './querySync';

afterEach(()=>vi.restoreAllMocks());

it('repairs a metadata batch in one traversal and keeps unrelated chapter data and freshness',()=>{
  const client=new QueryClient();
  const rows=Array.from({length:48},(_,i)=>({manga_slug:'book-'+i,manga_title:'Old',chapter_id:'progress-'+i,progress:42}));
  const pages=Array.from({length:200},(_,i)=>'https://image.example/'+i+'.jpg');
  client.setQueryData(['history'],rows);
  client.setQueryData(['bookmarks'],rows);
  const untouched={pages,raw:{data:{item:{chapter_name:'1',images:pages}}}};
  client.setQueryData(['manga','chapter','validated-pages-v2','chapter-1'],untouched,{updatedAt:1000});
  client.setQueryData(['private-library','owner','history'],[{manga_slug:'book-0',manga_title:'Private'}]);
  const scan=vi.spyOn(client.getQueryCache(),'getAll');
  const update=vi.spyOn(client,'setQueryData');
  patchMangaBatchInQueryCache(client,rows.map((row,i)=>({
    identifiers:[row.manga_slug],
    patchRecord:record=>({...record,manga_title:'New '+i}),
  })));
  expect(scan).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(['history'])).toMatchObject(rows.map((row,i)=>({...row,manga_title:'New '+i})));
  expect(client.getQueryData(['manga','chapter','validated-pages-v2','chapter-1'])).toBe(untouched);
  expect(client.getQueryState(['manga','chapter','validated-pages-v2','chapter-1'])?.dataUpdatedAt).toBe(1000);
  expect(client.getQueryData(['private-library','owner','history'])).toEqual([{manga_slug:'book-0',manga_title:'Private'}]);
  client.clear();
});

it('matches sequential patches for legacy identifiers, MangaDex aliases, stats and reading progress',()=>{
  const before=new QueryClient(),after=new QueryClient();
  const id='5272da37-6c69-4ecc-a1e0-d25db7b3e80f';
  const data={items:[{manga_slug:'old-title',manga_title:'Old',views:8,progress:70,chapter_id:'keep'},
    {id:'mdx-'+id,title:'MangaDex',genres:[]}],params:{pagination:{totalItems:2}}};
  before.setQueryData(['manga','homepage'],structuredClone(data));
  after.setQueryData(['manga','homepage'],structuredClone(data));
  const patches=[
    {identifiers:['OLD-TITLE'],patchRecord:(r:any)=>({...r,manga_title:'Full title',manga_source_slug:'new-title-123'})},
    {identifiers:[id],patchRecord:(r:any)=>({...r,title:'Full MangaDex title',genres:['Action']})},
    {identifiers:['old-title'],patchRecord:(r:any)=>({...r,contentRating:'safe'})},
  ];
  for(const patch of patches)patchMangaInQueryCache(before,patch.identifiers,patch.patchRecord);
  patchMangaBatchInQueryCache(after,patches);
  expect(after.getQueryData(['manga','homepage'])).toEqual(before.getQueryData(['manga','homepage']));
  before.clear();after.clear();
});
