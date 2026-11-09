import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import {
  createQuotaMonitor,
  didQuotaReset,
  nextQuotaPollDelay,
  QUOTA_CACHE_TTL_MS,
  QUOTA_EXHAUSTED_POLL_MS,
  QUOTA_POLL_MAX_MS,
  QUOTA_POLL_MIN_MS,
} from '../extensions/lib/quota-monitor.ts';
import { QuotaFetchError } from '../extensions/lib/quota/quota.errors.ts';
import type {
  QuotaAdapter,
  QuotaReport,
  QuotaWindow,
} from '../extensions/lib/quota/quota.types.ts';
import { createStateStore, type StateStore } from '../extensions/lib/state.ts';

const report = (
  percent: number,
  resetAt: number | null,
  provider = 'zai',
): QuotaReport => ({
  provider,
  windows: [{ label: '5h', percent, resetAt, blocking: true }],
});

const multi = (...windows: QuotaWindow[]): QuotaReport => ({
  provider: 'anthropic',
  windows,
});

const win = (
  label: string,
  percent: number,
  resetAt: number | null,
  blocking = true,
): QuotaWindow => ({ label, percent, resetAt, blocking });

const fiveHour = (r: QuotaReport | null | undefined) => r?.windows[0].percent;

/** In-memory StateStore: keeps tests off the real state.json. */
function memoryStore(initial?: Record<string, unknown>): StateStore {
  const map = new Map(Object.entries(initial ?? {}));
  return {
    getItem: <T>(key: string) => (map.has(key) ? (map.get(key) as T) : null),
    setItem: (key: string, value: unknown) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    has: (key: string) => map.has(key),
    clear: () => map.clear(),
  };
}

function adapters(
  fetchers: Record<string, (apiKey: string) => Promise<QuotaReport>>,
): (provider: string) => QuotaAdapter | undefined {
  return (provider) =>
    fetchers[provider]
      ? { provider, fetchReport: fetchers[provider], isQuotaError: () => false }
      : undefined;
}

const apiKey = async () => 'key';

describe('didQuotaReset', () => {
  it('detects the window rolling to a later reset', () => {
    assert.equal(
      didQuotaReset(report(100, 1_000), report(5, 19_000_000)),
      true,
    );
  });

  it('detects the window closing after a reset', () => {
    // After a reset with no usage yet the endpoint omits the reset time.
    assert.equal(didQuotaReset(report(100, 1_000), report(0, null)), true);
  });

  it('detects headroom returning on the same clock', () => {
    assert.equal(didQuotaReset(report(100, 1_000), report(7, 1_000)), true);
  });

  it('ignores usage growth within the same window', () => {
    assert.equal(didQuotaReset(report(42, 1_000), report(99, 1_000)), false);
    assert.equal(didQuotaReset(report(99, 1_000), report(100, 1_000)), false);
  });

  it('ignores a fresh window opening for use', () => {
    // First usage starts a window; that is not a reset event.
    assert.equal(didQuotaReset(report(0, null), report(3, 18_000_000)), false);
    assert.equal(didQuotaReset(report(0, null), report(0, null)), false);
  });

  it('ignores sub-minute drift in the reported reset time', () => {
    assert.equal(
      didQuotaReset(report(50, 1_000_000), report(51, 1_000_654)),
      false,
    );
  });

  it('detects a rollover in any blocking window', () => {
    const before = multi(win('5h', 20, 1_000), win('wk', 100, 9_000_000));
    assert.equal(
      didQuotaReset(
        before,
        multi(win('5h', 25, 1_000), win('wk', 1, 9_000_000 + 7 * 86_400_000)),
      ),
      true,
    );
    assert.equal(
      didQuotaReset(
        before,
        multi(win('5h', 30, 1_000), win('wk', 100, 9_000_000)),
      ),
      false,
    );
  });

  it('detects headroom returning on a window with no reset clock', () => {
    assert.equal(
      didQuotaReset(
        multi(win('5h', 0, 1_000), win('extra', 100, null)),
        multi(win('5h', 0, 1_000), win('extra', 20, null)),
      ),
      true,
    );
    // An exhausted window that disappears (extra usage switched off) also
    // counts: it no longer blocks.
    assert.equal(
      didQuotaReset(
        multi(win('5h', 0, 1_000), win('extra', 100, null)),
        multi(win('5h', 0, 1_000)),
      ),
      true,
    );
  });

  it('ignores non-blocking windows', () => {
    assert.equal(
      didQuotaReset(
        multi(win('5h', 10, 1_000), win('monthly', 100, 5_000, false)),
        multi(win('5h', 10, 1_000), win('monthly', 0, 9_000_000, false)),
      ),
      false,
    );
  });
});

