// Hold only the destination's first rows until the grid takes over. Matching
// the card's native image request lets the browser share in-flight transfers.
const pending = new Map<string, HTMLImageElement>();

export function nativeCoverState(src: string) {
  const image = pending.get(src);
  if (!image) return undefined;
  return image.complete && image.naturalWidth > 0 ? 'ready' : 'pending';
}

export function warmLibraryRow(urls: string[]) {
  const queue = [...new Set(urls)].filter(url =>
    /^https:\/\/zs\.wtcdn\.xyz\/aprtw\/(?:dcn|images\/covers)\//.test(url)).slice(0, 6);
  const images: HTMLImageElement[] = [];
  let stopped = false;
  function next() {
    if (stopped || document.hidden || navigator.onLine === false) return;
    const src = queue.shift();
    if (!src) return;
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    image.fetchPriority = 'low';
    image.decoding = 'async';
    pending.set(src, image);
    images.push(image);
    image.onload = image.onerror = () => {
      image.onload = image.onerror = null;
      if (image.naturalWidth > 0) void image.decode?.().catch(() => {});
      else if (pending.get(src) === image) pending.delete(src);
      next();
    };
    image.src = src;
  }
  for (let i = 0; i < 4; i++) next();
  return () => {
    stopped = true;
    for (const image of images) {
      image.onload = image.onerror = null;
      const src = image.getAttribute('src');
      if (src && pending.get(src) === image) pending.delete(src);
      if (!image.complete) image.removeAttribute('src');
    }
    images.length = 0;
  };
}
