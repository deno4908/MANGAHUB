import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cardPreview, clearCardPreviews, knownCardMiss, previewRequest, savedCardKey } from './cardPreviews';

const origin = import.meta.env.VITE_API_URL || 'http://localhost:8000';
const standby = 'https://standby.mangahub.art';
const url = origin + '/api/manga/browse-all?page=1';
const qq = origin + '/api/manga/truyenqq/cover/comic-5?size=256';
const id = 'b1111111-1111-4111-8111-111111111111';
const md = id + '/' + id + '.jpg.256.jpg';
const mdURL = origin + '/api/images/img?url=' + encodeURIComponent('https://uploads.mangadex.org/covers/' + md);
const webp = 'UklGRjIAAABXRUJQ';
const data = () => ({ data: { items: [] }, _mh_previews: { 'q:comic-5': webp, ['m:' + md]: webp } });

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: standby } });
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('navigator', { connection: { effectiveType: '4g' } });
});
afterEach(() => { clearCardPreviews(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('reuses only the exact preview and removes it from the query payload', () => {
  const request = previewRequest(url, { headers: { 'x-test': 'yes' } })!;
  expect(request.headers).toEqual({ accept: 'application/json; mh-previews=1', 'x-test': 'yes' });
  const result = data();
  request.take(result);
  expect(result).toEqual({ data: { items: [] } });
  request.take({ _mh_previews: { ['d:' + id]: webp } });
  expect(cardPreview(origin + '/api/manga/mangadex-cover/' + id + '?size=256')).toContain(webp);
  for (const value of [qq, qq.split('?')[0], mdURL, mdURL.replace('.256.', '.512.')]) {
    expect(cardPreview(value)).toBe('data:image/webp;base64,' + webp);
  }
  for (const value of [qq + '&retry=1', mdURL.replace('.jpg.', '.png.'), qq.replace(origin, 'https://other.example')]) {
    expect(cardPreview(value)).toBeUndefined();
  }
});

it('skips a known cold cache lookup briefly and discards late previews after logout or cancellation', () => {
  vi.useFakeTimers();
  const request = previewRequest(url, {})!;
  request.take({ _mh_previews: { 'q:comic-5': '' } });
  expect(knownCardMiss('q:comic-5')).toBe(true);
  expect(cardPreview(qq)).toBeUndefined();
  vi.advanceTimersByTime(16_000);
  expect(knownCardMiss('q:comic-5')).toBe(false);
  request.take(data());
  clearCardPreviews();
  request.take(data());
  expect(cardPreview(qq)).toBeUndefined();
  const controller = new AbortController();
  const later = previewRequest(url, { signal: controller.signal })!;
  controller.abort();
  later.take(data());
  expect(cardPreview(mdURL)).toBeUndefined();
});

it('negotiates only regular details and displays larger artwork without claiming a card batch hit', () => {
  vi.useFakeTimers();
  for (const path of ['detail/comic-5', 'mangadex/detail/' + id + '?max_chapters=100']) {
    const request = previewRequest(origin + '/api/manga/' + path, {})!;
    const result = { _mh_previews: { 'p:q:comic-5': webp, ['p:m:' + md]: webp, ['p:d:' + id]: webp } };
    request.take(result);
    expect(result).toEqual({});
    expect(cardPreview(qq)).toContain(webp);
    expect(cardPreview(mdURL.replace('256.jpg', '512.jpg'))).toContain(webp);
    expect(knownCardMiss('q:comic-5')).toBe(true);
    expect(knownCardMiss('m:' + md)).toBe(true);
    expect(savedCardKey(new URL(origin + '/api/manga/mangadex-cover/' + id + '?size=256'))).toBeUndefined();
    vi.advanceTimersByTime(15_001);
    expect(knownCardMiss('q:comic-5')).toBe(false);
    expect(cardPreview(qq)).toContain(webp);
  }
  for (const path of ['detail/dcn--comic-5', 'detail/comic-5/hidden', 'chapter/qq--demo-123--1']) {
    expect(previewRequest(origin + '/api/manga/' + path, {})).toBeUndefined();
  }
});

it('batches only the validated saved 256px file and clears the filename with its preview', () => {
  vi.useFakeTimers();
  const take = previewRequest(url, {})!.take;
  const saved = new URL(origin + '/api/manga/mangadex-cover/' + id + '?size=256');
  const fill = () => take({ _mh_previews: { ['d:' + md]: webp } });
  take({ _mh_previews: { ['d:' + id + '/../../foo.jpg.256.jpg']: webp } });
  expect(savedCardKey(saved)).toBeUndefined();
  fill();
  expect(savedCardKey(saved)).toBe('m:' + md);
  expect(cardPreview(saved.href)).toContain(webp);
  expect(savedCardKey(new URL(saved.href + '&retry=1'))).toBeUndefined();
  expect(savedCardKey(new URL(saved.href.replace('256', '512')))).toBeUndefined();
  expect(savedCardKey(new URL(saved.href.replace('b111', 'c111')))).toBeUndefined();
  vi.advanceTimersByTime(120001);
  expect(savedCardKey(saved)).toBeUndefined();
  fill();
  clearCardPreviews();
  expect(savedCardKey(saved)).toBeUndefined();
});

it('accepts up to one full page of previews and ignores additional rows', () => {
  const entries = Array.from({length: 25}, (_, i) => ['q:comic-' + i, webp]);
  previewRequest(url, {})!.take({ _mh_previews: Object.fromEntries(entries) });
  expect(cardPreview(qq.replace('comic-5', 'comic-23'))).toContain(webp);
  expect(cardPreview(qq.replace('comic-5', 'comic-24'))).toBeUndefined();
});

it('leaves writes, other hosts, explicit Accept, hidden tabs and data saver alone', () => {
  expect(previewRequest(url, { method: 'POST' })).toBeUndefined();
  expect(previewRequest(url, { headers: { Accept: 'text/plain' } })).toBeUndefined();
  expect(previewRequest(url.replace(origin, 'https://other.example'), {})).toBeUndefined();
  expect(previewRequest(origin + '/api/site-access', {})).toBeUndefined();
  vi.stubGlobal('document', { hidden: true });
  expect(previewRequest(url, {})).toBeUndefined();
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('navigator', { connection: { saveData: true } });
  expect(previewRequest(url, {})).toBeUndefined();
});
