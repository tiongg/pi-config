import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatAge,
  nextWakeTime,
  pollDelay,
  quotaFallback,
  resetAction,
  shouldFireOptimistically,
  syntheticReport,
} from "../extensions/continue.ts";
import {
  hasWindowQuota,
  isQuotaError,
  parseZaiQuotaBody,
  type ZaiQuotaReport,
} from "../extensions/lib/zai-utils.ts";

const report = (percent: number, resetAt: number | null): ZaiQuotaReport => ({
  level: "lite",
  window: { percent, resetAt },
  period: null,
});

describe("parseZaiQuotaBody", () => {
  // Shape captured from the live endpoint (window mid-cycle).
  const liveBody = {
    code: 200,
    data: {
      level: "lite",
      limits: [
        {
          type: "TIME_LIMIT",
          unit: 5,
          number: 1,
          usage: 100,
          currentValue: 0,
          remaining: 100,
          percentage: 0,
          nextResetTime: 1793629311998,
        },
        {
          type: "TOKENS_LIMIT",
          unit: 3,
          number: 5,
          percentage: 3,
          nextResetTime: 1791895560966,
        },
      ],
    },
  };

  it("parses the window and period from a live response", () => {
    const r = parseZaiQuotaBody(liveBody);
    assert.equal(r.level, "lite");
    assert.deepEqual(r.window, { percent: 3, resetAt: 1791895560966 });
    assert.deepEqual(r.period, {
      percent: 0,
      used: 0,
      total: 100,
      resetAt: 1793629311998,
    });
  });

  it("treats a zero-usage window as 0% with no reset time", () => {
    // After a reset with no usage since, TOKENS_LIMIT omits percentage and
    // nextResetTime. The window must not borrow the monthly period reset
    // (that showed a 486h countdown on the 5h bar).
    const fresh = {
      data: {
        level: "lite",
        limits: [
          liveBody.data.limits[0],
          { type: "TOKENS_LIMIT", unit: 3, number: 5 },
        ],
      },
    };
    assert.deepEqual(parseZaiQuotaBody(fresh).window, {
      percent: 0,
      resetAt: null,
    });
  });

  it("rejects a response without any known limits", () => {
    assert.throws(() => parseZaiQuotaBody({ data: { limits: [] } }));
    assert.throws(() => parseZaiQuotaBody(null));
  });
});

describe("hasWindowQuota", () => {
  it("treats a full window as exhausted", () => {
    assert.equal(hasWindowQuota(report(100, Date.now() + 3_600_000)), false);
    assert.equal(hasWindowQuota(report(150, Date.now() + 60_000)), false);
  });

  it("treats a partly used window as available", () => {
    assert.equal(hasWindowQuota(report(42, Date.now() + 3_600_000)), true);
    assert.equal(hasWindowQuota(report(99, Date.now() + 60_000)), true);
  });

  it("treats a fresh window (0%, no reset time) as available", () => {
    assert.equal(hasWindowQuota(report(0, null)), true);
  });
});

describe("isQuotaError", () => {
  const quota429 =
    'Error: 429: {"code":"1308","message":"Usage limit reached for 5 hour. ' +
    'Your limit will reset at 2026-10-14 01:47:09"}';

  it("matches the real zai quota 429", () => {
    assert.equal(isQuotaError(quota429), true);
  });

  it("matches when line-wrapping or whitespace splits the JSON", () => {
    // Wrapped mid-code, mid-message, and with pretty-printed spacing.
    const wrapped = [
      'Error: 429: {"code":"13',
      '08","message":"Usage limit ',
      'reached for 5 hour. Your limit will reset at 2026-10-14 01:47:09"}',
    ].join("\n");
    assert.equal(isQuotaError(wrapped), true);
    assert.equal(
      isQuotaError('Error: 429: { "code": "1308", "message": "..." }'),
      true,
    );
  });

  it("rejects plain rate limits and unrelated errors", () => {
    assert.equal(
      isQuotaError('Error: 429: {"code":"429","message":"Too many requests"}'),
      false,
    );
    assert.equal(isQuotaError("Error: 500: Internal server error"), false);
    assert.equal(isQuotaError("Error: tool bash exited with code 1"), false);
    assert.equal(isQuotaError(""), false);
  });
});

