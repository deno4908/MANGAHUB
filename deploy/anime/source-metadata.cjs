// Read credits/release dates supplied by the current film page, never navigation
// years, related titles, or the upload date of its promotional video.
'use strict';

function extractMetadata(html, movie = {}) {
  const clean = value => String(value || '').replace(/<[^>]*>/g, '').replace(/&amp;/gi, '&').trim();
  const yearOf = value => {
    const match = String(value || '').match(/^((?:19|20)\d{2})(?:$|[-T/])/);
    return match ? Number(match[1]) : null;
  };
  const names = value => [...new Set((Array.isArray(value) ? value : [value])
    .map(item => clean(typeof item === 'string' ? item : item?.name))
    .filter(name => name && !/^(?:đang cập nhật|unknown|n\/a)$/i.test(name)))];
  const entities = [];
  const collect = value => {
    if (Array.isArray(value)) return value.forEach(collect);
    if (!value || typeof value !== 'object') return;
    const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (types.some(type => ['Movie', 'TVSeries', 'TVSeason', 'CreativeWorkSeries'].includes(type))) entities.push(value);
    if (value['@graph']) collect(value['@graph']);
    if (value.mainEntity) collect(value.mainEntity);
  };
  for (const script of String(html).matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { collect(JSON.parse(script[1])); } catch { /* A malformed block must not break playback. */ }
  }
  const identity = clean(movie.title).toLocaleLowerCase();
  const current = entities.find(entity => (movie.slug && String(entity.url || entity['@id'] || '').includes('/phim/' + movie.slug))
    || (identity && clean(entity.name).toLocaleLowerCase() === identity)) || (entities.length === 1 ? entities[0] : {});
  let year = yearOf(movie.year || movie.releaseYear || movie.release_year || movie.releaseDate)
    || yearOf(current.datePublished || current.releaseDate);
  let directors = names(movie.directors || movie.director);
  let authors = names(movie.authors || movie.author);
  if (!directors.length) directors = names(current.director);
  if (!authors.length) authors = names(current.author || current.creator);
  for (const row of String(html).matchAll(/<div class="detail-line[^"]*"[^>]*>\s*<div class="de-title[^"]*"[^>]*>([^<]*)<\/div>\s*<div class="de-value[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi)) {
    const label = clean(row[1]).replace(/:\s*$/, '').toLocaleLowerCase();
    if (!year && /^(năm phát hành|năm sản xuất|phát hành|release year|year)$/.test(label)) year = yearOf(clean(row[2]));
    if (!directors.length && /^(đạo diễn|dao dien|director)$/.test(label)) directors = names(clean(row[2]));
    if (!authors.length && /^(tác giả|tac gia|author)$/.test(label)) authors = names(clean(row[2]));
  }
  return { year, directors, authors, metadataVersion: 1 };
}

module.exports = { extractMetadata };
