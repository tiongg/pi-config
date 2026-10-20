import type { QuotaReport, QuotaWindow } from "./quota.types.ts";

/** Blocking windows at or past their limit. A fresh window (0% with no
 * reset time) is never exhausted: the next request opens a new window. */
export function exhaustedWindows(report: QuotaReport): QuotaWindow[] {
  return report.windows.filter((w) => w.blocking && w.percent >= 100);
}

/** True when no blocking window is exhausted. */
export function hasQuota(report: QuotaReport): boolean {
  return exhaustedWindows(report).length === 0;
}

/**
 * When quota should be back: the latest reset among the exhausted blocking
 * windows. Null when nothing is exhausted or any exhausted window has an
 * unknown reset time.
 */
export function wakeTime(report: QuotaReport): number | null {
  const exhausted = exhaustedWindows(report);
  if (exhausted.length === 0) return null;
  let latest = 0;
  for (const w of exhausted) {
    if (w.resetAt === null) return null;
    latest = Math.max(latest, w.resetAt);
  }
  return latest;
}
