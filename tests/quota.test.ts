import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import {
  anthropicQuotaAdapter,
  fetchAnthropicQuotaReport,
  isAnthropicQuotaError,
  parseAnthropicUsageBody,
} from '../extensions/lib/quota/anthropic.service.ts';
import {
  parseRetryAfter,
  QuotaFetchError,
  quotaRetryDelay,
} from '../extensions/lib/quota/quota.errors.ts';
import { getQuotaAdapter } from '../extensions/lib/quota/quota-registry.ts';
import { fetchQuotaReport } from '../extensions/lib/quota/quota.service.ts';
import type {
  QuotaReport,
  QuotaWindow,
} from '../extensions/lib/quota/quota.types.ts';
import {
  exhaustedWindows,
  hasQuota,
  wakeTime,
} from '../extensions/lib/quota/quota.utils.ts';
import {
  fetchZaiQuotaReport,
  isZaiQuotaError,
  parseZaiQuotaBody,
  zaiQuotaAdapter,
} from '../extensions/lib/quota/zai.service.ts';
import { createStateStore } from '../extensions/lib/state.ts';

const tempStore = () =>
  createStateStore(join(mkdtempSync(join(tmpdir(), 'quota-')), 'state.json'));

const win = (
  label: string,
  percent: number,
  resetAt: number | null,
  blocking = true,
): QuotaWindow => ({ label, percent, resetAt, blocking });

const report = (...windows: QuotaWindow[]): QuotaReport => ({
  provider: 'test',
  windows,
});

/** Real /api/oauth/usage response (trimmed). */
const ANTHROPIC_SAMPLE = {
  five_hour: {
    utilization: 0.0,
    resets_at: '2026-10-20T15:59:59.654369+00:00',
  },
  seven_day: {
    utilization: 13.0,
    resets_at: '2026-10-24T12:59:59.654388+00:00',
  },
  seven_day_opus: null,
  extra_usage: {
    is_enabled: false,
    monthly_limit: 0,
    used_credits: 0.0,
    utilization: null,
    currency: 'SGD',
  },
};

describe('hasQuota / exhaustedWindows / wakeTime', () => {
  it('counts a fresh window (0%, no reset) as available', () => {
    const r = report(win('5h', 0, null));
    assert.equal(hasQuota(r), true);
    assert.deepEqual(exhaustedWindows(r), []);
    assert.equal(wakeTime(r), null);
  });

  it('ignores exhausted non-blocking windows', () => {
    const r = report(win('5h', 40, 1_000), win('monthly', 100, 9_000, false));
    assert.equal(hasQuota(r), true);
    assert.equal(wakeTime(r), null);
  });

  it('is exhausted when any blocking window reaches 100%', () => {
    const r = report(win('5h', 20, 1_000), win('wk', 100, 5_000));
    assert.equal(hasQuota(r), false);
    assert.deepEqual(
      exhaustedWindows(r).map((w) => w.label),
      ['wk'],
    );
    assert.equal(wakeTime(r), 5_000);
  });

  it('wakes at the latest reset among exhausted windows', () => {
    const r = report(
      win('5h', 100, 1_000),
      win('wk', 100, 5_000),
      win('x', 50, 9_000),
    );
    assert.equal(wakeTime(r), 5_000);
  });

  it("has no wake time when an exhausted window's reset is unknown", () => {
    const r = report(win('5h', 100, 1_000), win('extra', 100, null));
    assert.equal(wakeTime(r), null);
  });
});

describe('zai quota', () => {
  const T = 1_800_000_000_000;

  it('parses the 5h and monthly windows', () => {
    const r = parseZaiQuotaBody({
      data: {
        level: 'lite',
        limits: [
          { type: 'TOKENS_LIMIT', percentage: 42, nextResetTime: T },
          {
            type: 'TIME_LIMIT',
            percentage: 10,
            currentValue: 100,
            usage: 1000,
            nextResetTime: T + 9_000,
          },
        ],
      },
    });
    assert.deepEqual(r, {
      provider: 'zai',
      plan: 'lite',
      windows: [
        { label: '5h', percent: 42, resetAt: T, blocking: true },
        {
          label: 'monthly',
          percent: 10,
          resetAt: T + 9_000,
          blocking: false,
          used: 100,
          total: 1000,
        },
      ],
    });
  });

  it("reads a fresh window as 0% with no reset, never borrowing the period's", () => {
    const r = parseZaiQuotaBody({
      data: {
        limits: [
          { type: 'TOKENS_LIMIT', percentage: null },
          { type: 'TIME_LIMIT', percentage: 5, nextResetTime: T + 9_000 },
        ],
      },
    });
    assert.deepEqual(r.windows[0], {
      label: '5h',
      percent: 0,
      resetAt: null,
      blocking: true,
    });
    assert.equal(r.plan, undefined);
    assert.equal(hasQuota(r), true);
  });

  it('omits the monthly window without a period percentage', () => {
    const r = parseZaiQuotaBody({
      data: {
        limits: [{ type: 'TOKENS_LIMIT', percentage: 100, nextResetTime: T }],
      },
    });
    assert.deepEqual(
      r.windows.map((w) => w.label),
      ['5h'],
    );
    assert.equal(hasQuota(r), false);
    assert.equal(wakeTime(r), T);
  });

  it('throws on an unexpected shape', () => {
    assert.throws(
      () => parseZaiQuotaBody({ data: { limits: [] } }),
      /unexpected/,
    );
    assert.throws(() => parseZaiQuotaBody(null), /unexpected/);
  });

  it('detects quota errors by code or wrapped text', () => {
    assert.equal(isZaiQuotaError('429 {"code": "1308", "message": "x"}'), true);
    assert.equal(isZaiQuotaError('Usage limit\n  reached for 5 hour.'), true);
    assert.equal(isZaiQuotaError('429 Too Many Requests'), false);
    assert.equal(
      zaiQuotaAdapter.isQuotaError('usage limit reached', null),
      true,
    );
  });

  it('matches a quota 429 wrapped mid-code but not a plain 429 code', () => {
    const wrapped = [
      'Error: 429: {"code":"13',
      '08","message":"Usage limit ',
      'reached for 5 hour. Your limit will reset at 2026-10-14 01:47:09"}',
    ].join('\n');
    assert.equal(isZaiQuotaError(wrapped), true);
    assert.equal(
      isZaiQuotaError(
        'Error: 429: {"code":"429","message":"Too many requests"}',
      ),
      false,
    );
    assert.equal(isZaiQuotaError('Error: tool bash exited with code 1'), false);
    assert.equal(isZaiQuotaError(''), false);
  });
});

