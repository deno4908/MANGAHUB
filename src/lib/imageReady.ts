// Some engines finish a cached image during a React handoff or while the tab
// is suspended, without delivering load to the new listener. Check the actual
// element. Creating a second Image here can repeat an authenticated download.
export function watchImageReady(image: HTMLImageElement, ready: (image: HTMLImageElement) => void) {
  const source = image.getAttribute('src');
  let disposed = false;
  const check = () => {
    if (disposed || !image.isConnected || image.getAttribute('src') !== source ||
        !image.complete || image.naturalWidth <= 0) return false;
    disposed = true;
    ready(image);
    return true;
  };
  if (check()) return;
  // decode() waits for this element's existing request. Rejection can also
  // mean the element changed, so only the normal error handler owns retries.
  try {
    if (typeof image.decode === 'function') void image.decode().then(check, () => {});
  } catch { /* Older WebViews can reject decode synchronously. */ }
  // Slow native transfers can finish after the first check. Never retry the
  // request here. Stop on unmount, load or before the normal decode timeout.
  let timer: number;
  const schedule = (delay: number) => {
    timer = window.setTimeout(() => {
      if (!disposed && !check() && delay < 4_000) schedule(delay * 2);
    }, delay);
  };
  schedule(250);
  return () => {
    disposed = true;
    window.clearTimeout(timer);
  };
}
