import { expect, it } from 'vitest';
import { catalogRetryDelay, retryAfterMs } from './retryAfter';

it('waits for a shared QQ cooldown before spending the next catalog retry', () => {
  expect(catalogRetryDelay(0, { retryAfterMs: 5000 })).toBe(5000);
  expect(catalogRetryDelay(1, { retryAfterMs: 30000 })).toBe(30000);
  expect(catalogRetryDelay(1, new Error('offline'))).toBe(2000);
});

it('honors bounded numeric and date server cooldowns without accepting invalid or negative values', () => {
  const now = Date.parse('2026-12-13T05:00:00Z');
  for (const [value, expected] of [['30',30000],['600',60000],['-5',0],['bad',0],['',0],
    ['Sun, 13 Dec 2026 05:00:15 GMT',15000],['Sun, 13 Dec 2026 04:59:00 GMT',0]] as const) {
    expect(retryAfterMs({ headers:new Headers({ 'Retry-After':value }) },now)).toBe(expected);
  }
  expect(retryAfterMs({ headers:new Headers() },now)).toBe(0);
});
