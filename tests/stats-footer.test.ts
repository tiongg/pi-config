import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calculateContextTokens } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  computeStats,
  extensionStatusLine,
  formatTokens,
  modelBaseText,
  parseZaiQuotaBody,
  pwdLineText,
  statsAndModelLine,
  statsParts,
  withQuotaOnLine1,
} from "../extensions/stats-footer.ts";
import { plainTheme } from "./helpers.ts";

const usage = (input: number, output: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
});
const assistantMsg = (u: any, stopReason = "stop") => ({
  type: "message",
  message: { role: "assistant", usage: u, stopReason },
});
const statsCtx = (entries: any[], contextUsage?: any) => ({
  sessionManager: { getEntries: () => entries, getBranch: () => entries },
  getContextUsage: () => contextUsage,
  model: { contextWindow: 128_000 },
});

describe("formatTokens", () => {
  it("keeps raw numbers below 1000 and one decimal below 10k", () => {
    assert.equal(formatTokens(0), "0");
    assert.equal(formatTokens(999), "999");
    assert.equal(formatTokens(1000), "1.0k");
    assert.equal(formatTokens(9999), "10.0k");
  });

  it("switches to M at 1M for I/O counters", () => {
    assert.equal(formatTokens(999_999), "1000k");
    assert.equal(formatTokens(1_000_000), "1.0M");
    assert.equal(formatTokens(9_999_999), "10.0M");
    assert.equal(formatTokens(12_300_000), "12M"); // integer M past 10M, like the built-in footer
    assert.equal(formatTokens(123_000_000), "123M");
  });

  it("shares the k unit until 10M for context pairs", () => {
    assert.equal(formatTokens(1_000_000, 10_000_000), "1000k");
    assert.equal(formatTokens(10_000_000, 10_000_000), "10.0M");
    assert.equal(formatTokens(99_999_999, 10_000_000), "100.0M");
    assert.equal(formatTokens(123_000_000, 10_000_000), "123M");
  });
});

describe("computeStats", () => {
  it("aggregates usage, message, toolResult, and compaction entries", () => {
    const ctx = statsCtx([
      { type: "usage", usage: usage(100, 50) },
      assistantMsg(usage(200, 100)),
      { type: "message", message: { role: "toolResult", usage: usage(10, 0) } },
      { type: "compaction", usage: usage(5, 5) },
    ]);
    const s = computeStats(ctx as any);
    assert.equal(s.input, 315);
    assert.equal(s.output, 155);
    assert.equal(s.contextTokens, null);
    assert.equal(s.contextWindow, 128_000);
  });

  it("computes the per-step delta from the last two completed calls", () => {
    const ctx = statsCtx(
      [
        assistantMsg(usage(1000, 500)),
        assistantMsg(usage(500, 500), "aborted"), // skipped
        assistantMsg(usage(2000, 1000)),
        assistantMsg(usage(3000, 1000)),
      ],
      { tokens: 12345, contextWindow: 200_000, percent: 6 },
    );
    const s = computeStats(ctx as any);
    const expected =
      calculateContextTokens(usage(3000, 1000)) -
      calculateContextTokens(usage(2000, 1000));
    assert.equal(s.delta, expected);
    assert.equal(s.contextTokens, 12345);
    assert.equal(s.contextPercent, 6);
  });

  it("reports a null delta until two calls completed", () => {
    const ctx = statsCtx([assistantMsg(usage(100, 50))]);
    assert.equal(computeStats(ctx as any).delta, null);
  });
});

describe("pwdLineText", () => {
  it("shows the last segment, branch, and session name", () => {
    assert.equal(
      pwdLineText("/workspace/ottr-dev", "main", "refactor", plainTheme),
      "ottr-dev (main) • refactor",
    );
  });
});

