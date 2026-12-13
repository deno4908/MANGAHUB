import { expect, it } from 'vitest';
import { retryAfterMs } from './retryAfter';

it('honors bounded numeric and date server cooldowns without accepting invalid or negative values', () => {
  const now = Date.parse('2026-12-13T05:00:00Z');
  for (const [value, expected] of [['30',30000],['600',60000],['-5',0],['bad',0],['',0],
    ['Sun, 13 Dec 2026 05:00:15 GMT',15000],['Sun, 13 Dec 2026 04:59:00 GMT',0]] as const) {
    expect(retryAfterMs({ headers:new Headers({ 'Retry-After':value }) },now)).toBe(expected);
  }
  expect(retryAfterMs({ headers:new Headers() },now)).toBe(0);
});
