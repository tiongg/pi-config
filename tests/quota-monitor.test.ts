import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import {
  createQuotaMonitor,
  didQuotaReset,
  nextQuotaPollDelay,
  QUOTA_CACHE_TTL_MS,
  QUOTA_EXHAUSTED_POLL_MS,
  QUOTA_POLL_MAX_MS,
  QUOTA_POLL_MIN_MS,
} from "../extensions/lib/quota-monitor.ts";
import {
  createStateStore,
  type StateStore,
} from "../extensions/lib/state.ts";
import type { ZaiQuotaReport } from "../extensions/lib/zai-utils.ts";

const report = (percent: number, resetAt: number | null): ZaiQuotaReport => ({
  level: "lite",
  window: { percent, resetAt },
  period: null,
});

/** In-memory StateStore: keeps tests off the real state.json. */
function memoryStore(initial?: Record<string, unknown>): StateStore {
  const map = new Map(Object.entries(initial ?? {}));
  return {
    getItem: <T>(key: string) =>
      map.has(key) ? (map.get(key) as T) : null,
    setItem: (key: string, value: unknown) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    has: (key: string) => map.has(key),
    clear: () => map.clear(),
  };
}

describe("didQuotaReset", () => {
  it("detects the window rolling to a later reset", () => {
    assert.equal(
      didQuotaReset(report(100, 1_000), report(5, 19_000_000)),
      true,
    );
  });

  it("detects the window closing after a reset", () => {
    // After a reset with no usage yet the endpoint omits the reset time.
    assert.equal(didQuotaReset(report(100, 1_000), report(0, null)), true);
  });

  it("detects headroom returning on the same clock", () => {
    assert.equal(didQuotaReset(report(100, 1_000), report(7, 1_000)), true);
  });

  it("ignores usage growth within the same window", () => {
    assert.equal(didQuotaReset(report(42, 1_000), report(99, 1_000)), false);
    assert.equal(didQuotaReset(report(99, 1_000), report(100, 1_000)), false);
  });

  it("ignores a fresh window opening for use", () => {
    // First usage starts a window; that is not a reset event.
    assert.equal(didQuotaReset(report(0, null), report(3, 18_000_000)), false);
    assert.equal(didQuotaReset(report(0, null), report(0, null)), false);
  });
});

describe("nextQuotaPollDelay", () => {
  it("checks at once when nothing is known", () => {
    assert.equal(nextQuotaPollDelay(null, 5_000), 0);
  });

  it("relaxes on a fresh window with no reset to watch", () => {
    assert.equal(nextQuotaPollDelay(report(0, null), 5_000), QUOTA_POLL_MAX_MS);
  });

  it("clamps mid-window waits to the relaxed cadence", () => {
    const now = 1_000_000_000_000;
    assert.equal(
      nextQuotaPollDelay(report(10, now + 3 * 3_600_000), now),
      QUOTA_POLL_MAX_MS,
    );
  });

  it("aims 30s past an approaching reset", () => {
    const now = 1_000_000_000_000;
    assert.equal(
      nextQuotaPollDelay(report(50, now + 40_000), now),
      70_000,
    );
  });

  it("polls tightly once the reported reset has passed", () => {
    const now = 1_000_000_000_000;
    // 5s past the reset still aims for the reset+30s mark; well past it
    // the cadence floors at the tight poll until the endpoint rolls over.
    assert.equal(nextQuotaPollDelay(report(100, now - 5_000), now), 25_000);
    assert.equal(nextQuotaPollDelay(report(100, now - 120_000), now), QUOTA_POLL_MIN_MS);
  });

  it("never polls an exhausted window slower than once a minute", () => {
    const now = 1_000_000_000_000;
    assert.equal(
      nextQuotaPollDelay(report(100, now + 3 * 3_600_000), now),
      QUOTA_EXHAUSTED_POLL_MS,
    );
    // Near the reset the cap still applies: poll at most a minute out,
    // then the cadence tightens through the reset.
    assert.equal(
      nextQuotaPollDelay(report(100, now + 40_000), now),
      QUOTA_EXHAUSTED_POLL_MS,
    );
  });
});

