import { expect, it } from 'vitest';
import { hostsFor } from './siteHosts';

it.each(['mangahub.cloud', 'standby.mangahub.cloud', 'anime.mangahub.cloud', 'www.mangahub.cloud'])('keeps all service hosts on the new domain for %s', host => {
  const result=hostsFor(host,'https://api.mangahub.art','https://auth.mangahub.art');
  expect(result.root).toBe('mangahub.cloud');
  expect(result.apiBase).toBe('https://api.mangahub.cloud');
  expect(result.authBase).toBe('https://auth.mangahub.cloud');
  expect(result.standby).toBe('https://standby.mangahub.cloud');
  expect(result.animeHost).toBe('anime.mangahub.cloud');
});
it.each(['mangahub.art','standby.mangahub.art','anime.mangahub.art'])('preserves existing configuration for %s', host => {
  const result=hostsFor(host,'https://api.mangahub.art','https://auth.mangahub.art');
  expect(result.root).toBe('mangahub.art');
  expect(result.apiBase).toBe('https://api.mangahub.art');
  expect(result.sharedSession).toBe(true);
});
it.each(['evil-mangahub.cloud','mangahub.cloud.evil.test','untrusted.mangahub.cloud','localhost'])('cannot choose production services from an untrusted host %s', host => {
  const result=hostsFor(host);
  expect(result.root).toBe('mangahub.art');
  expect(result.apiBase).toBe('http://localhost:8000');
  expect(result.sharedSession).toBe(false);
});