describe('nextQuotaPollDelay', () => {
  it('checks at once when nothing is known', () => {
    assert.equal(nextQuotaPollDelay(null, 5_000), 0);
  });

  it('relaxes on a fresh window with no reset to watch', () => {
    assert.equal(nextQuotaPollDelay(report(0, null), 5_000), QUOTA_POLL_MAX_MS);
  });

  it('clamps mid-window waits to the relaxed cadence', () => {
    const now = 1_000_000_000_000;
    assert.equal(
      nextQuotaPollDelay(report(10, now + 3 * 3_600_000), now),
      QUOTA_POLL_MAX_MS,
    );
  });

  it('aims 30s past an approaching reset', () => {
    const now = 1_000_000_000_000;
    assert.equal(nextQuotaPollDelay(report(50, now + 40_000), now), 70_000);
  });

  it('aims at the soonest blocking reset while quota remains', () => {
    const now = 1_000_000_000_000;
    assert.equal(
      nextQuotaPollDelay(
        multi(win('5h', 50, now + 40_000), win('wk', 20, now + 86_400_000)),
        now,
      ),
      70_000,
    );
    // Non-blocking windows never drive the cadence.
    assert.equal(
      nextQuotaPollDelay(
        multi(win('5h', 0, null), win('monthly', 20, now + 40_000, false)),
        now,
      ),
      QUOTA_POLL_MAX_MS,
    );
  });

  it('polls tightly once the reported reset has passed', () => {
    const now = 1_000_000_000_000;
    // 5s past the reset still aims for the reset+30s mark; well past it
    // the cadence floors at the tight poll until the endpoint rolls over.
    assert.equal(nextQuotaPollDelay(report(100, now - 5_000), now), 25_000);
    assert.equal(
      nextQuotaPollDelay(report(100, now - 120_000), now),
      QUOTA_POLL_MIN_MS,
    );
  });

  it('never polls an exhausted window slower than once a minute', () => {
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

  it('aims at the wake time when exhausted', () => {
    const now = 1_000_000_000_000;
    // 5h rolls in 10s, but the exhausted weekly window keeps quota out
    // until its own reset.
    assert.equal(
      nextQuotaPollDelay(
        multi(win('5h', 100, now - 20_000), win('wk', 100, now + 10_000)),
        now,
      ),
      40_000,
    );
  });

  it('polls an exhausted window with unknown reset once a minute', () => {
    assert.equal(
      nextQuotaPollDelay(multi(win('extra', 100, null)), 5_000),
      QUOTA_EXHAUSTED_POLL_MS,
    );
  });
});

describe('createQuotaMonitor', () => {
  const T0 = 1_800_000_000_000;

  type Harness = {
    tick: (ms: number) => void;
    flush: () => Promise<void>;
    calls: () => number;
    clock: { t: number };
  };

  function setup(
    responses: (QuotaReport | Error)[],
    timers: { tick: (ms: number) => void },
    store: StateStore = memoryStore(),
  ): Harness & {
    monitor: ReturnType<typeof createQuotaMonitor>;
  } {
    const clock = { t: T0 };
    let i = 0;
    const fetch = mock.fn(async (_key: string) => {
      const next = responses[Math.min(i++, responses.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    });
    const monitor = createQuotaMonitor(
      adapters({ zai: fetch }),
      () => clock.t,
      store,
    );
    monitor.setProvider('zai', apiKey);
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

  it('fetches on first subscribe, emits report, and stops without listeners', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = setup([report(42, T0 + 3_600_000)], t.mock.timers);
    const seen: (number | undefined)[] = [];
    const off = h.monitor.on('report', (r) => seen.push(fiveHour(r)));

    h.tick(0);
    await h.flush();
    assert.equal(h.calls(), 1);
    assert.deepEqual(seen, [42]);
    assert.equal(fiveHour(h.monitor.getReport()), 42);
    const cached = h.monitor.getCachedReport();
    assert.ok(cached, 'cache exists after a success');
    assert.equal(fiveHour(cached.report), 42);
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
    assert.equal(fiveHour(h.monitor.getReport()), 42);
  });

  it('exposes no cached report before the first success', () => {
    const monitor = createQuotaMonitor(
      adapters({ zai: async () => report(1, null) }),
      () => T0,
      memoryStore({
        'quota:zai:cache': { report: report(9, null), fetchedAt: T0 },
      }),
    );
    monitor.setProvider('zai', apiKey);
    assert.equal(monitor.getReport(), null);
    // The persisted entry is reachable through the read-through path.
    assert.equal(fiveHour(monitor.getCachedReport()?.report), 9);
  });

  it('emits reset when the window rolls over mid-poll', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const exhausted = report(100, T0 + 3_600_000);
    const rolled = report(5, T0 + 3_600_000 + 18_000_000);
    const h = setup([exhausted, rolled], t.mock.timers);
    const events: string[] = [];
    h.monitor.on('report', (r) => events.push(`report ${fiveHour(r)}`));
    h.monitor.on('reset', (r) => events.push(`reset ${fiveHour(r)}`));

    h.tick(0);
    await h.flush();
    assert.deepEqual(events, ['report 100']);

    // Exhausted: the next poll is a minute out, before the reported
    // reset - and it sees the rolled-over window.
    h.tick(QUOTA_EXHAUSTED_POLL_MS);
    await h.flush();
    assert.deepEqual(events, ['report 100', 'report 5', 'reset 5']);
  });

  it('keeps retrying after failures and emits error', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = setup(
      [new Error('endpoint down'), new Error('endpoint down'), report(0, null)],
      t.mock.timers,
    );
    const errors: string[] = [];
    const reports: (number | undefined)[] = [];
    h.monitor.on('error', (err) => errors.push(err.message));
    h.monitor.on('report', (r) => reports.push(fiveHour(r)));

    h.tick(0);
    await h.flush();
    h.tick(60_000);
    await h.flush();
    assert.deepEqual(errors, ['endpoint down', 'endpoint down']);
    assert.deepEqual(reports, []);

    h.tick(60_000);
    await h.flush();
    assert.equal(reports.length, 1);
    assert.equal(errors.length, 2);
  });

  it('waits out Retry-After before retrying', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = setup(
      [new QuotaFetchError('HTTP 429', 300_000), report(0, null)],
      t.mock.timers,
    );
    const errors: string[] = [];
    h.monitor.on('error', (err) => errors.push(err.message));

    h.tick(0);
    await h.flush();
    assert.deepEqual(errors, ['HTTP 429']);
    h.tick(299_000);
    await h.flush();
    assert.equal(h.calls(), 1);

    h.tick(1_000);
    await h.flush();
    assert.equal(h.calls(), 2);
    assert.equal(errors.length, 1);
  });

  it('refresh() re-checks immediately without waiting for the timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = setup(
      [report(100, T0 + 3_600_000), report(3, null)],
      t.mock.timers,
    );
    h.monitor.on('report', () => {});
    h.tick(0);
    await h.flush();
    assert.equal(h.calls(), 1);

    h.monitor.refresh();
    await h.flush();
    assert.equal(h.calls(), 2);
  });

  it('does not emit reset while the window is unchanged', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const exhausted = report(100, T0 + 3_600_000);
    const h = setup([exhausted, report(100, T0 + 3_600_000)], t.mock.timers);
    const resets: (number | undefined)[] = [];
    h.monitor.on('reset', (r) => resets.push(fiveHour(r)));

    h.tick(0);
    await h.flush();
    h.tick(QUOTA_EXHAUSTED_POLL_MS);
    await h.flush();
    assert.deepEqual(resets, []);
  });
});

