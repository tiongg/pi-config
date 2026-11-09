/** Tiers resolve against the active provider so helper calls bill against whatever the user is logged into. */

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export type ModelTier = 'fast' | 'normal' | 'high';

export type TierMap = Record<ModelTier, string>;

type ActiveModel = NonNullable<ExtensionContext['model']>;

const DEFAULT_PROVIDER = 'anthropic';

export const MODEL_TIERS: Record<string, TierMap> = {
  zai: { fast: 'glm-5.3-flash', normal: 'glm-5.3', high: 'glm-5.3' },
  anthropic: {
    fast: 'claude-haiku-5-5',
    normal: 'claude-sonnet-5-5',
    high: 'claude-opus-5-5',
  },
};

export function resolveModel(
  ctx: Pick<ExtensionContext, 'model' | 'modelRegistry'>,
  tier: ModelTier,
): ActiveModel | undefined {
  const active = ctx.model;
  const provider = active?.provider ?? DEFAULT_PROVIDER;
  const id = MODEL_TIERS[provider]?.[tier];
  const mapped = id ? ctx.modelRegistry.find(provider, id) : undefined;
  return mapped ?? active;
}
