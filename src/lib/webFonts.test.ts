import { afterEach, expect, it } from 'vitest';
import { activateWebFonts } from './webFonts';

afterEach(() => document.querySelector('#web-fonts')?.remove());
function stylesheet() {
  const link = document.createElement('link');
  link.id = 'web-fonts'; link.rel = 'stylesheet'; link.media = 'print';
  link.href = 'https://fonts.googleapis.com/css2?family=Inter&display=swap';
  document.head.append(link);
  return link;
}

it('keeps pending font CSS nonblocking, then applies the same stylesheet without another request', () => {
  const link = stylesheet();
  activateWebFonts();
  expect(link.media).toBe('print');
  link.dispatchEvent(new Event('load'));
  expect(link.media).toBe('all');
  expect(document.querySelectorAll('#web-fonts')).toHaveLength(1);
  expect(link.href).toBe('https://fonts.googleapis.com/css2?family=Inter&display=swap');
});

it('applies fonts that finished downloading before the app bundle started', () => {
  const link = stylesheet();
  Object.defineProperty(link, 'sheet', { value: {} });
  activateWebFonts();
  expect(link.media).toBe('all');
  activateWebFonts();
  expect(document.querySelectorAll('#web-fonts')).toHaveLength(1);
});

it('does not block or start retries when the external font stylesheet fails', () => {
  const link = stylesheet();
  activateWebFonts();
  link.dispatchEvent(new Event('error'));
  expect(link.media).toBe('print');
  expect(document.querySelectorAll('#web-fonts')).toHaveLength(1);
});