describe('quota monitor providers', () => {
  const T0 = 1_800_000_000_000;
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('stays idle without a supported provider', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fetch = mock.fn(async () => report(1, null));
    const monitor = createQuotaMonitor(
      adapters({ zai: fetch }),
      () => T0,
      memoryStore(),
    );
    monitor.on('report', () => {});
    monitor.refresh();
    t.mock.timers.tick(QUOTA_POLL_MAX_MS);
    await flush();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(monitor.getProvider(), null);
    assert.equal(monitor.getCachedReport(), null);

    monitor.setProvider('openai', apiKey);
    monitor.setProvider(undefined, apiKey);
    t.mock.timers.tick(QUOTA_POLL_MAX_MS);
    await flush();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(monitor.getProvider(), null);
  });

  it('fetches with the key from the getter and errors without one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const keys: string[] = [];
    const monitor = createQuotaMonitor(
      adapters({
        zai: async (key) => {
          keys.push(key);
          return report(1, null);
        },
      }),
      () => T0,
      memoryStore(),
    );
    const errors: string[] = [];
    monitor.on('error', (err) => errors.push(err.message));
    monitor.setProvider('zai', async () => undefined);
    t.mock.timers.tick(0);
    await flush();
    assert.deepEqual(errors, ['no API key for zai']);
    assert.deepEqual(keys, []);

    // Same provider again only swaps the key getter.
    monitor.setProvider('zai', async () => 'fresh-token');
    monitor.refresh();
    await flush();
    assert.deepEqual(keys, ['fresh-token']);
  });

  it('switching providers drops in-memory state and polls the new one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const store = memoryStore();
    const zai = mock.fn(async () => report(42, T0 + 3_600_000, 'zai'));
    const anthropic = mock.fn(async () =>
      report(7, T0 + 3_600_000, 'anthropic'),
    );
    const monitor = createQuotaMonitor(
      adapters({ zai, anthropic }),
      () => T0,
      store,
    );
    const seen: string[] = [];
    monitor.on('report', (r) => seen.push(`${r.provider} ${fiveHour(r)}`));

    monitor.setProvider('zai', apiKey);
    t.mock.timers.tick(0);
    await flush();
    assert.equal(monitor.getProvider(), 'zai');
    assert.equal(fiveHour(monitor.getReport()), 42);

    monitor.setProvider('anthropic', apiKey);
    assert.equal(monitor.getReport(), null);
    assert.equal(monitor.getProvider(), 'anthropic');
    t.mock.timers.tick(0);
    await flush();
    assert.deepEqual(seen, ['zai 42', 'anthropic 7']);
    assert.equal(zai.mock.callCount(), 1);
    assert.equal(anthropic.mock.callCount(), 1);

    assert.equal(
      store.getItem<{ report: QuotaReport }>('quota:zai:cache')?.report
        .provider,
      'zai',
    );
    assert.equal(
      store.getItem<{ report: QuotaReport }>('quota:anthropic:cache')?.report
        .provider,
      'anthropic',
    );
  });

  it('drops a fetch that lands after a provider switch', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let resolveZai: (r: QuotaReport) => void = () => {};
    const store = memoryStore();
    const monitor = createQuotaMonitor(
      adapters({
        zai: () => new Promise((resolve) => (resolveZai = resolve)),
        anthropic: async () => report(7, null, 'anthropic'),
      }),
      () => T0,
      store,
    );
    const seen: string[] = [];
    monitor.on('report', (r) => seen.push(r.provider));
    monitor.setProvider('zai', apiKey);
    t.mock.timers.tick(0);
    await flush();

    monitor.setProvider('anthropic', apiKey);
    t.mock.timers.tick(0);
    await flush();
    resolveZai(report(99, null, 'zai'));
    await flush();
    assert.deepEqual(seen, ['anthropic']);
    assert.equal(monitor.getReport()?.provider, 'anthropic');
    assert.equal(store.has('quota:zai:cache'), false);
  });
});

