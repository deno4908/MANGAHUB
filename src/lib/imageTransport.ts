import { getAccessToken, getQQRecoveryAuthorization, isSiteAccessRestricted } from './api';
import { fetchWithTruyenQQRelay } from './truyenqqRelay';
import { fetchWithTimeout } from './http';
import { imageOriginRoute } from './imageOrigin';
import { coverBatchKey, deliverCovers, type CoverJob } from './coverBatch';
import { savedCardKey } from './cardPreviews';
import { withImageTiming } from './imageTiming';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000';

export function isProtectedImage(value: string): boolean {
  try {
    const url = new URL(value, window.location.origin);
    if (url.pathname === "/api/images/dcn") return url.origin === window.location.origin || url.origin === new URL(API_BASE).origin;
    return url.origin === new URL(API_BASE).origin && (url.pathname === '/api/images/img' ||
      /^\/api\/manga\/(?:mangadex-cover|truyenqq\/(?:image|cover))\//.test(url.pathname));
  } catch { return false; }
}

/** Only our own image endpoints receive the website token, never a source CDN. */
export function fetchImageResponse(url: string, options: RequestInit = {}, timeout = 25_000): Promise<Response> {
  const headers = new Headers(options.headers);
  const owned = isProtectedImage(url);
  const target = owned ? withImageTiming(url) : url;
  if (!owned) headers.delete('Authorization');
  if (owned && !headers.has('Accept') && (url.endsWith('.256.jpg') || url.endsWith('?size=256'))) {
    const parsed = new URL(url, window.location.origin);
    if (parsed.pathname.startsWith('/api/manga/mangadex-cover/') || coverBatchKey(parsed)?.startsWith('m:')) {
      headers.set('Accept', 'image/webp, image/*');
    }
  }
  if (owned && (isSiteAccessRestricted() || new URL(url, window.location.origin).pathname === '/api/images/dcn') && getAccessToken()) {
    headers.set('Authorization', `Bearer ${getAccessToken()}`);
  }
  const request = { ...options, headers, credentials: owned ? 'include' as const : 'omit' as const, referrerPolicy: 'no-referrer' as const };
  return owned && new URL(url, window.location.origin).pathname.startsWith('/api/manga/truyenqq/')
    ? fetchWithTruyenQQRelay(target, request, timeout, getQQRecoveryAuthorization)
    : fetchWithTimeout(target, request, timeout);
}

export function batchCard(value: string) {
  if (window.location.origin !== 'https://standby.mangahub.art' || !isProtectedImage(value) ||
      !imageOriginRoute(value)?.preferBackup) return;
  const url = new URL(value);
  return coverBatchKey(url) ?? savedCardKey(url);
}

export function fetchCachedCovers(jobs: CoverJob[]) {
  const token = isSiteAccessRestricted() && getAccessToken();
  return deliverCovers(jobs, token ? 'Bearer ' + token : '');
}