describe("resetAction", () => {
  const slot = { sessionId: "s1" };

  it("fires when the live session's new window has headroom", () => {
    assert.equal(resetAction(slot, report(5, Date.now() + 3_600_000), "s1"), "fire");
    assert.equal(resetAction(slot, report(0, null), "s1"), "fire");
  });

  it("holds when the new window is already exhausted again", () => {
    assert.equal(resetAction(slot, report(100, Date.now() + 600_000), "s1"), "hold");
  });

  it("ignores resets for a queue belonging to another session", () => {
    assert.equal(resetAction(slot, report(5, Date.now()), "s2"), "ignore");
  });
});

describe("nextWakeTime", () => {
  it("schedules the recheck 30s past the window reset", () => {
    const resetAt = 1_800_000_000_000;
    assert.equal(nextWakeTime(report(100, resetAt), 0), resetAt + 30_000);
  });

  it("falls back to a 60s recheck without a reset time", () => {
    assert.equal(nextWakeTime(report(100, null), 5_000), 65_000);
  });
});

describe("syntheticReport", () => {
  it("reads as exhausted with a long-past reset", () => {
    const now = 1_800_000_000_000;
    const r = syntheticReport(now);
    assert.equal(hasWindowQuota(r), false);
    assert.ok(r.window.resetAt !== null && r.window.resetAt < now);
  });

  it("makes the wait loop refetch within one post-reset poll", () => {
    const now = 1_800_000_000_000;
    assert.equal(pollDelay(syntheticReport(now), now), 15_000);
  });
});

describe("quotaFallback", () => {
  const now = 1_800_000_000_000;

  it("reuses the cached report with its reset clock, noting reason and age", () => {
    const cached = {
      report: report(100, now + 3_600_000),
      fetchedAt: now - 12 * 60_000,
    };
    const fb = quotaFallback("quota endpoint returned HTTP 502", cached, now);
    assert.equal(fb.report, cached.report);
    assert.equal(
      fb.note,
      "quota endpoint unreachable (quota endpoint returned HTTP 502) - using the cached window (12m old)",
    );
  });

  it("queues synthetically with an unknown reset when nothing is cached", () => {
    const fb = quotaFallback("quota endpoint returned HTTP 502", null, now);
    assert.equal(hasWindowQuota(fb.report), false);
    assert.ok(
      fb.report.window.resetAt !== null && fb.report.window.resetAt < now,
    );
    assert.match(fb.note, /unknown reset time, checking every 60s/);
  });

  it("formats cache age compactly", () => {
    assert.equal(formatAge(30_000), "under a minute");
    assert.equal(formatAge(12 * 60_000), "12m");
    assert.equal(formatAge(125 * 60_000), "2h05m");
  });
});

describe("pollDelay", () => {
  it("sleeps the full distance up to the wake time", () => {
    const now = 1_800_000_000_000;
    const resetAt = now + 3_600_000;
    assert.equal(pollDelay(report(100, resetAt), now), resetAt + 30_000 - now);
  });

  it("floors near wake times at the 15s poll cadence", () => {
    const now = 1_800_000_000_000;
    const resetAt = now - 25_000;
    assert.equal(pollDelay(report(100, resetAt), now), 15_000);
  });

  it("tightens to a 15s poll once the wake time has passed", () => {
    const now = 1_800_000_000_000;
    const resetAt = now - 120_000;
    assert.equal(pollDelay(report(100, resetAt), now), 15_000);
  });

  it("waits the full 60s fallback without a reset time", () => {
    assert.equal(pollDelay(report(100, null), 42), 60_000);
  });
});

describe("shouldFireOptimistically", () => {
  it("fires a minute past the reported reset despite exhaustion", () => {
    const resetAt = 1_800_000_000_000;
    assert.equal(shouldFireOptimistically(report(100, resetAt), resetAt + 60_000), true);
  });

  it("holds off inside the grace period and before the reset", () => {
    const resetAt = 1_800_000_000_000;
    assert.equal(shouldFireOptimistically(report(100, resetAt), resetAt + 59_999), false);
    assert.equal(shouldFireOptimistically(report(100, resetAt), resetAt - 1), false);
  });

  it("never fires optimistically without a reset time", () => {
    assert.equal(shouldFireOptimistically(report(100, null), Date.now()), false);
  });
});
