import { state, type StateStore } from '../state.ts';
import { QuotaFetchError } from './quota.errors.ts';
import type { QuotaAdapter, QuotaReport } from './quota.types.ts';

/** The slice of pi's model registry that resolves provider API keys. */
export type QuotaKeySource = {
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
};

/** State-store key for a provider's Retry-After deadline (epoch ms), shared
 * by every pi process so they all back off together. */
const backoffKey = (provider: string): string => `quota:${provider}:backoff`;

/** Fetch a provider's quota with the key pi resolves, so OAuth refresh
 * stays pi's job. While an earlier Retry-After is pending the endpoint is
 * not called at all: it fails fast with the remaining wait. */
export async function fetchQuotaReport(
  adapter: QuotaAdapter,
  keys: QuotaKeySource,
  store: StateStore = state,
  now: () => number = Date.now,
): Promise<QuotaReport> {
  const until = store.getItem<number>(backoffKey(adapter.provider));
  const remaining = typeof until === 'number' ? until - now() : 0;
  if (remaining > 0) {
    throw new QuotaFetchError(
      `${adapter.provider} quota endpoint rate limited (retry after ${Math.ceil(remaining / 1000)}s)`,
      remaining,
    );
  }
  const key = await keys.getApiKeyForProvider(adapter.provider);
  if (!key) throw new Error(`no API key for ${adapter.provider}`);
  try {
    return await adapter.fetchReport(key);
  } catch (err) {
    if (err instanceof QuotaFetchError && err.retryAfterMs) {
      try {
        store.setItem(backoffKey(adapter.provider), now() + err.retryAfterMs);
      } catch {
        // A failed write only loses cross-process backoff.
      }
    }
    throw err;
  }
}