describe("createQuotaMonitor", () => {
  const T0 = 1_800_000_000_000;

  type Harness = {
    tick: (ms: number) => void;
    flush: () => Promise<void>;
    calls: () => number;
    clock: { t: number };
  };

  function setup(
    responses: (ZaiQuotaReport | Error)[],
    timers: { tick: (ms: number) => void },
    store: StateStore = memoryStore(),
  ): Harness & {
    monitor: ReturnType<typeof createQuotaMonitor>;
  } {
    const clock = { t: T0 };
    let i = 0;
    const fetch = mock.fn(async () => {
      const next = responses[Math.min(i++, responses.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    });
    const monitor = createQuotaMonitor(fetch, () => clock.t, store);
    return {
      monitor,
      clock,
      calls: () => fetch.mock.callCount(),
      tick: (ms: number) => {
        clock.t += ms;
        timers.tick(ms);
      },
      flush: () => new Promise((resolve) => setImmediate(resolve)),
    };
  }

  it("fetches on first subscribe, emits report, and stops without listeners", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = setup([report(42, T0 + 3_600_000)], t.mock.timers);
    const seen: number[] = [];
    const off = h.monitor.on("report", (r) => seen.push(r.window.percent));

      h.tick(0);
      await h.flush();
      assert.equal(h.calls(), 1);
      assert.deepEqual(seen, [42]);
      assert.equal(h.monitor.getReport()?.window.percent, 42);
      const cached = h.monitor.getCachedReport();
      assert.ok(cached, "cache exists after a success");
      assert.equal(cached.report.window.percent, 42);
      assert.equal(cached.fetchedAt, T0);

      // Mid-window with headroom: no more fetches until the relaxed
      // interval passes, and none at all after unsubscribing.
      h.tick(QUOTA_POLL_MAX_MS - 1_000);
      await h.flush();
      assert.equal(h.calls(), 1);
      off();
      h.tick(10 * QUOTA_POLL_MAX_MS);
      await h.flush();
      assert.equal(h.calls(), 1);
      assert.equal(h.monitor.getReport()?.window.percent, 42);
  });

  it("exposes no cached report before the first success", () => {
    const monitor = createQuotaMonitor(
      async () => report(1, null),
      () => T0,
      memoryStore({ "zai-quota:cache": { report: report(9, null), fetchedAt: T0 } }),
    );
    assert.equal(monitor.getReport(), null);
    // The persisted entry is reachable through the read-through path.
    assert.equal(monitor.getCachedReport()?.report.window.percent, 9);
  });

  it("emits reset when the window rolls over mid-poll", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const exhausted = report(100, T0 + 3_600_000);
    const rolled = report(5, T0 + 3_600_000 + 18_000_000);
    const h = setup([exhausted, rolled], t.mock.timers);
    const events: string[] = [];
    h.monitor.on("report", (r) => events.push(`report ${r.window.percent}`));
    h.monitor.on("reset", (r) => events.push(`reset ${r.window.percent}`));

      h.tick(0);
      await h.flush();
      assert.deepEqual(events, ["report 100"]);

      // Exhausted: the next poll is a minute out, before the reported
      // reset - and it sees the rolled-over window.
      h.tick(QUOTA_EXHAUSTED_POLL_MS);
      await h.flush();
      assert.deepEqual(events, ["report 100", "report 5", "reset 5"]);
  });

  it("keeps retrying after failures and emits error", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = setup(
      [
        new Error("endpoint down"),
        new Error("endpoint down"),
        report(0, null),
      ],
      t.mock.timers,
    );
    const errors: string[] = [];
    const reports: number[] = [];
    h.monitor.on("error", (err) => errors.push(err.message));
    h.monitor.on("report", (r) => reports.push(r.window.percent));

      h.tick(0);
      await h.flush();
      h.tick(60_000);
      await h.flush();
      assert.deepEqual(errors, ["endpoint down", "endpoint down"]);
      assert.deepEqual(reports, []);

      h.tick(60_000);
      await h.flush();
      assert.equal(reports.length, 1);
      assert.equal(errors.length, 2);
  });

  it("refresh() re-checks immediately without waiting for the timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = setup([report(100, T0 + 3_600_000), report(3, null)], t.mock.timers);
    h.monitor.on("report", () => {});
    h.tick(0);
    await h.flush();
    assert.equal(h.calls(), 1);

      h.monitor.refresh();
      await h.flush();
      assert.equal(h.calls(), 2);
  });

  it("does not emit reset while the window is unchanged", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const exhausted = report(100, T0 + 3_600_000);
    const h = setup([exhausted, report(100, T0 + 3_600_000)], t.mock.timers);
    const resets: number[] = [];
    h.monitor.on("reset", (r) => resets.push(r.window.percent));

      h.tick(0);
      await h.flush();
      h.tick(QUOTA_EXHAUSTED_POLL_MS);
      await h.flush();
      assert.deepEqual(resets, []);
  });
});