describe('quota cache persistence', () => {
  const T0 = 1_800_000_000_000;

  /** Temp state.json paths, like <agentDir>/state.json shared by two pi
   * processes; each store instance re-reads the file on access. */
  function diskStores(): [StateStore, StateStore] {
    const file = join(
      mkdtempSync(join(tmpdir(), 'quota-cache-')),
      'state.json',
    );
    return [createStateStore(file), createStateStore(file)];
  }

  it('persists every successful fetch and shares it across monitors', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [writer, reader] = diskStores();
    const clock = { t: T0 };
    const a = createQuotaMonitor(
      adapters({ zai: async () => report(100, T0 + 3_600_000) }),
      () => clock.t,
      writer,
    );
    a.setProvider('zai', apiKey);
    const off = a.on('report', () => {});
    t.mock.timers.tick(0);
    await new Promise((resolve) => setImmediate(resolve));
    off();

    // A second monitor (another session/process) with a dead endpoint and
    // no successful fetch of its own reads the same cache from disk.
    assert.ok(reader.getItem('quota:zai:cache'), 'entry hit the file');
    const b = createQuotaMonitor(
      adapters({
        zai: async () => {
          throw new Error('quota endpoint returned HTTP 502');
        },
      }),
      () => clock.t,
      reader,
    );
    b.setProvider('zai', apiKey);
    const cached = b.getCachedReport();
    assert.ok(cached, 'persisted entry is visible to a fresh monitor');
    assert.equal(fiveHour(cached.report), 100);
    assert.equal(cached.report.windows[0].resetAt, T0 + 3_600_000);
    assert.equal(cached.fetchedAt, T0);
  });

  it("reads only the active provider's cache", () => {
    const store = memoryStore({
      'quota:zai:cache': { report: report(9, null), fetchedAt: T0 },
    });
    const monitor = createQuotaMonitor(
      adapters({
        zai: async () => report(1, null),
        anthropic: async () => report(1, null, 'anthropic'),
      }),
      () => T0,
      store,
    );
    monitor.setProvider('anthropic', apiKey);
    assert.equal(monitor.getCachedReport(), null);
    monitor.setProvider('zai', apiKey);
    assert.equal(fiveHour(monitor.getCachedReport()?.report), 9);
  });

  it('expires the persisted cache past one full window', () => {
    const store = memoryStore({
      'quota:zai:cache': { report: report(100, 1), fetchedAt: T0 },
    });
    const late = T0 + QUOTA_CACHE_TTL_MS + 1;
    const monitor = createQuotaMonitor(
      adapters({ zai: async () => report(1, null) }),
      () => late,
      store,
    );
    monitor.setProvider('zai', apiKey);
    assert.equal(monitor.getCachedReport(), null);
  });

  it('ignores a corrupt or legacy persisted entry', () => {
    for (const entry of [
      { nonsense: true },
      {
        report: { provider: 'zai', windows: [{ label: '5h' }] },
        fetchedAt: T0,
      },
      {
        report: { level: 'lite', window: { percent: 1, resetAt: null } },
        fetchedAt: T0,
      },
      { report: report(9, null, 'anthropic'), fetchedAt: T0 },
    ]) {
      const store = memoryStore({ 'quota:zai:cache': entry });
      const monitor = createQuotaMonitor(
        adapters({ zai: async () => report(1, null) }),
        () => T0,
        store,
      );
      monitor.setProvider('zai', apiKey);
      assert.equal(monitor.getCachedReport(), null);
    }
  });

  it("prefers this process's fresher in-memory report over the file", async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { t: T0 };
    const store = memoryStore({
      'quota:zai:cache': { report: report(7, null), fetchedAt: T0 - 60_000 },
    });
    const monitor = createQuotaMonitor(
      adapters({ zai: async () => report(42, T0 + 3_600_000) }),
      () => clock.t,
      store,
    );
    monitor.setProvider('zai', apiKey);
    const off = monitor.on('report', () => {});
    t.mock.timers.tick(0);
    await new Promise((resolve) => setImmediate(resolve));
    off();
    assert.equal(fiveHour(monitor.getReport()), 42);
    assert.equal(fiveHour(monitor.getCachedReport()?.report), 42);
    assert.equal(monitor.getCachedReport()?.fetchedAt, T0);
  });
});
