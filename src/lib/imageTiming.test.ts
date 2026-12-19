import { afterEach, expect, it, vi } from 'vitest';
import { clearImageTiming, imageNetworkLead, recordImageDemand, recordImageDownload, recordImagePaint, withImageTiming } from './imageTiming';

afterEach(() => { clearImageTiming();vi.restoreAllMocks();vi.unstubAllEnvs(); });

it('carries only bounded numbers on an existing request and limits reports to once per 20 seconds', () => {
  vi.stubEnv('PROD', true);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const first = 'https://api.example/api/manga/truyenqq/image/private-title/1/1';
  const next = 'https://api.example/api/images/img?url=' + encodeURIComponent('https://uploads.mangadex.org/covers/id/cover.jpg');
  recordImageDownload(first, 3200, 2400);
  clock.mockReturnValue(8000);
  recordImageDemand(first);
  clock.mockReturnValue(8080);
  recordImagePaint(first);
  const sent = new URL(withImageTiming(next));
  expect(sent.searchParams.get('mh_t')).toMatch(/^v1.qp.[md].3200.2400.80$/);
  expect(sent.searchParams.get('url')).toBe('https://uploads.mangadex.org/covers/id/cover.jpg');
  expect(sent.searchParams.get('mh_t')).not.toContain('private-title');
  expect(withImageTiming(next)).toBe(next);
  recordImageDownload(first, 0, 6000);recordImagePaint(first);
  expect(withImageTiming(next)).toBe(next);
  clock.mockReturnValue(28080);
  expect(new URL(withImageTiming(next)).searchParams.get('mh_t')).toMatch(/^v1.qp.[md].0.6000.0$/);
  clearImageTiming();
  expect(withImageTiming(next)).toBe(next);
});

it('adapts to measured network time and recovers when delivery improves', () => {
  recordImageDownload('page', 5000, 200);
  expect(imageNetworkLead()).toBe(0); // A queue wait is not a slow network.
  recordImageDownload('page', 0, 6000);
  expect(imageNetworkLead()).toBe(6);
  recordImageDownload('page', 0, 6000);
  expect(imageNetworkLead()).toBe(8);
  for (let i=0;i<20;i++) recordImageDownload('page', 0, 100);
  expect(imageNetworkLead()).toBe(0);
});
