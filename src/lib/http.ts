import { failedImageHost, imageOriginRoute, rememberImageOrigin } from './imageOrigin';
import { bootstrapOriginRoute } from './bootstrapOrigin';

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
    const send = async (target: string) => {
      canRetryFailure = true;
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
      try {
        const response = await fetch(target, { credentials: 'include', ...options, signal: leg.signal });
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
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value.byteLength) { chunks.push(value);progress(); }
            }
            // All bytes arrived within the deadline. Pass them to the caller
            // without copying every image into another contiguous JS buffer.
            bytes = new ReadableStream({
              start(stream) {
                for (const chunk of chunks) stream.enqueue(chunk);
                stream.close();
              },
            });
          } finally { reader.releaseLock(); }
        } else bytes = response.body ? await response.arrayBuffer() : null;
        const result = new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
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
      if (imageRoute && response.ok && response.headers.get('Content-Type')?.startsWith('image/')) rememberImageOrigin(!route.preferBackup);
    }
    if (imageRoute && route && !retried && failedImageHost(response) && !controller.signal.aborted) {
      const original = response;
      try {
        const alternative = await send(route.preferBackup ? route.primary : route.backup);
        if (alternative.ok && alternative.headers.get('Content-Type')?.startsWith('image/')) {
          await original.body?.cancel();response = alternative;
          rememberImageOrigin(!route.preferBackup);
        } else await alternative.body?.cancel();
      } catch { /* Preserve the original response and its diagnostics. */ }
    }
    return response;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
