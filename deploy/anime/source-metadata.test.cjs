const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractMetadata } = require('./source-metadata.cjs');
const ld = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

test('reads the current movie release year and real credits from JSON-LD graphs', () => {
  const result = extractMetadata(ld({'@graph': [
    {'@type': 'Movie', name: 'Related', datePublished: '1990'},
    {'@type': 'TVSeries', name: 'Current', datePublished: '2026-04-01', director: [{name: 'Director'}], author: {name: 'Writer'}},
  ]}), {title: 'Current'});
  assert.deepEqual(result, {year: 2026, directors: ['Director'], authors: ['Writer'], metadataVersion: 1});
});
test('never uses navigation years, video upload dates, or credits of another title', () => {
  assert.deepEqual(extractMetadata('<a href="/years/2026/">2026</a>' + ld({'@type': 'VideoObject', datePublished: '2026'})),
    {year: null, directors: [], authors: [], metadataVersion: 1});
  assert.equal(extractMetadata(ld([{'@type':'Movie',name:'Other',datePublished:'2000'},{'@type':'Movie',name:'Third',datePublished:'2001'}]),{title:'Current'}).year, null);
});
test('handles malformed JSON and explicit detail labels without guessing missing credits', () => {
  const html = '<script type="application/ld+json">{broken</script><div class="detail-line"><div class="de-title">Năm phát hành:</div><div class="de-value">2024</div></div>';
  const result = extractMetadata(html, {directors: ['Đang cập nhật']});
  assert.equal(result.year, 2024);
  assert.deepEqual(result.directors, []);
  assert.deepEqual(result.authors, []);
});
