import { anthropicQuotaAdapter } from './anthropic.service.ts';
import type { QuotaAdapter } from './quota.types.ts';
import { zaiQuotaAdapter } from './zai.service.ts';

const adapters = new Map<string, QuotaAdapter>(
  [zaiQuotaAdapter, anthropicQuotaAdapter].map((a) => [a.provider, a]),
);

export function getQuotaAdapter(
  provider: string | undefined,
): QuotaAdapter | undefined {
  return provider ? adapters.get(provider) : undefined;
}
