import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nextWakeTime } from "../extensions/continue.ts";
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

describe("nextWakeTime", () => {
  it("schedules the recheck 30s past the window reset", () => {
    const resetAt = 1_800_000_000_000;
    assert.equal(nextWakeTime(report(100, resetAt), 0), resetAt + 30_000);
  });

  it("falls back to a 60s recheck without a reset time", () => {
    assert.equal(nextWakeTime(report(100, null), 5_000), 65_000);
  });
});
