/**
 * z.ai (GLM coding-plan) quota adapter over
 * https://api.z.ai/api/monitor/usage/quota/limit.
 *
 * Windows: "5h" (TOKENS_LIMIT, blocking) and "monthly" (TIME_LIMIT,
 * informational).
 */

import { quotaHttpError } from "./quota.errors.ts";
import type { QuotaAdapter, QuotaReport, QuotaWindow } from "./quota.types.ts";

const ZAI_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";

export async function fetchZaiQuotaReport(apiKey: string): Promise<QuotaReport> {
  const res = await fetch(ZAI_QUOTA_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw quotaHttpError(res, "quota endpoint");
  return parseZaiQuotaBody(await res.json());
}

/** Parse the /usage/quota/limit response body into a QuotaReport. */
export function parseZaiQuotaBody(body: any): QuotaReport {
  const limits: any[] = body?.data?.limits ?? [];
  const win = limits.find((l) => l?.type === "TOKENS_LIMIT");
  const period = limits.find((l) => l?.type === "TIME_LIMIT");
  if (!win && !period) throw new Error("unexpected quota response shape");
  // On a fresh window (no usage yet, e.g. the session idled across a
  // reset) the API reports percentage as null and omits nextResetTime:
  // percent is 0 and resetAt null. Never fall back to the period (monthly)
  // reset here - that would show a ~720h countdown on the 5h window.
  const windows: QuotaWindow[] = [
    {
      label: "5h",
      percent: typeof win?.percentage === "number" ? win.percentage : 0,
      resetAt: typeof win?.nextResetTime === "number" ? win.nextResetTime : null,
      blocking: true,
    },
  ];
  if (period && typeof period.percentage === "number") {
    windows.push({
      label: "monthly",
      percent: period.percentage,
      resetAt:
        typeof period.nextResetTime === "number" ? period.nextResetTime : null,
      blocking: false,
      used: typeof period.currentValue === "number" ? period.currentValue : null,
      total: typeof period.usage === "number" ? period.usage : null,
    });
  }
  return {
    provider: "zai",
    plan: typeof body?.data?.level === "string" ? body.data.level : undefined,
    windows,
  };
}

/**
 * True when a provider error string is a zai quota rejection: HTTP 429 with
 * a body like {"code":"1308","message":"Usage limit reached for 5 hour.
 * Your limit will reset at ..."}. Terminals line-wrap error strings, so
 * collapse all whitespace before matching either the code or the text.
 */
export function isZaiQuotaError(errorMessage: string): boolean {
  const squished = errorMessage.replace(/\s+/g, "");
  return (
    /"code":"1308"/.test(squished) || /usagelimitreached/i.test(squished)
  );
}

export const zaiQuotaAdapter: QuotaAdapter = {
  provider: "zai",
  fetchReport: fetchZaiQuotaReport,
  isQuotaError: (errorMessage) => isZaiQuotaError(errorMessage),
};
