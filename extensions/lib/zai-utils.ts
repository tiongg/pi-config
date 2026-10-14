/**
 * Shared z.ai (GLM coding-plan) quota client.
 *
 * Reads the API key from auth.json under PI_CODING_AGENT_DIR (default
 * ~/.pi/agent), fetches the account-wide quota from
 * https://api.z.ai/api/monitor/usage/quota/limit (10s timeout), and parses
 * it into a ZaiQuotaReport. stats-footer and /continue share this module so
 * both interpret the API the same way.
 *
 * Pure helpers classify reports and provider errors:
 * - hasWindowQuota: the 5-hour window still has headroom.
 * - isQuotaError: a provider error string is a zai quota rejection.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type QuotaInfo = {
  /** Percent of the 5-hour usage window consumed. */
  percent: number;
  /** Epoch ms when the window resets; null when no window is active. */
  resetAt: number | null;
}

export type ZaiQuotaReport = {
  level: string;
  window: { percent: number; resetAt: number | null };
  period: {
    percent: number;
    used: number | null;
    total: number | null;
    resetAt: number | null;
  } | null;
}

export function readZaiApiKey(): string | null {
  try {
    const dir =
      process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    const key = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))?.zai
      ?.key;
    return typeof key === "string" && key ? key : null;
  } catch {
    return null;
  }
}

export async function fetchZaiQuotaReport(): Promise<ZaiQuotaReport> {
  const key = readZaiApiKey();
  if (!key) throw new Error("no zai API key in auth.json");
  const res = await fetch("https://api.z.ai/api/monitor/usage/quota/limit", {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`quota endpoint returned HTTP ${res.status}`);
  return parseZaiQuotaBody(await res.json());
}

/** Parse the /usage/quota/limit response body into a ZaiQuotaReport. */
export function parseZaiQuotaBody(body: any): ZaiQuotaReport {
  const limits: any[] = body?.data?.limits ?? [];
  const win = limits.find((l) => l?.type === "TOKENS_LIMIT");
  const period = limits.find((l) => l?.type === "TIME_LIMIT");
  if (!win && !period) throw new Error("unexpected quota response shape");
  // On a fresh window (no usage yet, e.g. the session idled across a
  // reset) the API reports percentage as null and omits nextResetTime:
  // percent is 0 and resetAt null. Never fall back to the period (monthly)
  // reset here - that would show a ~720h countdown on the 5h window.
  const percent = typeof win?.percentage === "number" ? win.percentage : 0;
  const resetAt =
    typeof win?.nextResetTime === "number" ? win.nextResetTime : null;
  return {
    level: typeof body?.data?.level === "string" ? body.data.level : "?",
    window: { percent, resetAt },
    period:
      period && typeof period.percentage === "number"
        ? {
            percent: period.percentage,
            used:
              typeof period.currentValue === "number"
                ? period.currentValue
                : null,
            total: typeof period.usage === "number" ? period.usage : null,
            resetAt:
              typeof period.nextResetTime === "number"
                ? period.nextResetTime
                : null,
          }
        : null,
  };
}

/**
 * True when the 5-hour window still has headroom. A fresh window (no usage
 * since the last reset) reports 0% with no reset time and counts as
 * available: the next request opens a new window.
 */
export function hasWindowQuota(report: ZaiQuotaReport): boolean {
  const { percent, resetAt } = report.window;
  if (resetAt === null && !percent) return true;
  return percent < 100;
}

/**
 * True when a provider error string is a zai quota rejection: HTTP 429 with
 * a body like {"code":"1308","message":"Usage limit reached for 5 hour.
 * Your limit will reset at ..."}. Terminals line-wrap error strings, so
 * collapse all whitespace before matching either the code or the text.
 */
export function isQuotaError(errorMessage: string): boolean {
  const squished = errorMessage.replace(/\s+/g, "");
  return (
    /"code":"1308"/.test(squished) || /usagelimitreached/i.test(squished)
  );
}
