import { canSwitchImageEarly, failedImageHost, imageBytesArrived, imageHostProgress, imageOriginRoute, rememberImageOrigin } from './imageOrigin';
import { bootstrapOriginRoute } from './bootstrapOrigin';
import { imageNetworkLead, markImageHeaders } from './imageTiming';

type NetworkInfo = Partial<EventTarget> & { type?: string; saveData?: boolean; effectiveType?: string; rtt?: number };

// Track only first-byte waits, separately for each application host. A lone
// cold image or a download already receiving data cannot trigger the fast path.
const waitingImages = [new Set<{ start: number }>(), new Set<{ start: number }>()];

// This watcher exists only until the first response headers. It never sends
// probes or restarts a download that is already receiving data.
function watchConnection(leg: AbortController, image: ReturnType<typeof imageOriginRoute>, priority?: RequestInit['priority']) {
  const started = Date.now();
  const connection = typeof navigator === 'undefined' ? undefined :
    (navigator as Navigator & { connection?: NetworkInfo }).connection;
  const initialType = connection?.type;
  const mobile = typeof window !== 'undefined' && window.innerWidth <= 768;
  // A phone can queue DNS/TLS and several visible images on the same radio.
  // Do not abort those healthy requests after the desktop's 1.8-second burst.
  // On a measured slow path, restarting a healthy 3–4 s transfer on the
  // alternate host adds a new handshake and often a CORS preflight. Keep the
  // hard idle deadline and immediate recovery from actual connection failures.
  const slowPath = image && imageNetworkLead() >= 8;
  const earlyWait = Math.max(slowPath ? 4500 : 0,
    mobile ? Math.min(5000, Math.max(3000, (connection?.rtt || 0) * 5 + 500)) : 0);
  const resume = (event: Event) => {
    if (event.type === 'pageshow' && !(event as PageTransitionEvent).persisted) return;
    // Some phones roam without an offline/online pair. Ignore normal changes
    // in bandwidth or RTT on the same interface.
    if (event.type === 'change' && (!connection?.type || connection.type === initialType ||
        connection.type === 'none' || connection.type === 'unknown')) return;
    if (Date.now() - started >= 1_000 && (!image || canSwitchImageEarly(image.preferBackup))) leg.abort();
  };
  if (initialType && initialType !== 'unknown') connection?.addEventListener?.('change', resume);
  if (typeof window !== 'undefined') {
    window.addEventListener?.('online', resume);
    window.addEventListener?.('pageshow', resume);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let burstTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = waitingImages[image?.preferBackup ? 1 : 0];
  const marker = { start: started };
  if (image && (image.qqPage || priority === 'high') &&
      !connection?.saveData && !connection?.effectiveType?.endsWith('2g')) {
    const progressing = imageHostProgress(image.preferBackup);
    const check = () => {
      if (leg.signal.aborted) return;
      if (!progressing() && canSwitchImageEarly(image.preferBackup)) leg.abort();
      else if (Date.now() - started < 5_000) timer = setTimeout(check, 1_000);
    };
    if (priority === 'high' && (!connection?.effectiveType || connection.effectiveType === '4g')) {
      pending.add(marker);
      burstTimer = setTimeout(() => {
        if (leg.signal.aborted || document.hidden || navigator.onLine === false || progressing()) return;
        const now = Date.now();
        if ([...pending].some(other => other !== marker && now - other.start >= 1400)
            && canSwitchImageEarly(image.preferBackup, now)) leg.abort();
      }, earlyWait || 1800);
    }
    timer = setTimeout(check, Math.max(earlyWait, priority === 'low' ? 4_000 : 3_000));
  }
  return () => {
    pending.delete(marker);
    clearTimeout(burstTimer);
    clearTimeout(timer);
    connection?.removeEventListener?.('change', resume);
    if (typeof window !== 'undefined') {
      window.removeEventListener?.('online', resume);
      window.removeEventListener?.('pageshow', resume);
    }
  };
}

/** Complete API responses within a deadline, respecting caller cancellation. */
export async function fetchWithTimeout(url: string, options: RequestInit, timeoutMs = 30_000): Promise<Response> {
  const controller = new AbortController();
  const cancel = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const imageRoute = imageOriginRoute(url, options.method);
    const localRead = imageRoute ? null : bootstrapOriginRoute(url, options);
    const route = imageRoute || localRead;
    const first = route?.preferBackup ? route.backup : url;
    let canRetryFailure = true;
    let receivedImage = false;
    const send = async (target: string) => {
      canRetryFailure = true;
      receivedImage = false;
      const leg = route ? new AbortController() : controller;
      const stopLeg = () => leg.abort(controller.signal.reason);
      if (route) {
        if (controller.signal.aborted) stopLeg();
        else controller.signal.addEventListener('abort', stopLeg, { once: true });
      }
      // Switch origins only when a routed read stops making progress. A fixed
      // leg deadline restarted healthy image downloads on slower connections.
      let legTimer: ReturnType<typeof setTimeout> | undefined;
      const progress = () => {
        const idleMs = imageRoute ? 6_000 : localRead?.idleTimeoutMs;
        if (!idleMs) return;
        clearTimeout(legTimer);
        // Give the last JSON connection the remaining overall deadline. Never
        // interrupt an error body or switch for a read about to time out.
        if (localRead && (target !== first || !canRetryFailure || idleMs + 1_000 >= timeoutMs)) return;
        legTimer = setTimeout(() => leg.abort(), Math.min(idleMs, timeoutMs));
      };
      progress();
      const stopWatching = route && target === first && timeoutMs > 4_000
        ? watchConnection(leg, imageRoute, options.priority)
        : undefined;
      try {
        let response: Response;
        try {
          response = await fetch(target, { credentials: 'include', ...options, signal: leg.signal });
        } finally {
          stopWatching?.();
        }
        const headersAt = imageRoute ? performance.now() : undefined;
        // The library consumer owns the body deadline and cancellation. Let it
        // paint each card without buffering the rest of the grid here.
        if (response.ok && response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) {
          const path = new URL(target, window.location.origin).pathname;
          if ((options.method === 'POST' && path === '/api/admin/library/metadata') ||
              ((options.method ?? 'GET') === 'GET' && path === '/api/admin/library/search')) return response;
        }
        canRetryFailure = imageRoute
          ? response.ok && !!response.headers.get('Content-Type')?.startsWith('image/') || failedImageHost(response)
          : response.ok && !!response.headers.get('Content-Type')?.includes('application/json');
        let bytes: BodyInit | null = null;
        if (route && response.body) {
          progress();
          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          const imageBody = imageRoute && response.ok && response.headers.get('Content-Type')?.startsWith('image/');
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value.byteLength) {
                if (imageBody) imageBytesArrived(target === imageRoute.backup);
                chunks.push(value);
                progress();
              }
            }
            // All bytes arrived within the deadline. Pass them to the caller
            // without copying every image into another contiguous JS buffer.
            receivedImage = !!imageRoute && response.ok && chunks.length > 0 &&
              !!response.headers.get('Content-Type')?.startsWith('image/');
            bytes = new ReadableStream({
              start(stream) {
                for (const chunk of chunks) stream.enqueue(chunk);
                stream.close();
              },
            });
          } finally { reader.releaseLock(); }
        } else bytes = response.body ? await response.arrayBuffer() : null;
        const result = new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
        if (headersAt !== undefined) markImageHeaders(result, headersAt);
        Object.defineProperty(result, 'url', { value: response.url });
        return result;
      } finally {
        if (legTimer !== undefined) clearTimeout(legTimer);
        if (route) controller.signal.removeEventListener('abort', stopLeg);
      }
    };
    let response: Response;
    let retried = false;
    try {
      response = await send(first);
    } catch (error) {
      if (!route || controller.signal.aborted || !canRetryFailure) throw error;
      // Only fixed, application-owned GET/HEAD endpoints can be retried.
      retried = true;
      response = await send(route.preferBackup ? route.primary : route.backup);
      if (imageRoute && receivedImage) rememberImageOrigin(!route.preferBackup);
    }
    if (imageRoute && route && !retried && failedImageHost(response) && !controller.signal.aborted) {
      const original = response;
      try {
        const alternative = await send(route.preferBackup ? route.primary : route.backup);
        if (receivedImage || (options.method?.toUpperCase() === 'HEAD' && alternative.ok &&
            alternative.headers.get('Content-Type')?.startsWith('image/'))) {
          await original.body?.cancel();response = alternative;
          if (receivedImage) rememberImageOrigin(!route.preferBackup);
        } else await alternative.body?.cancel();
      } catch { /* Preserve the original response and its diagnostics. */ }
    }
    return response;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
