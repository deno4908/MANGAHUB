import { siteHosts } from '@/lib/siteHosts';
// High-volume image reads bypass Workers. Only a real host failure switches
// subsequent images to the owned standby; healthy images need no extra probe.
const PRIMARY = siteHosts.api;
const BACKUP = siteHosts.standby;
const ALT_UNTIL = 'mh:image-alt-until:v1';
const PREFERENCE_MS = 60_000;
let preferenceUntil = 0;
let preferBackup = false;
let nextEarlySwitch = 0;

// A slow individual response is weak evidence of a broken route while
// neighbouring images are arriving on that route. Track no URLs or identities.
const lastBytes = [-Infinity, -Infinity];
export function imageBytesArrived(backup: boolean) {
  lastBytes[Number(backup)] = performance.now();
}

export function imageHostProgress(backup: boolean) {
  const index = Number(backup);
  const before = lastBytes[index];
  return () => lastBytes[index] !== before && performance.now() - lastBytes[index] < 1_200;
}

function onStandby() {
  return typeof window !== 'undefined' && window.location.origin === BACKUP;
}

function preferredBackup(now: number) {
  const local = onStandby();
  if (!preferenceUntil) {
    // A reload during a brief outage should keep the last working route.
    // Only a timestamp is persisted. Both destinations remain hard-coded.
    preferenceUntil = -1;
    try {
      const until = Number(window.sessionStorage.getItem(ALT_UNTIL));
      if (until > now && until <= now + PREFERENCE_MS) {
        preferenceUntil = until;
        preferBackup = !local;
      }
    } catch { /* Storage can be unavailable in private tabs. */ }
  }
  return now < preferenceUntil ? preferBackup : local;
}

// Let just one stalled page try the other connection early. Other pending
// pages can follow once that connection has actually delivered an image.
export function canSwitchImageEarly(fromBackup: boolean, now = Date.now()) {
  if (preferredBackup(now) !== fromBackup) return true;
  if (nextEarlySwitch > now) return false;
  nextEarlySwitch = now + 3_000;
  return true;
}

export function isOriginImage(url: URL): boolean {
  return url.pathname === '/api/images/img' ||
    /^\/api\/manga\/(?:mangadex-cover|truyenqq\/(?:cover|image))\//.test(url.pathname);
}

export function imageOriginRoute(value: string, method = 'GET', now = Date.now()) {
  try {
    const url = new URL(value);
    if (!['GET', 'HEAD'].includes(method.toUpperCase()) || url.origin !== PRIMARY || !isOriginImage(url)) return null;
    const alternate = new URL(url);alternate.host = new URL(BACKUP).host;
    // A reader already on standby should use its local image proxy directly.
    // Keep explicit failure recovery in either direction, without health probes.
    return { primary: url.href, backup: alternate.href, preferBackup: preferredBackup(now),
      qqPage: url.pathname.startsWith('/api/manga/truyenqq/image/') };
  } catch { return null; }
}

export function rememberImageOrigin(backup: boolean) {
  preferBackup = backup;
  preferenceUntil = Date.now() + PREFERENCE_MS;
  nextEarlySwitch = 0;
  try {
    if (backup === onStandby()) window.sessionStorage.removeItem(ALT_UNTIL);
    else window.sessionStorage.setItem(ALT_UNTIL, String(preferenceUntil));
  } catch { /* The in-memory preference still works. */ }
}

export function failedImageHost(response: Response) {
  // A source/authorization error must keep its existing recovery behavior.
  return !response.headers.has('X-TruyenQQ-Error') &&
    ([500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526].includes(response.status) ||
      response.status === 402 && ['DEPLOYMENT_DISABLED', 'DEPLOYMENT_PAUSED'].includes(response.headers.get('X-Vercel-Error') || ''));
}
