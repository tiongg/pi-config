/**
 * Anthropic (OAuth subscription) quota adapter over
 * https://api.anthropic.com/api/oauth/usage.
 *
 * Windows: "5h" (five_hour), "wk" (seven_day) and, when enabled, "extra"
 * (extra_usage credits); all blocking.
 */

import { quotaHttpError } from "./quota.errors.ts";
import type { QuotaAdapter, QuotaReport, QuotaWindow } from "./quota.types.ts";
import { hasQuota } from "./quota.utils.ts";

const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
// The usage endpoint answers 429 to any User-Agent not starting with
// "claude-code/" (even pi's own "claude-cli/...").
const ANTHROPIC_USAGE_USER_AGENT = "claude-code/2.1.280";

export async function fetchAnthropicQuotaReport(
  apiKey: string,
): Promise<QuotaReport> {
  const res = await fetch(ANTHROPIC_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": ANTHROPIC_USAGE_USER_AGENT,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw quotaHttpError(res, "usage endpoint");
  return parseAnthropicUsageBody(await res.json());
}

function parseResetAt(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parseUsageWindow(label: string, raw: any): QuotaWindow {
  return {
    label,
    percent: typeof raw.utilization === "number" ? raw.utilization : 0,
    resetAt: parseResetAt(raw.resets_at),
    blocking: true,
  };
}

/** Parse the /api/oauth/usage response body into a QuotaReport. */
export function parseAnthropicUsageBody(body: any): QuotaReport {
  const fiveHour = body?.five_hour;
  const sevenDay = body?.seven_day;
  const hasFiveHour = fiveHour !== null && typeof fiveHour === "object";
  const hasSevenDay = sevenDay !== null && typeof sevenDay === "object";
  if (!hasFiveHour && !hasSevenDay) {
    throw new Error("unexpected usage response shape");
  }
  const windows: QuotaWindow[] = [];
  if (hasFiveHour) windows.push(parseUsageWindow("5h", fiveHour));
  if (hasSevenDay) windows.push(parseUsageWindow("wk", sevenDay));
  const extra = body?.extra_usage;
  if (extra?.is_enabled === true) {
    const used = typeof extra.used_credits === "number" ? extra.used_credits : null;
    const total = typeof extra.monthly_limit === "number" ? extra.monthly_limit : null;
    const percent =
      typeof extra.utilization === "number"
        ? extra.utilization
        : used !== null && total
          ? (used / total) * 100
          : 0;
    windows.push({ label: "extra", percent, resetAt: null, blocking: true, used, total });
  }
  return { provider: "anthropic", windows };
}

/**
 * True when a provider error string is an Anthropic quota rejection. A 429
 * or rate-limit error is also what plain request throttling looks like, so
 * it only counts when the freshest report shows an exhausted window.
 */
export function isAnthropicQuotaError(
  errorMessage: string,
  report: QuotaReport | null,
): boolean {
  const squished = errorMessage.replace(/\s+/g, "");
  if (!/429|rate.?limit/i.test(squished)) return false;
  return report !== null && !hasQuota(report);
}

export const anthropicQuotaAdapter: QuotaAdapter = {
  provider: "anthropic",
  fetchReport: fetchAnthropicQuotaReport,
  isQuotaError: isAnthropicQuotaError,
};
