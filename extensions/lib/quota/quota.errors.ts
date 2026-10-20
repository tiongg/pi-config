/** A failed quota fetch; `retryAfterMs` is the endpoint's Retry-After, or
 * null when it sent none. */
export class QuotaFetchError extends Error {
  readonly retryAfterMs: number | null;

  constructor(message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "QuotaFetchError";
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

/** The error for a non-OK quota endpoint response. */
export function quotaHttpError(res: Response, endpoint: string): QuotaFetchError {
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
  const hint = retryAfterMs ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)` : "";
  return new QuotaFetchError(
    `${endpoint} returned HTTP ${res.status}${hint}`,
    retryAfterMs,
  );
}

/** How long to wait before retrying after `err`: the endpoint's
 * Retry-After when it asks for longer than `fallbackMs`. */
export function quotaRetryDelay(err: unknown, fallbackMs: number): number {
  const retryAfterMs = err instanceof QuotaFetchError ? err.retryAfterMs : null;
  return Math.max(fallbackMs, retryAfterMs ?? 0);
}