describe('anthropic quota', () => {
  it('parses the real usage sample', () => {
    const r = parseAnthropicUsageBody(ANTHROPIC_SAMPLE);
    assert.deepEqual(r, {
      provider: 'anthropic',
      windows: [
        {
          label: '5h',
          percent: 0,
          resetAt: Date.parse('2026-10-20T15:59:59.654369+00:00'),
          blocking: true,
        },
        {
          label: 'wk',
          percent: 13,
          resetAt: Date.parse('2026-10-24T12:59:59.654388+00:00'),
          blocking: true,
        },
      ],
    });
    assert.equal(hasQuota(r), true);
  });

  it('adds an extra window when extra usage is enabled', () => {
    const r = parseAnthropicUsageBody({
      ...ANTHROPIC_SAMPLE,
      extra_usage: {
        is_enabled: true,
        monthly_limit: 50,
        used_credits: 25,
        utilization: null,
      },
    });
    assert.deepEqual(r.windows[2], {
      label: 'extra',
      percent: 50,
      resetAt: null,
      blocking: true,
      used: 25,
      total: 50,
    });
    const reported = parseAnthropicUsageBody({
      ...ANTHROPIC_SAMPLE,
      extra_usage: {
        is_enabled: true,
        monthly_limit: 50,
        used_credits: 50,
        utilization: 100,
      },
    });
    assert.equal(reported.windows[2].percent, 100);
    assert.equal(hasQuota(reported), false);
    assert.equal(wakeTime(reported), null);
  });

  it('reads a missing utilization or reset as 0% / unknown', () => {
    const r = parseAnthropicUsageBody({
      five_hour: null,
      seven_day: { utilization: null, resets_at: null },
    });
    assert.deepEqual(r.windows, [
      { label: 'wk', percent: 0, resetAt: null, blocking: true },
    ]);
  });

  it('throws on an unexpected shape', () => {
    assert.throws(
      () => parseAnthropicUsageBody({ five_hour: null, seven_day: null }),
      /unexpected/,
    );
    assert.throws(
      () => parseAnthropicUsageBody({ error: 'nope' }),
      /unexpected/,
    );
  });

  it('counts 429 / rate limit errors only when a blocking window is exhausted', () => {
    const exhausted = report(win('5h', 100, 1_000));
    const available = report(win('5h', 99, 1_000));
    assert.equal(
      isAnthropicQuotaError('429 Too Many Requests', exhausted),
      true,
    );
    assert.equal(
      isAnthropicQuotaError('{"type":"rate_limit_error"}', exhausted),
      true,
    );
    assert.equal(isAnthropicQuotaError('Rate\n  limited', exhausted), true);
    assert.equal(
      isAnthropicQuotaError('429 Too Many Requests', available),
      false,
    );
    assert.equal(isAnthropicQuotaError('429 Too Many Requests', null), false);
    assert.equal(isAnthropicQuotaError('500 overloaded', exhausted), false);
  });
});

