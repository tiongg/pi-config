import type { QuotaReport, QuotaWindow } from "./quota.types.ts";

export function exhaustedWindows(report: QuotaReport): QuotaWindow[] {
  return report.windows.filter((w) => w.blocking && w.percent >= 100);
}

export function hasQuota(report: QuotaReport): boolean {
  return exhaustedWindows(report).length === 0;
}

/** When quota is back: the latest reset among exhausted blocking windows; null if any is unknown. */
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
