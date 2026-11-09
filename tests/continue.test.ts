import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import type {
  QuotaReport,
  QuotaWindow,
} from '../extensions/lib/quota/quota.types.ts';
import { hasQuota, wakeTime } from '../extensions/lib/quota/quota.utils.ts';
import { createPiStub } from './helpers.ts';

// The continue extension persists its queue through the shared state store, which
// resolves its file from PI_CODING_AGENT_DIR at import time: point it at a
// scratch dir before the extension loads.
const agentDir = mkdtempSync(join(tmpdir(), 'pi-continue-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
const {
  default: continueExtension,
  formatAge,
  nextWakeTime,
  pollDelay,
  quotaExhaustedHint,
  quotaFallback,
  resetAction,
  shouldFireOptimistically,
  syntheticReport,
} = await import('../extensions/continue/index.ts');

const win = (
  label: string,
  percent: number,
  resetAt: number | null,
): QuotaWindow => ({ label, percent, resetAt, blocking: true });

const report = (
  percent: number,
  resetAt: number | null,
  provider = 'zai',
): QuotaReport => ({ provider, windows: [win('5h', percent, resetAt)] });

describe('resetAction', () => {
  const slot = { sessionId: 's1', provider: 'zai' };

  it("fires when the live session's new window has headroom", () => {
    assert.equal(
      resetAction(slot, report(5, Date.now() + 3_600_000), 's1'),
      'fire',
    );
    assert.equal(resetAction(slot, report(0, null), 's1'), 'fire');
  });

  it('holds when the new window is already exhausted again', () => {
    assert.equal(
      resetAction(slot, report(100, Date.now() + 600_000), 's1'),
      'hold',
    );
  });

  it('ignores resets for a queue belonging to another session', () => {
    assert.equal(resetAction(slot, report(5, Date.now()), 's2'), 'ignore');
  });

  it("ignores resets of another provider's quota", () => {
    assert.equal(
      resetAction(slot, report(5, Date.now(), 'anthropic'), 's1'),
      'ignore',
    );
  });
});

describe('nextWakeTime', () => {
  it('schedules the recheck 30s past the window reset', () => {
    const resetAt = 1_800_000_000_000;
    assert.equal(nextWakeTime(report(100, resetAt), 0), resetAt + 30_000);
  });

  it('waits for the latest reset among the exhausted windows', () => {
    const resetAt = 1_800_000_000_000;
    const r: QuotaReport = {
      provider: 'anthropic',
      windows: [win('5h', 100, resetAt), win('wk', 100, resetAt + 86_400_000)],
    };
    assert.equal(nextWakeTime(r, 0), resetAt + 86_400_000 + 30_000);
  });

  it('falls back to a 60s recheck without a reset time', () => {
    assert.equal(nextWakeTime(report(100, null), 5_000), 65_000);
    const extra: QuotaReport = {
      provider: 'anthropic',
      windows: [win('5h', 100, 1_000), win('extra', 100, null)],
    };
    assert.equal(nextWakeTime(extra, 5_000), 65_000);
  });
});

describe('syntheticReport', () => {
  it('reads as exhausted for the provider with a long-past reset', () => {
    const now = 1_800_000_000_000;
    const r = syntheticReport('anthropic', now);
    assert.equal(r.provider, 'anthropic');
    assert.equal(hasQuota(r), false);
    const wake = wakeTime(r);
    assert.ok(wake !== null && wake < now);
  });

  it('makes the wait loop refetch within one post-reset poll', () => {
    const now = 1_800_000_000_000;
    assert.equal(pollDelay(syntheticReport('zai', now), now), 15_000);
  });
});

describe('quotaFallback', () => {
  const now = 1_800_000_000_000;

  it('reuses the cached report with its reset clock, noting reason and age', () => {
    const cached = {
      report: report(100, now + 3_600_000),
      fetchedAt: now - 12 * 60_000,
    };
    const fb = quotaFallback(
      'zai',
      'quota endpoint returned HTTP 502',
      cached,
      now,
    );
    assert.equal(fb.report, cached.report);
    assert.equal(
      fb.note,
      'quota endpoint unreachable (quota endpoint returned HTTP 502) - using the cached window (12m old)',
    );
  });

  it('queues synthetically with an unknown reset when nothing is cached', () => {
    const fb = quotaFallback(
      'zai',
      'quota endpoint returned HTTP 502',
      null,
      now,
    );
    assert.equal(hasQuota(fb.report), false);
    const wake = wakeTime(fb.report);
    assert.ok(wake !== null && wake < now);
    assert.match(fb.note, /unknown reset time, checking every 60s/);
  });

  it('ignores a cached report of another provider', () => {
    const cached = { report: report(10, now + 60_000, 'zai'), fetchedAt: now };
    const fb = quotaFallback('anthropic', 'HTTP 502', cached, now);
    assert.equal(fb.report.provider, 'anthropic');
    assert.equal(hasQuota(fb.report), false);
    assert.match(fb.note, /unknown reset time/);
  });

  it('formats cache age compactly', () => {
    assert.equal(formatAge(30_000), 'under a minute');
    assert.equal(formatAge(12 * 60_000), '12m');
    assert.equal(formatAge(125 * 60_000), '2h05m');
  });
});

describe('pollDelay', () => {
  it('sleeps the full distance up to the wake time', () => {
    const now = 1_800_000_000_000;
    const resetAt = now + 3_600_000;
    assert.equal(pollDelay(report(100, resetAt), now), resetAt + 30_000 - now);
  });

  it('floors near wake times at the 15s poll cadence', () => {
    const now = 1_800_000_000_000;
    const resetAt = now - 25_000;
    assert.equal(pollDelay(report(100, resetAt), now), 15_000);
  });

  it('tightens to a 15s poll once the wake time has passed', () => {
    const now = 1_800_000_000_000;
    const resetAt = now - 120_000;
    assert.equal(pollDelay(report(100, resetAt), now), 15_000);
  });

  it('waits the full 60s fallback without a reset time', () => {
    assert.equal(pollDelay(report(100, null), 42), 60_000);
  });
});

describe('shouldFireOptimistically', () => {
  it('fires a minute past the reported reset despite exhaustion', () => {
    const resetAt = 1_800_000_000_000;
    assert.equal(
      shouldFireOptimistically(report(100, resetAt), resetAt + 60_000),
      true,
    );
  });

  it('holds off inside the grace period and before the reset', () => {
    const resetAt = 1_800_000_000_000;
    assert.equal(
      shouldFireOptimistically(report(100, resetAt), resetAt + 59_999),
      false,
    );
    assert.equal(
      shouldFireOptimistically(report(100, resetAt), resetAt - 1),
      false,
    );
  });

  it('never fires optimistically without a reset time', () => {
    assert.equal(
      shouldFireOptimistically(report(100, null), Date.now()),
      false,
    );
  });
});

describe('quotaExhaustedHint', () => {
  it('names the provider, the exhausted windows, and the wake clock', () => {
    const r: QuotaReport = {
      provider: 'anthropic',
      windows: [
        win('5h', 20, Date.now() + 3_600_000),
        win('wk', 100, Date.now() + 7_200_000),
      ],
    };
    assert.match(
      quotaExhaustedHint('anthropic', r),
      /^anthropic quota exhausted \(wk\) - resets \d{2}:\d{2} \(\dh\d{2}m\)\. \/continue to queue a prompt\.$/,
    );
  });

  it('omits windows and clock when the report knows nothing exhausted', () => {
    assert.equal(
      quotaExhaustedHint('zai', null),
      'zai quota exhausted. /continue to queue a prompt.',
    );
    assert.equal(
      quotaExhaustedHint('zai', report(97, Date.now() + 60_000)),
      'zai quota exhausted. /continue to queue a prompt.',
    );
  });
});

type Note = [message: string, level: string];

function continueCtx(provider: string | undefined, sessionId: string) {
  const notes: Note[] = [];
  const widgets: unknown[] = [];
  const ctx = {
    model: provider ? { provider } : undefined,
    modelRegistry: { getApiKeyForProvider: async () => 'key' },
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (message: string, level: string) =>
        void notes.push([message, level]),
      setWidget: (_key: string, lines: unknown) => void widgets.push(lines),
    },
    isIdle: () => true,
  };
  return { ctx, notes, widgets };
}

const persistedQueue = (): unknown => {
  try {
    return JSON.parse(readFileSync(join(agentDir, 'state.json'), 'utf-8'))
      .continue;
  } catch {
    return undefined;
  }
};

const writeQueue = (queue: unknown): void => {
  const file = join(agentDir, 'state.json');
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    // Fresh scratch dir.
  }
  data.continue = queue;
  // Same format as lib/state.ts writes.
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8');
};

