/**
 * Provider-agnostic model tiers for helper calls (classifiers, naming).
 *
 * Extensions ask for a tier (fast | normal | high) and get the matching
 * model of the ACTIVE provider (ctx.model.provider), so helper calls bill
 * against whatever the user is logged into. With no active model the
 * anthropic map is tried. When the provider has no tier map or the mapped
 * model is not registered, the active model is used.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ModelTier = "fast" | "normal" | "high";

export type TierMap = Record<ModelTier, string>;

type ActiveModel = NonNullable<ExtensionContext["model"]>;

const DEFAULT_PROVIDER = "anthropic";

export const MODEL_TIERS: Record<string, TierMap> = {
  zai: { fast: "glm-5.3-flash", normal: "glm-5.3", high: "glm-5.3" },
  anthropic: {
    fast: "claude-haiku-5-5",
    normal: "claude-sonnet-5-5",
    high: "claude-opus-5-5",
  },
};

/** Tier model for the active provider, else the active model, else undefined. */
export function resolveModel(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  tier: ModelTier,
): ActiveModel | undefined {
  const active = ctx.model;
  const provider = active?.provider ?? DEFAULT_PROVIDER;
  const id = MODEL_TIERS[provider]?.[tier];
  const mapped = id ? ctx.modelRegistry.find(provider, id) : undefined;
  return mapped ?? active;
}
