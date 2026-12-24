// Keep healthy CDN requests native. Only a failed or stalled image uses
// the authenticated, same-site reader route.
export function dcnFallback(src: string): string {
  if (!/^https:\/\/(?:zs\.wtcdn\.xyz|dcnvn2\.mbpro\.vip)\/(?:[a-zA-Z0-9_!.-]+\/)*[a-zA-Z0-9_!.-]+\.(?:webp|jpe?g|png|gif)$/i.test(src)
    || src.length > 2048 || /\/\.{1,2}\//.test(src)) return '';
  const origin = window.location.origin === 'https://standby.mangahub.art'
    ? window.location.origin : import.meta.env.VITE_API_URL || 'http://localhost:8000';
  return origin + '/api/images/dcn?original=true&src=' + encodeURIComponent(src);
}