describe('quota fetch', () => {
  afterEach(() => mock.restoreAll());

  it('calls the anthropic usage endpoint with the OAuth headers', async () => {
    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(JSON.stringify(ANTHROPIC_SAMPLE), { status: 200 }),
    );
    const r = await fetchAnthropicQuotaReport('tok');
    assert.equal(r.windows.length, 2);
    const [url, init] = fetchMock.mock.calls[0].arguments as [
      string,
      RequestInit,
    ];
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
    assert.deepEqual(init.headers, {
      Authorization: 'Bearer tok',
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.280',
    });
    assert.ok(init.signal);
  });

  it('calls the zai quota endpoint with the API key', async () => {
    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 3 }] },
          }),
          { status: 200 },
        ),
    );
    const r = await fetchZaiQuotaReport('key');
    assert.equal(r.windows[0].percent, 3);
    const [url, init] = fetchMock.mock.calls[0].arguments as [
      string,
      RequestInit,
    ];
    assert.equal(url, 'https://api.z.ai/api/monitor/usage/quota/limit');
    assert.deepEqual(init.headers, { Authorization: 'Bearer key' });
  });

  it('rejects non-OK responses', async () => {
    mock.method(
      globalThis,
      'fetch',
      async () => new Response('', { status: 401 }),
    );
    await assert.rejects(fetchAnthropicQuotaReport('tok'), /HTTP 401/);
    await assert.rejects(fetchZaiQuotaReport('key'), /HTTP 401/);
  });

  it('carries Retry-After on rate-limited responses', async () => {
    mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response('', { status: 429, headers: { 'retry-after': '284' } }),
    );
    await assert.rejects(fetchAnthropicQuotaReport('tok'), (err: unknown) => {
      assert.ok(err instanceof QuotaFetchError);
      assert.equal(err.retryAfterMs, 284_000);
      assert.match(err.message, /HTTP 429 \(retry after 284s\)/);
      return true;
    });
  });
});

describe('Retry-After', () => {
  it('parses delta seconds and HTTP dates', () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    assert.equal(parseRetryAfter('30', now), 30_000);
    assert.equal(parseRetryAfter('0', now), 0);
    assert.equal(parseRetryAfter('Tue, 20 Oct 2026 12:01:00 GMT', now), 60_000);
    assert.equal(parseRetryAfter('Tue, 20 Oct 2026 11:00:00 GMT', now), 0);
    assert.equal(parseRetryAfter(null, now), null);
    assert.equal(parseRetryAfter('soon', now), null);
  });

  it('waits the longer of the fallback and Retry-After', () => {
    assert.equal(
      quotaRetryDelay(new QuotaFetchError('x', 284_000), 60_000),
      284_000,
    );
    assert.equal(quotaRetryDelay(new QuotaFetchError('x', 0), 60_000), 60_000);
    assert.equal(quotaRetryDelay(new QuotaFetchError('x'), 60_000), 60_000);
    assert.equal(quotaRetryDelay(new Error('x'), 60_000), 60_000);
  });
});

describe('fetchQuotaReport', () => {
  const fake = (calls: string[]) => ({
    provider: 'fake',
    fetchReport: async (key: string) => {
      calls.push(key);
      return report(win('5h', 1, null));
    },
    isQuotaError: () => false,
  });

  it("fetches with the key pi resolves for the adapter's provider", async () => {
    const calls: string[] = [];
    const asked: string[] = [];
    const r = await fetchQuotaReport(
      fake(calls),
      {
        getApiKeyForProvider: async (provider) => {
          asked.push(provider);
          return 'secret';
        },
      },
      tempStore(),
    );
    assert.equal(r.windows[0].percent, 1);
    assert.deepEqual(asked, ['fake']);
    assert.deepEqual(calls, ['secret']);
  });

  it('rejects without a key and never calls the endpoint', async () => {
    const calls: string[] = [];
    await assert.rejects(
      fetchQuotaReport(
        fake(calls),
        { getApiKeyForProvider: async () => undefined },
        tempStore(),
      ),
      /no API key for fake/,
    );
    assert.deepEqual(calls, []);
  });

  it('backs off across callers until Retry-After passes', async () => {
    const store = tempStore();
    const clock = { t: 1_000_000 };
    const keys = { getApiKeyForProvider: async () => 'secret' };
    let calls = 0;
    let limited = true;
    const adapter = {
      provider: 'fake',
      fetchReport: async () => {
        calls++;
        if (limited) throw new QuotaFetchError('HTTP 429', 300_000);
        return report(win('5h', 1, null));
      },
      isQuotaError: () => false,
    };
    const fetchNow = () =>
      fetchQuotaReport(adapter, keys, store, () => clock.t);

    await assert.rejects(fetchNow(), /HTTP 429/);
    assert.equal(calls, 1);

    limited = false;
    clock.t += 299_000;
    await assert.rejects(fetchNow(), (err: unknown) => {
      assert.ok(err instanceof QuotaFetchError);
      assert.equal(err.retryAfterMs, 1_000);
      assert.match(err.message, /rate limited \(retry after 1s\)/);
      return true;
    });
    assert.equal(calls, 1);

    clock.t += 1_000;
    assert.equal((await fetchNow()).windows[0].percent, 1);
    assert.equal(calls, 2);
  });
});

describe('getQuotaAdapter', () => {
  it('resolves the supported providers', () => {
    assert.equal(getQuotaAdapter('zai'), zaiQuotaAdapter);
    assert.equal(getQuotaAdapter('anthropic'), anthropicQuotaAdapter);
  });

  it('returns undefined for unsupported or missing providers', () => {
    assert.equal(getQuotaAdapter('openai'), undefined);
    assert.equal(getQuotaAdapter('constructor'), undefined);
    assert.equal(getQuotaAdapter(undefined), undefined);
  });
});
