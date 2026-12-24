// Keep healthy CDN requests native. Only a failed or stalled image uses
// the authenticated, same-site reader route.
export function dcnFallback(src: string): string {
  if (!/^https:\/\/(?:zs\.wtcdn\.xyz|dcnvn2\.mbpro\.vip)\/(?:[a-zA-Z0-9_!.-]+\/)*[a-zA-Z0-9_!.-]+\.(?:webp|jpe?g|png|gif|avif)$/i.test(src)
    || src.length > 2048 || /\/\.{1,2}\//.test(src)) return '';
  const origin = window.location.origin === 'https://standby.mangahub.art'
    ? window.location.origin : import.meta.env.VITE_API_URL || 'http://localhost:8000';
  return origin + '/api/images/dcn?original=true&src=' + encodeURIComponent(src);
}

// Remember only a host whose native download stalled *and* whose alternative
// actually decoded. Never persist book URLs or open a probe connection.
const recovered = new Map<string, number>();
export function dcnRecovered(src: string) {
  if (dcnFallback(src)) recovered.set(new URL(src).hostname, Date.now() + 60_000);
}

export function dcnPreferBackup(src: string) {
  return (recovered.get(new URL(src).hostname) || 0) > Date.now();
}

export function dcnResetRoute(src?: string) {
  if (src) recovered.delete(new URL(src).hostname);
  else recovered.clear();
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => dcnResetRoute());
  (window.navigator as Navigator & {connection?: EventTarget}).connection?.addEventListener?.('change', () => dcnResetRoute());
}
