const { buildSync } = require('esbuild');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
const src = resolve(__dirname, '../../src');
const output = buildSync({
  entryPoints: [resolve(src, 'lib/adapters.ts')],
  alias: { '@': src },
  define: { 'import.meta.env': '{}' },
  platform: 'node', bundle: true, write: false, format: 'cjs',
});
const lib = {};
new Function('module', 'exports', output.outputFiles[0].text)(lib, {});
const data = JSON.parse(readFileSync(resolve(__dirname,'output/demo/mangahub.json'), 'utf8'));
const list = lib.exports.adaptListData(data.catalog);
const detail = lib.exports.adaptMangaDetail(data.details['dcn-demo-1']);
const id = Object.keys(data.chapters)[0];
const pages = lib.exports.adaptChapterPages(data.chapters[id]);
assert.equal(list.items.length, 1);
assert.equal(detail.chapters.length, 2);
assert.ok(detail.chapters.some(c => c.id === id));
assert.deepEqual(pages, ['https://static.example.org/01.jpg','https://static.example.org/02.jpg']);
console.log({cards:list.items.length, chapters:detail.chapters.length, images:pages.length,
  rawSource:data.source, sourceAfterExistingAdapter:detail.source});