describe("statsParts", () => {
  const base = {
    input: 1234,
    output: 567,
    delta: 89_000,
    contextTokens: 64_000,
    contextWindow: 1_000_000,
    contextPercent: 6.4,
  };

  it("renders I/O, per-step delta, and the context pair", () => {
    const text = statsParts(base as any, plainTheme).join(" | ");
    assert.ok(text.includes("In 1.2k"), text);
    assert.ok(text.includes("Out 567"), text);
    assert.ok(text.includes("▲ 89k"), text);
    assert.ok(text.includes("64k / 1000k"), text);
  });

  it("hides I/O until nonzero and marks unknown context with ?", () => {
    const parts = statsParts(
      {
        input: 0,
        output: 0,
        delta: null,
        contextTokens: null,
        contextWindow: 1_000_000,
        contextPercent: null,
      } as any,
      plainTheme,
    );
    assert.equal(parts.length, 1);
    assert.equal(parts[0], "? / 1000k");
  });

  it("shows a shrinking context (compaction) as a downward triangle", () => {
    const text = statsParts({ ...base, delta: -5000 } as any, plainTheme).join(" ");
    assert.ok(text.includes("▼ 5.0k"), text);
  });
});

describe("modelBaseText", () => {
  it("renders the model id", () => {
    assert.equal(
      modelBaseText(
        { id: "glm-5.3", reasoning: false, provider: "zai" } as any,
        "",
        plainTheme,
      ),
      "glm-5.3",
    );
  });

  it("appends the thinking level for reasoning models", () => {
    assert.equal(
      modelBaseText(
        { id: "glm-5.3", reasoning: true, provider: "zai" } as any,
        "high",
        plainTheme,
      ),
      "glm-5.3 • high",
    );
  });

  it("marks absent thinking as off", () => {
    assert.equal(
      modelBaseText(
        { id: "glm-5.3", reasoning: true, provider: "zai" } as any,
        "",
        plainTheme,
      ),
      "glm-5.3 • thinking off",
    );
  });

  it("handles a missing model", () => {
    assert.equal(modelBaseText(undefined, "", plainTheme), "no-model");
  });
});

describe("withQuotaOnLine1", () => {
  it("right-aligns the quota when both sides fit", () => {
    const line = withQuotaOnLine1("ab", "QR", 10, plainTheme);
    assert.equal(line, "ab" + " ".repeat(6) + "QR");
    assert.equal(visibleWidth(line), 10);
  });

  it("truncates the left side to keep the quota", () => {
    const line = withQuotaOnLine1("abcdefghij", "QR", 6, plainTheme);
    assert.ok(visibleWidth(line) <= 6, line);
    assert.ok(line.endsWith("QR"), line);
  });

  it("falls back to the quota alone when nothing else fits", () => {
    const line = withQuotaOnLine1("abcdef", "QRS", 3, plainTheme);
    assert.ok(visibleWidth(line) <= 3, line);
  });
});

describe("statsAndModelLine", () => {
  const model = { id: "glm-5.3", reasoning: false, provider: "zai" } as any;

  it("right-aligns the model next to the stats", () => {
    const line = statsAndModelLine(["I: 1", "C: 2"], model, "", false, 30, plainTheme);
    assert.ok(line.startsWith("I: 1 | C: 2"), line);
    assert.ok(line.endsWith("glm-5.3"), line);
    assert.equal(visibleWidth(line), 30);
  });

  it("prefixes the provider when there is room", () => {
    const line = statsAndModelLine(["S"], model, "", true, 40, plainTheme);
    assert.ok(line.includes("(zai) glm-5.3"), line);
  });

  it("drops the model before dropping the stats", () => {
    const line = statsAndModelLine(["AAAAA"], model, "", false, 7, plainTheme);
    assert.equal(line, "AAAAA");
  });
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

describe("extensionStatusLine", () => {
  it("sorts statuses and collapses whitespace", () => {
    const statuses = new Map([
      ["b", "ok\n\nmany   spaces"],
      ["a", "fine"],
    ]);
    assert.equal(
      extensionStatusLine(statuses, 80, plainTheme),
      "fine ok many spaces",
    );
  });

  it("returns undefined when there are no statuses", () => {
    assert.equal(extensionStatusLine(new Map(), 80, plainTheme), undefined);
  });
});
