export class QuotaFetchError extends Error {
  readonly retryAfterMs: number | null;

  constructor(message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = 'QuotaFetchError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Parse a Retry-After header (delta seconds or HTTP date) into ms from
 * `now`; null when absent or unparseable. */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now(),
): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

export function quotaHttpError(
  res: Response,
  endpoint: string,
): QuotaFetchError {
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
  const hint = retryAfterMs
    ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)`
    : '';
  return new QuotaFetchError(
    `${endpoint} returned HTTP ${res.status}${hint}`,
    retryAfterMs,
  );
}

export function quotaRetryDelay(err: unknown, fallbackMs: number): number {
  const retryAfterMs = err instanceof QuotaFetchError ? err.retryAfterMs : null;
  return Math.max(fallbackMs, retryAfterMs ?? 0);
}
