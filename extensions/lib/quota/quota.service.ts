import type { QuotaAdapter, QuotaReport } from "./quota.types.ts";

/** The slice of pi's model registry that resolves provider API keys. */
export type QuotaKeySource = {
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
};

/** Fetch a provider's quota with the key pi resolves, so OAuth refresh
 * stays pi's job. */
export async function fetchQuotaReport(
  adapter: QuotaAdapter,
  keys: QuotaKeySource,
): Promise<QuotaReport> {
  const key = await keys.getApiKeyForProvider(adapter.provider);
  if (!key) throw new Error(`no API key for ${adapter.provider}`);
  return adapter.fetchReport(key);
}
