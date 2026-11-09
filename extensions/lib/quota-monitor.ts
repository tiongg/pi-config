/**
 * Shared quota monitor: one poll loop for every extension (stats-footer, /continue) so
 * they do not double the requests or drift apart. jiti shares one module instance across
 * extensions, so `quotaMonitor` is a process-wide singleton. Polls only while a listener
 * is subscribed. On "reset", verify with hasQuota before acting: another session may
 * already have burned the new window. Successful reports persist to the shared state
 * store, so other sessions and restarts can read them via getCachedReport.
 */

import { EventEmitter } from 'node:events';
import { getQuotaAdapter } from './quota/quota-registry.ts';
import { quotaRetryDelay } from './quota/quota.errors.ts';
import {
  fetchQuotaReport,
  type QuotaKeySource,
} from './quota/quota.service.ts';
import type {
  QuotaAdapter,
  QuotaReport,
  QuotaWindow,
} from './quota/quota.types.ts';
import { hasQuota, wakeTime } from './quota/quota.utils.ts';
import { state, type StateStore } from './state.ts';

export const QUOTA_POLL_MIN_MS = 15_000;
export const QUOTA_POLL_MAX_MS = 5 * 60_000;
export const QUOTA_EXHAUSTED_POLL_MS = 60_000;
export const QUOTA_RETRY_MS = 60_000;
/** Buffer past a reported reset before the endpoint is expected to roll. */
const RESET_BUFFER_MS = 30_000;
/** Reset-time drift below this is endpoint noise, not a rollover. */
const RESET_JITTER_MS = 60_000;
/** A cached report older than one 5-hour window describes a window that
 * has certainly rolled over; not worth falling back to. */
export const QUOTA_CACHE_TTL_MS = 6 * 3_600_000;

export type CachedQuota = { report: QuotaReport; fetchedAt: number };

export type QuotaApiKeyGetter = () => Promise<string | undefined>;

export type QuotaEventMap = {
  report: [report: QuotaReport];
  reset: [report: QuotaReport, previous: QuotaReport];
  error: [error: Error];
};

export type QuotaMonitor = {
  /** Poll `provider` from now on, fetching with the key from `getApiKey`.
   * A different provider drops the in-memory report; an unsupported or
   * undefined provider stops polling. */
  setProvider(provider: string | undefined, getApiKey: QuotaApiKeyGetter): void;
  getProvider(): string | null;
  /** The first subscription starts the poll loop, the last unsubscribe stops it. */
  on<K extends keyof QuotaEventMap>(
    event: K,
    listener: (...args: QuotaEventMap[K]) => void,
  ): () => void;
  /** Ask for an immediate re-check (no-op while one is in flight). */
  refresh(): void;
  getReport(): QuotaReport | null;
  /** Falls back to the shared persistent cache when this process has not fetched anything, so other sessions' data counts too. */
  getCachedReport(): CachedQuota | null;
};

const CLOSED_WINDOW = { percent: 0, resetAt: null };

function didWindowReset(
  p: QuotaWindow,
  n: Pick<QuotaWindow, 'percent' | 'resetAt'>,
): boolean {
  if (p.percent >= 100 && n.percent < 100) return true;
  if (p.resetAt === null) return false;
  if (n.resetAt === null) return true;
  return Math.abs(n.resetAt - p.resetAt) > RESET_JITTER_MS;
}

/**
 * True when `next` shows a blocking window the reset already rolled over.
 * Endpoints roll in three shapes: the old reset time is replaced by a
 * later one (something already consumed the new window), the window
 * closes entirely (0% with no reset time until usage reopens it, or the
 * window disappears), or headroom returns while the reported clock stays
 * put.
 */
export function didQuotaReset(
  previous: QuotaReport,
  next: QuotaReport,
): boolean {
  return previous.windows.some(
    (p) =>
      p.blocking &&
      didWindowReset(
        p,
        next.windows.find((n) => n.label === p.label) ?? CLOSED_WINDOW,
      ),
  );
}

const clampPoll = (target: number, now: number): number =>
  Math.min(
    Math.max(target + RESET_BUFFER_MS - now, QUOTA_POLL_MIN_MS),
    QUOTA_POLL_MAX_MS,
  );

/** Aims 30s past the relevant reset, clamped to [15s, 5min]; while exhausted, capped at a minute because the reset can shift at any time. */
export function nextQuotaPollDelay(
  report: QuotaReport | null,
  now: number,
): number {
  if (!report) return 0;
  if (!hasQuota(report)) {
    const wake = wakeTime(report);
    return wake === null
      ? QUOTA_EXHAUSTED_POLL_MS
      : Math.min(clampPoll(wake, now), QUOTA_EXHAUSTED_POLL_MS);
  }
  const resets = report.windows
    .filter((w) => w.blocking && w.resetAt !== null)
    .map((w) => w.resetAt as number);
  return resets.length > 0
    ? clampPoll(Math.min(...resets), now)
    : QUOTA_POLL_MAX_MS;
}

