import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculateContextTokens } from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';
import type {
  QuotaReport,
  QuotaWindow,
} from '../extensions/lib/quota/quota.types.ts';
import {
  computeStats,
  extensionStatusLine,
  formatCountdown,
  formatTokens,
  modelBaseText,
  pwdLineText,
  quotaText,
  statsAndModelLine,
  statsParts,
  usageLines,
  withQuotaOnLine1,
} from '../extensions/stats-footer/index.ts';
import { plainTheme } from './helpers.ts';

const usage = (input: number, output: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
});
const assistantMsg = (u: any, stopReason = 'stop') => ({
  type: 'message',
  message: { role: 'assistant', usage: u, stopReason },
});
const statsCtx = (entries: any[], contextUsage?: any) => ({
  sessionManager: { getEntries: () => entries, getBranch: () => entries },
  getContextUsage: () => contextUsage,
  model: { contextWindow: 128_000 },
});

describe('formatTokens', () => {
  it('keeps raw numbers below 1000 and one decimal below 10k', () => {
    assert.equal(formatTokens(0), '0');
    assert.equal(formatTokens(999), '999');
    assert.equal(formatTokens(1000), '1.0k');
    assert.equal(formatTokens(9999), '10.0k');
  });

  it('switches to M at 1M for I/O counters', () => {
    assert.equal(formatTokens(999_999), '1000k');
    assert.equal(formatTokens(1_000_000), '1.0M');
    assert.equal(formatTokens(9_999_999), '10.0M');
    assert.equal(formatTokens(12_300_000), '12M'); // integer M past 10M, like the built-in footer
    assert.equal(formatTokens(123_000_000), '123M');
  });

  it('shares the k unit until 10M for context pairs', () => {
    assert.equal(formatTokens(1_000_000, 10_000_000), '1000k');
    assert.equal(formatTokens(10_000_000, 10_000_000), '10.0M');
    assert.equal(formatTokens(99_999_999, 10_000_000), '100.0M');
    assert.equal(formatTokens(123_000_000, 10_000_000), '123M');
  });
});

