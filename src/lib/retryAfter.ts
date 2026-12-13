/** A server cooldown delays an existing retry; it never creates extra retries. */
export function retryAfterMs(response: Pick<Response, 'headers'>, now = Date.now()): number {
  const value = response.headers.get('Retry-After')?.trim();
  if (!value) return 0;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(0, Math.min(60000, delay)) : 0;
}