describe("quota cache persistence", () => {
  const T0 = 1_800_000_000_000;

  /** Temp state.json paths, like <agentDir>/state.json shared by two pi
   * processes; each store instance re-reads the file on access. */
  function diskStores(): [StateStore, StateStore] {
    const file = join(
      mkdtempSync(join(tmpdir(), "quota-cache-")),
      "state.json",
    );
    return [createStateStore(file), createStateStore(file)];
  }

  it("persists every successful fetch and shares it across monitors", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const [writer, reader] = diskStores();
    const clock = { t: T0 };
    const a = createQuotaMonitor(
      async () => report(100, T0 + 3_600_000),
      () => clock.t,
      writer,
    );
    const off = a.on("report", () => {});
    t.mock.timers.tick(0);
    await new Promise((resolve) => setImmediate(resolve));
    off();

    // A second monitor (another session/process) with a dead endpoint and
    // no successful fetch of its own reads the same cache from disk.
    assert.ok(reader.getItem("zai-quota:cache"), "entry hit the file");
    const b = createQuotaMonitor(
      async () => {
        throw new Error("quota endpoint returned HTTP 502");
      },
      () => clock.t,
      reader,
    );
    const cached = b.getCachedReport();
    assert.ok(cached, "persisted entry is visible to a fresh monitor");
    assert.equal(cached.report.window.percent, 100);
    assert.equal(cached.report.window.resetAt, T0 + 3_600_000);
    assert.equal(cached.fetchedAt, T0);
  });

  it("expires the persisted cache past one full window", () => {
    const store = memoryStore({
      "zai-quota:cache": { report: report(100, 1), fetchedAt: T0 },
    });
    const late = T0 + QUOTA_CACHE_TTL_MS + 1;
    const monitor = createQuotaMonitor(async () => report(1, null), () => late, store);
    assert.equal(monitor.getCachedReport(), null);
  });

  it("ignores a corrupt persisted entry", () => {
    const store = memoryStore({ "zai-quota:cache": { nonsense: true } });
    const monitor = createQuotaMonitor(async () => report(1, null), () => T0, store);
    assert.equal(monitor.getCachedReport(), null);
  });

  it("prefers this process's fresher in-memory report over the file", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clock = { t: T0 };
    const store = memoryStore({
      "zai-quota:cache": { report: report(7, null), fetchedAt: T0 - 60_000 },
    });
    const monitor = createQuotaMonitor(
      async () => report(42, T0 + 3_600_000),
      () => clock.t,
      store,
    );
    const off = monitor.on("report", () => {});
    t.mock.timers.tick(0);
    await new Promise((resolve) => setImmediate(resolve));
    off();
    assert.equal(monitor.getReport()?.window.percent, 42);
    assert.equal(monitor.getCachedReport()?.report.window.percent, 42);
    assert.equal(monitor.getCachedReport()?.fetchedAt, T0);
  });
});