/** Anthropic usage body with the weekly window exhausted for a day. */
const exhaustedWeekly = () => ({
  five_hour: {
    utilization: 10,
    resets_at: new Date(Date.now() + 3_600_000).toISOString(),
  },
  seven_day: {
    utilization: 100,
    resets_at: new Date(Date.now() + 86_400_000).toISOString(),
  },
});

describe('continue queue and provider switches', () => {
  const { pi, commands, dispatch } = createPiStub();
  continueExtension(pi);
  const run = (args: string, ctx: unknown) =>
    commands.get('continue').handler(args, ctx);

  before(() => {
    mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(JSON.stringify(exhaustedWeekly()), { status: 200 }),
    );
  });
  afterEach(async () => {
    await dispatch('session_shutdown', {}, continueCtx('anthropic', 's1').ctx);
  });
  after(() => mock.restoreAll());

  it('rejects /continue for a provider without a quota adapter', async () => {
    const { ctx, notes } = continueCtx('openai', 's1');
    await dispatch('session_start', {}, ctx);
    await run('', ctx);
    assert.deepEqual(notes, [['no quota info for openai', 'error']]);
    assert.equal(persistedQueue(), undefined);
  });

  it('cancels the queue when the active provider switches', async () => {
    const { ctx, notes, widgets } = continueCtx('anthropic', 's1');
    await dispatch('session_start', {}, ctx);
    await run('keep going', ctx);
    assert.deepEqual(persistedQueue(), {
      prompt: 'keep going',
      sessionId: 's1',
      provider: 'anthropic',
    });
    assert.match(String((widgets.at(-1) as string[])[0]), /fires/);

    // Another model of the same provider keeps the queue.
    await dispatch('model_select', { model: { provider: 'anthropic' } }, ctx);
    assert.ok(persistedQueue());

    await dispatch('model_select', { model: { provider: 'zai' } }, ctx);
    assert.deepEqual(notes.at(-1), [
      'provider switched - queued /continue cancelled',
      'warning',
    ]);
    assert.equal(persistedQueue(), undefined);
    assert.equal(widgets.at(-1), undefined);
  });

  it('cancels a restored queue persisted for another provider', async () => {
    writeQueue({ prompt: 'p', sessionId: 's2', provider: 'zai' });
    const { ctx, notes } = continueCtx('anthropic', 's2');
    await dispatch('session_start', {}, ctx);
    assert.deepEqual(notes, [
      ['provider switched - queued /continue cancelled', 'warning'],
    ]);
    assert.equal(persistedQueue(), undefined);
  });

  it('cancels a restored queue that recorded no provider', async () => {
    writeQueue({ prompt: 'p', sessionId: 's3' });
    const { ctx, notes } = continueCtx('zai', 's3');
    await dispatch('session_start', {}, ctx);
    assert.deepEqual(notes, [
      ['provider switched - queued /continue cancelled', 'warning'],
    ]);
    assert.equal(persistedQueue(), undefined);
  });

  it("restores a queue persisted for the session's provider", async () => {
    const queue = { prompt: 'p', sessionId: 's4', provider: 'anthropic' };
    writeQueue(queue);
    const { ctx, notes } = continueCtx('anthropic', 's4');
    await dispatch('session_start', {}, ctx);
    assert.deepEqual(notes, [['restoring queued /continue prompt', 'info']]);
    assert.deepEqual(persistedQueue(), queue);
  });

  it("leaves another session's queue dormant", async () => {
    const queue = { prompt: 'p', sessionId: 's5', provider: 'zai' };
    writeQueue(queue);
    const { ctx, notes } = continueCtx('anthropic', 'other');
    await dispatch('session_start', {}, ctx);
    assert.deepEqual(notes, []);
    assert.deepEqual(persistedQueue(), queue);
  });
});