const cacheKey = (provider: string): string => `quota:${provider}:cache`;

function isQuotaWindow(w: any): boolean {
  return (
    w !== null &&
    typeof w === 'object' &&
    typeof w.label === 'string' &&
    typeof w.percent === 'number' &&
    typeof w.blocking === 'boolean' &&
    (w.resetAt === null || typeof w.resetAt === 'number')
  );
}

function readPersistedCache(
  store: StateStore,
  provider: string,
  now: number,
): CachedQuota | null {
  const raw = store.getItem<CachedQuota>(cacheKey(provider));
  if (raw === null || typeof raw !== 'object') return null;
  const { report, fetchedAt } = raw;
  if (
    typeof fetchedAt !== 'number' ||
    !report ||
    typeof report !== 'object' ||
    report.provider !== provider ||
    !Array.isArray(report.windows) ||
    !report.windows.every(isQuotaWindow)
  ) {
    return null;
  }
  return now - fetchedAt <= QUOTA_CACHE_TTL_MS ? { report, fetchedAt } : null;
}

export function createQuotaMonitor(
  getAdapter: (provider: string) => QuotaAdapter | undefined = getQuotaAdapter,
  now: () => number = Date.now,
  store: StateStore = state,
): QuotaMonitor {
  const emitter = new EventEmitter();
  let adapter: QuotaAdapter | null = null;
  let getApiKey: QuotaApiKeyGetter = async () => undefined;
  let last: QuotaReport | null = null;
  let lastAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  // Bumped on every provider switch so a fetch started for the previous
  // provider cannot land in the new provider's state.
  let generation = 0;

  const listeners = () =>
    emitter.listenerCount('report') +
    emitter.listenerCount('reset') +
    emitter.listenerCount('error');

  const emit = (event: keyof QuotaEventMap, ...args: unknown[]): void => {
    try {
      emitter.emit(event, ...args);
    } catch (err) {
      // A listener bug must never kill the shared poll loop.
      console.log(
        `[quota-monitor] ${event} listener failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  };

  const schedule = (delay: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void check();
    }, delay);
  };

  const stop = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const fetchActive = (active: QuotaAdapter): Promise<QuotaReport> =>
    fetchQuotaReport(active, { getApiKeyForProvider: getApiKey }, store, now);

  const check = async (): Promise<void> => {
    const active = adapter;
    if (inFlight || !active) return;
    inFlight = true;
    const started = generation;
    let report: QuotaReport;
    try {
      report = await fetchActive(active);
    } catch (err) {
      if (started !== generation) return;
      inFlight = false;
      emit('error', err instanceof Error ? err : new Error(String(err)));
      if (listeners() > 0) schedule(quotaRetryDelay(err, QUOTA_RETRY_MS));
      return;
    }
    if (started !== generation) return;
    inFlight = false;
    const previous = last;
    last = report;
    lastAt = now();
    emit('report', report);
    if (previous && didQuotaReset(previous, report)) {
      emit('reset', report, previous);
    }
    try {
      store.setItem(cacheKey(active.provider), { report, fetchedAt: lastAt });
    } catch {
      // A failed cache write must never kill the poll loop.
    }
    if (listeners() > 0) schedule(nextQuotaPollDelay(report, now()));
  };

  return {
    setProvider(provider, keyGetter) {
      getApiKey = keyGetter;
      const next = (provider && getAdapter(provider)) || null;
      if (next?.provider === adapter?.provider) return;
      adapter = next;
      generation++;
      inFlight = false;
      last = null;
      lastAt = 0;
      stop();
      if (adapter && listeners() > 0) schedule(0);
    },
    getProvider: () => adapter?.provider ?? null,
    on(event, listener) {
      emitter.on(event, listener);
      // A first (or re-)subscription with missing or stale data checks at
      // once; otherwise the cached report keeps driving the cadence.
      if (adapter && !timer && !inFlight) {
        schedule(
          last && now() - lastAt < QUOTA_POLL_MAX_MS
            ? nextQuotaPollDelay(last, now())
            : 0,
        );
      }
      return () => {
        emitter.off(event, listener);
        if (listeners() === 0) stop();
      };
    },
    refresh() {
      if (!inFlight) void check();
    },
    getReport: () => last,
    getCachedReport: () => {
      if (last) return { report: last, fetchedAt: lastAt };
      return adapter
        ? readPersistedCache(store, adapter.provider, now())
        : null;
    },
  };
}

export const quotaMonitor: QuotaMonitor = createQuotaMonitor();

export function trackQuotaProvider(
  provider: string | undefined,
  keys: QuotaKeySource,
): void {
  quotaMonitor.setProvider(provider, async () =>
    provider ? keys.getApiKeyForProvider(provider) : undefined,
  );
}
