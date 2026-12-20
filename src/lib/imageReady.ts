// Some engines finish a cached image during a React handoff or while the tab
// is suspended, without delivering load to the new listener. Check the actual
// element. Creating a second Image here can repeat an authenticated download.
export function watchImageReady(image: HTMLImageElement, ready: (image: HTMLImageElement) => void, openingPage = false) {
  const source = image.getAttribute('src');
  let disposed = false;
  let frame: number | undefined;
  const check = () => {
    if (disposed || !image.complete || image.naturalWidth <= 0 ||
        !image.isConnected || image.getAttribute('src') !== source) return false;
    disposed = true;
    ready(image);
    return true;
  };
  if (check()) return;
  // decode() waits for this element's existing request. Rejection can also
  // mean the element changed, so only the normal error handler owns retries.
  const missingDecode = () => {
    if (disposed || !openingPage || check() || typeof requestAnimationFrame !== 'function') return;
    // On older WebViews an entire lookahead can paint between two timers.
    // Sample only the opening image for the first two seconds when decode
    // is unavailable. A hidden tab suspends animation frames automatically.
    const until = performance.now() + 2_000;
    const poll = () => {
      if (!disposed && !check() && performance.now() < until) frame = requestAnimationFrame(poll);
    };
    frame = requestAnimationFrame(poll);
  };
  try {
    if (typeof image.decode === 'function') void image.decode().then(check, missingDecode);
    else missingDecode();
  } catch { missingDecode(); }
  // A WebView may reject decode before a slow transfer completes, then miss
  // load as well. Bound the gap only for the opening page. This checks the
  // existing element without a layout read, a new Image or a network retry.
  let timer: number;
  const maxDelay = openingPage ? 500 : 4_000;
  const schedule = (delay: number, remaining: number) => {
    timer = window.setTimeout(() => {
      if (disposed || check()) return;
      const next = Math.min(delay * 2, maxDelay);
      if (remaining - delay >= next) schedule(next, remaining - delay);
    }, delay);
  };
  schedule(250, openingPage ? 18_000 : 8_000);
  return () => {
    disposed = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    window.clearTimeout(timer);
  };
}
