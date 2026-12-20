import { mangaApi, getAccessToken, isSiteAccessRestricted } from "@/lib/api";
import { preparedMangaDexPage } from "./coverCache";

const API_BASE = import.meta.env.VITE_API_URL || "http://localhost:8000";
const MANGADEX_EDGE_BASE = String(
  import.meta.env.VITE_MANGADEX_EDGE_URL ||
    // The default Worker route exists on the main domain only. Standby
    // serves the chapter API itself, so skip the dead request there.
    (typeof window !== "undefined" && window.location.hostname !== "standby.mangahub.art"
      ? `${window.location.origin}/api/mangadex-edge`
      : ""),
).replace(/\/+$/, "");
let edgeUnavailableUntil = 0;
const pendingChapters = new Map<string, Promise<string[]>>();
const failedImageHosts = new Map<string, number>();
const warmingPages = new Map<string, HTMLImageElement>();

// The managed cache only accepts our own proxy URLs. Start real MangaDex
// images with the same request mode and referrer policy as the reader.
export function warmMangaDexPage(src: string, priority: 'high' | 'low', background = priority === 'low'): boolean {
  if (!/^https:\/\/[a-z0-9-]+\.mangadex\.network\/data(?:-saver)?\//i.test(src)) return false;
  const existing = warmingPages.get(src);
  if (existing) {
    if (priority === 'high') existing.fetchPriority = priority;
    return true;
  }
  if (document.hidden || navigator.onLine === false || (background && warmingPages.size >= 4)) return true;
  if (warmingPages.size >= 6) return true;
  const image = new Image();
  image.referrerPolicy = 'no-referrer';
  image.fetchPriority = priority;
  image.decoding = 'async';
  warmingPages.set(src, image);
  image.onload = image.onerror = () => {
    image.onload = image.onerror = null;
    warmingPages.delete(src);
  };
  image.src = src;
  return true;
}

/** Give the nearby edge a short head start; a stalled edge must not delay reading. */
export function loadMangaDexChapterPages(chapterId: string): Promise<string[]> {
  const existing = pendingChapters.get(chapterId);
  if (existing) return existing;
  const task = new Promise<string[]>((resolve, reject) => {
    let settled = false;
    let failed = 0;
    let backendStarted = false;
    let timer: ReturnType<typeof setTimeout>;
    const succeed = (pages: string[]) => {
      if (!pages.length) throw new Error("Chương chưa có trang ảnh");
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(pages);
    };
    const fail = (error: unknown) => {
      failed += 1;
      if (failed === 2 && !settled) {
        settled = true;
        reject(error);
      }
    };
    const startBackend = () => {
      if (backendStarted || settled) return;
      backendStarted = true;
      mangaApi.getMangaDexChapterPages(chapterId, "saver", false, 8_000)
        .then((data) => succeed(Array.isArray(data?.image_urls) ? data.image_urls.filter(Boolean) : []))
        .catch(fail);
    };
    if (!MANGADEX_EDGE_BASE || Date.now() < edgeUnavailableUntil) {
      failed = 1;
      startBackend();
      return;
    }
    timer = setTimeout(startBackend, 150);
    getLocalMangaDexChapterPages(chapterId)
      .then(succeed)
      .catch((error) => { fail(error); startBackend(); });
  }).finally(() => { pendingChapters.delete(chapterId); });
  pendingChapters.set(chapterId, task);
  return task;
}

type MangaDexAtHomePayload = {
  baseUrl?: string;
  chapter?: {
    hash?: string;
    data?: string[];
    dataSaver?: string[];
  };
};

export function isMangaDexImageUrl(value: string): boolean {
  try {
    const host = new URL(value, "http://localhost").hostname.toLowerCase();
    return host === "uploads.mangadex.org" || host.endsWith(".mangadex.network");
  } catch {
    return false;
  }
}

function getProxyTarget(value: string): string | null {
  try {
    const parsed = new URL(value, "http://localhost");
    if (parsed.pathname !== "/api/images/img") return null;
    const target = parsed.searchParams.get("url");
    return target && /^https?:\/\//i.test(target) ? target : null;
  } catch {
    return null;
  }
}

export function getMangaDexImageFallback(value: string): string | null {
  const target = getProxyTarget(value);
  if (target && isMangaDexImageUrl(target)) return target;
  if (!isMangaDexImageUrl(value)) return null;
  return `${API_BASE}/api/images/img?url=${encodeURIComponent(value)}`;
}

export function rememberMangaDexImageFailure(value: string) {
  const target = getProxyTarget(value);
  if (target && isMangaDexImageUrl(target)) {
    failedImageHosts.delete(new URL(target).hostname);
    return;
  }
  if (!isMangaDexImageUrl(value)) return;
  const host = new URL(value, 'https://mangadex.org').hostname;
  failedImageHosts.delete(host);
  failedImageHosts.set(host, Date.now() + 60_000);
  while (failedImageHosts.size > 16) failedImageHosts.delete(failedImageHosts.keys().next().value!);
}

/** Reuse a downloaded page; otherwise prefer the proxy only after a real CDN failure. */
export function getPreferredMangaDexImageUrl(value: string): string {
  if (!isMangaDexImageUrl(value)) return value;
  const url = new URL(value, 'https://mangadex.org');
  const proxy = `${API_BASE}/api/images/img?url=${encodeURIComponent(url.href)}`;
  if ((failedImageHosts.get(url.hostname) || 0) > Date.now()) return proxy;
  return url.hostname.endsWith('.mangadex.network') && preparedMangaDexPage(proxy) ? proxy : value;
}

export async function getLocalMangaDexChapterPages(
  chapterId: string,
  timeoutMs = 2_500,
): Promise<string[]> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (!MANGADEX_EDGE_BASE || Date.now() < edgeUnavailableUntil) return [];
    // This route should be handled by the Cloudflare edge worker. MangaDex
    // then chooses an At-Home node near the reader instead of the US VPS.
    const response = await fetch(
      `${MANGADEX_EDGE_BASE}/chapter/${encodeURIComponent(chapterId)}`,
      {
        ...(isSiteAccessRestricted() && getAccessToken() ? { headers: { Authorization: `Bearer ${getAccessToken()}` } } : {}),
        signal: controller.signal,
        priority: 'high',
        credentials: "same-origin",
        cache: "no-store",
      },
    );
    if (!response.ok) {
      edgeUnavailableUntil = Date.now() + 60_000;
      throw new Error(`MangaDex At-Home HTTP ${response.status}`);
    }
    const payload = (await response.json()) as MangaDexAtHomePayload;
    const baseUrl = String(payload?.baseUrl || "").replace(/\/+$/, "");
    const hash = String(payload?.chapter?.hash || "");
    const saver = Array.isArray(payload?.chapter?.dataSaver)
      ? payload.chapter.dataSaver.filter(Boolean)
      : [];
    const data = Array.isArray(payload?.chapter?.data)
      ? payload.chapter.data.filter(Boolean)
      : [];
    const names = saver.length ? saver : data;
    const mode = saver.length ? "data-saver" : "data";
    if (!baseUrl || !hash || !names.length) return [];
    edgeUnavailableUntil = 0;
    return names.map((name) => `${baseUrl}/${mode}/${hash}/${name}`);
  } catch (error) {
    edgeUnavailableUntil = Date.now() + 60_000;
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}