describe('computeStats', () => {
  it('aggregates usage, message, toolResult, and compaction entries', () => {
    const ctx = statsCtx([
      { type: 'usage', usage: usage(100, 50) },
      assistantMsg(usage(200, 100)),
      { type: 'message', message: { role: 'toolResult', usage: usage(10, 0) } },
      { type: 'compaction', usage: usage(5, 5) },
    ]);
    const s = computeStats(ctx as any);
    assert.equal(s.input, 315);
    assert.equal(s.output, 155);
    assert.equal(s.contextTokens, null);
    assert.equal(s.contextWindow, 128_000);
  });

  it('computes the per-step delta from the last two completed calls', () => {
    const ctx = statsCtx(
      [
        assistantMsg(usage(1000, 500)),
        assistantMsg(usage(500, 500), 'aborted'), // skipped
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

  it('reports a null delta until two calls completed', () => {
    const ctx = statsCtx([assistantMsg(usage(100, 50))]);
    assert.equal(computeStats(ctx as any).delta, null);
  });
});

describe('pwdLineText', () => {
  it('shows the last segment, branch, and session name', () => {
    assert.equal(
      pwdLineText('/workspace/ottr-dev', 'main', 'refactor', plainTheme),
      'ottr-dev (main) • refactor',
    );
  });
});

describe('statsParts', () => {
  const base = {
    input: 1234,
    output: 567,
    delta: 89_000,
    contextTokens: 64_000,
    contextWindow: 1_000_000,
    contextPercent: 6.4,
  };

  it('renders I/O, per-step delta, and the context pair', () => {
    const text = statsParts(base as any, plainTheme).join(' | ');
    assert.ok(text.includes('In 1.2k'), text);
    assert.ok(text.includes('Out 567'), text);
    assert.ok(text.includes('▲ 89k'), text);
    assert.ok(text.includes('64k / 1000k'), text);
  });

  it('hides I/O until nonzero and marks unknown context with ?', () => {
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
    assert.equal(parts[0], '? / 1000k');
  });

  it('shows a shrinking context (compaction) as a downward triangle', () => {
    const text = statsParts({ ...base, delta: -5000 } as any, plainTheme).join(
      ' ',
    );
    assert.ok(text.includes('▼ 5.0k'), text);
  });
});

describe('modelBaseText', () => {
  it('renders the model id', () => {
    assert.equal(
      modelBaseText(
        { id: 'glm-5.3', reasoning: false, provider: 'zai' } as any,
        '',
        plainTheme,
      ),
      'glm-5.3',
    );
  });

  it('appends the thinking level for reasoning models', () => {
    assert.equal(
      modelBaseText(
        { id: 'glm-5.3', reasoning: true, provider: 'zai' } as any,
        'high',
        plainTheme,
      ),
      'glm-5.3 • high',
    );
  });

  it('marks absent thinking as off', () => {
    assert.equal(
      modelBaseText(
        { id: 'glm-5.3', reasoning: true, provider: 'zai' } as any,
        '',
        plainTheme,
      ),
      'glm-5.3 • thinking off',
    );
  });

  it('handles a missing model', () => {
    assert.equal(modelBaseText(undefined, '', plainTheme), 'no-model');
  });
});

describe('withQuotaOnLine1', () => {
  it('right-aligns the quota when both sides fit', () => {
    const line = withQuotaOnLine1('ab', 'QR', 10, plainTheme);
    assert.equal(line, 'ab' + ' '.repeat(6) + 'QR');
    assert.equal(visibleWidth(line), 10);
  });

  it('truncates the left side to keep the quota', () => {
    const line = withQuotaOnLine1('abcdefghij', 'QR', 6, plainTheme);
    assert.ok(visibleWidth(line) <= 6, line);
    assert.ok(line.endsWith('QR'), line);
  });

  it('falls back to the quota alone when nothing else fits', () => {
    const line = withQuotaOnLine1('abcdef', 'QRS', 3, plainTheme);
    assert.ok(visibleWidth(line) <= 3, line);
  });
});

describe('statsAndModelLine', () => {
  const model = { id: 'glm-5.3', reasoning: false, provider: 'zai' } as any;

  it('right-aligns the model next to the stats', () => {
    const line = statsAndModelLine(
      ['I: 1', 'C: 2'],
      model,
      '',
      false,
      30,
      plainTheme,
    );
    assert.ok(line.startsWith('I: 1 | C: 2'), line);
    assert.ok(line.endsWith('glm-5.3'), line);
    assert.equal(visibleWidth(line), 30);
  });

  it('prefixes the provider when there is room', () => {
    const line = statsAndModelLine(['S'], model, '', true, 40, plainTheme);
    assert.ok(line.includes('(zai) glm-5.3'), line);
  });

  it('drops the model before dropping the stats', () => {
    const line = statsAndModelLine(['AAAAA'], model, '', false, 7, plainTheme);
    assert.equal(line, 'AAAAA');
  });
});

describe('quotaText', () => {
  const HOUR = 3_600_000;
  const win = (
    label: string,
    percent: number,
    resetAt: number | null,
    blocking = true,
  ): QuotaWindow => ({ label, percent, resetAt, blocking });
  const anthropic = (...windows: QuotaWindow[]): QuotaReport => ({
    provider: 'anthropic',
    windows,
  });
  /** Theme that tags each colored span, to check per-segment colors. */
  const taggedTheme: any = {
    fg: (color: string, text: string) => `<${color}>${text}</>`,
  };
  const bar = (filled: number) =>
    `${'\u25ae'.repeat(filled)}${'\u25af'.repeat(20 - filled)}`;

  it('keeps the 5h bar and appends the weekly window as a compact segment', () => {
    const r = anthropic(
      win('5h', 22, Date.now() + 4 * HOUR),
      win('wk', 13, Date.now() + 50 * HOUR),
    );
    const text = quotaText(r, 'anthropic', false, plainTheme);
    assert.match(
      text,
      new RegExp(
        `^${bar(4)} 22% \\d{2}:\\d{2} \\(\\dh\\d{2}m\\) \u00b7 wk 13%$`,
      ),
    );
  });

  it('colors each segment by its own percentage', () => {
    const r = anthropic(
      win('5h', 10, null),
      win('wk', 85, null),
      win('extra', 60, null),
    );
    assert.equal(
      quotaText(r, 'anthropic', false, taggedTheme),
      `<success>${bar(2)} 10%</><dim> \u00b7 </><error>wk 85%</><dim> \u00b7 </><warning>extra 60%</>`,
    );
  });

  it('collapses to the exhausted weekly window with its reset day and countdown', () => {
    const resetAt = Date.now() + 51 * HOUR + 30 * 60_000;
    const r = anthropic(
      win('5h', 40, Date.now() + HOUR),
      win('wk', 100, resetAt),
    );
    const text = quotaText(r, 'anthropic', false, plainTheme);
    assert.match(
      text,
      /^wk 100% (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{2}:\d{2} \(2d3h\)$/,
    );
    assert.equal(
      quotaText(r, 'anthropic', false, taggedTheme).startsWith(
        '<error>wk 100%',
      ),
      true,
    );
  });

  it('shows an exhausted window without a reset clock when it is unknown', () => {
    const r = anthropic(win('5h', 40, null), win('extra', 100, null));
    assert.equal(quotaText(r, 'anthropic', false, plainTheme), 'extra 100%');
  });

  it('keeps only the primary segment in the narrow layout', () => {
    const r = anthropic(win('5h', 50, null), win('wk', 13, null));
    assert.equal(
      quotaText(r, 'anthropic', false, plainTheme, true),
      `${bar(10)} 50%`,
    );
  });

  it('leaves non-blocking windows out of the footer', () => {
    const r: QuotaReport = {
      provider: 'zai',
      windows: [
        win('5h', 0, null),
        win('monthly', 100, Date.now() + HOUR, false),
      ],
    };
    assert.equal(quotaText(r, 'zai', false, plainTheme), `${bar(0)} 0%`);
  });

  it('dims stale data with a marker', () => {
    const r = anthropic(win('5h', 10, null), win('wk', 85, null));
    assert.equal(
      quotaText(r, 'anthropic', true, taggedTheme),
      `<dim>${bar(2)} 10% \u00b7 wk 85%*</>`,
    );
  });

  it('hides without an adapter, a report, or a report for the active provider', () => {
    const r = anthropic(win('5h', 10, null));
    assert.equal(
      quotaText({ ...r, provider: 'openai' }, 'openai', false, plainTheme),
      '',
    );
    assert.equal(quotaText(null, 'anthropic', false, plainTheme), '');
    assert.equal(quotaText(r, 'zai', false, plainTheme), '');
    assert.equal(quotaText(r, undefined, false, plainTheme), '');
  });
});

describe('formatCountdown', () => {
  it('uses hours and minutes within a day and days and hours beyond', () => {
    assert.equal(formatCountdown(Date.now() + 45 * 60_000), '45m');
    assert.equal(
      formatCountdown(Date.now() + 4 * 3_600_000 + 2 * 60_000 + 30_000),
      '4h03m',
    );
    assert.equal(formatCountdown(Date.now() + 27 * 3_600_000 + 30_000), '1d3h');
    assert.equal(formatCountdown(Date.now() - 1_000), 'resetting');
  });
});

describe('usageLines', () => {
  const now = Date.now();

  it('lists the plan and every window with units and resets', () => {
    const monthlyReset = now + 20 * 86_400_000;
    const lines = usageLines(
      {
        provider: 'zai',
        plan: 'lite',
        windows: [
          {
            label: '5h',
            percent: 42,
            resetAt: now + 2 * 3_600_000,
            blocking: true,
          },
          {
            label: 'monthly',
            percent: 10,
            resetAt: monthlyReset,
            blocking: false,
            used: 100,
            total: 1000,
          },
        ],
      },
      now,
    );
    assert.equal(lines[0], 'zai quota');
    assert.equal(lines[1], 'plan: lite');
    assert.match(lines[2], /^5h: 42% used, resets \d{2}:\d{2} \(2h00m\)$/);
    assert.equal(
      lines[3],
      `monthly: 10% used (100/1000), resets ${new Date(monthlyReset).toLocaleString()}`,
    );
  });

  it('skips the plan and reset when unknown', () => {
    assert.deepEqual(
      usageLines(
        {
          provider: 'anthropic',
          windows: [
            { label: 'extra', percent: 33.4, resetAt: null, blocking: true },
          ],
        },
        now,
      ),
      ['anthropic quota', 'extra: 33% used'],
    );
  });
});

describe('extensionStatusLine', () => {
  it('sorts statuses and collapses whitespace', () => {
    const statuses = new Map([
      ['b', 'ok\n\nmany   spaces'],
      ['a', 'fine'],
    ]);
    assert.equal(
      extensionStatusLine(statuses, 80, plainTheme),
      'fine ok many spaces',
    );
  });

  it('returns undefined when there are no statuses', () => {
    assert.equal(extensionStatusLine(new Map(), 80, plainTheme), undefined);
  });
});
