/**
 * Shared quota monitor - one poll loop, many listeners.
 *
 * stats-footer (renders the quota bars) and /continue (fires queued
 * prompts) both need quota data; polling independently doubles the
 * requests and lets their views drift apart. The monitor polls only the
 * active provider, set with setProvider (pi resolves the API key, so
 * OAuth refresh stays pi's job); switching providers drops all in-memory
 * state. Providers without a quota adapter leave the monitor idle.
 * Events:
 * - "report": every successful fetch (fresh data for footers/widgets).
 * - "reset": a blocking window rolled over - its reset time moved, it
 *   closed after a reset, or headroom returned. Verify with hasQuota
 *   before acting: another session may already have burned the new window.
 * - "error": a fetch failed (retry is internal).
 *
 * While at least one listener is subscribed the monitor polls on an
 * adaptive cadence: every 5 minutes with headroom, at most every minute
 * while a blocking window reads exhausted (the reset can shift), and
 * every 15s from just before a reported reset until the endpoint rolls
 * the window over. With no listeners all timers stop. jiti shares one
 * module instance across extensions, so `quotaMonitor` is a true
 * process-wide singleton.
 *
 * Every successful fetch also persists the report (plus fetch time) to
 * the shared state store under a per-provider key, and getCachedReport
 * reads through to that cache when this process has not fetched anything
 * itself - so pi sessions and processes share the last known quota
 * across restarts.
 */

import { EventEmitter } from "node:events";
import { getQuotaAdapter } from "./quota/quota-registry.ts";
import { quotaRetryDelay } from "./quota/quota.errors.ts";
import { fetchQuotaReport, type QuotaKeySource } from "./quota/quota.service.ts";
import type { QuotaAdapter, QuotaReport, QuotaWindow } from "./quota/quota.types.ts";
import { hasQuota, wakeTime } from "./quota/quota.utils.ts";
import { state, type StateStore } from "./state.ts";

/** Tight cadence through a pending or just-passed reset. */
export const QUOTA_POLL_MIN_MS = 15_000;
/** Relaxed cadence with headroom. */
export const QUOTA_POLL_MAX_MS = 5 * 60_000;
/** Cadence cap while a blocking window reads exhausted. */
export const QUOTA_EXHAUSTED_POLL_MS = 60_000;
/** Delay before retrying after a failed fetch (longer when the endpoint
 * sends Retry-After). */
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
  /** The provider being polled, or null when none is supported. */
  getProvider(): string | null;
  /** Subscribe to an event; returns an unsubscribe function. The first
   * subscription starts the poll loop, the last unsubscribe stops it. */
  on<K extends keyof QuotaEventMap>(
    event: K,
    listener: (...args: QuotaEventMap[K]) => void,
  ): () => void;
  /** Ask for an immediate re-check (no-op while one is in flight). */
  refresh(): void;
  /** The most recent successful report, or null before the first. */
  getReport(): QuotaReport | null;
  /** The most recent successful report plus when it was fetched - the
   * pair a caller needs to judge staleness when a fresh fetch fails.
   * Reads through to the shared persistent cache when this process has
   * not fetched anything itself, so other sessions' data counts too. */
  getCachedReport(): CachedQuota | null;
};

const CLOSED_WINDOW = { percent: 0, resetAt: null };

/** True when `next` shows the window the rollover already passed. */
function didWindowReset(
  p: QuotaWindow,
  n: Pick<QuotaWindow, "percent" | "resetAt">,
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

/**
 * How long to wait before the next poll, given the freshest report. Aims
 * 30s past the relevant reset (the wake time when exhausted, otherwise the
 * soonest blocking reset), clamped to [15s, 5min]; while exhausted it never
 * waits longer than a minute because the reset can shift at any time. A
 * null report (nothing known yet) checks at once.
 */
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

/** State-store key for a provider's persisted quota cache (shared across
 * all pi sessions and processes on the machine). */
const cacheKey = (provider: string): string => `quota:${provider}:cache`;

function isQuotaWindow(w: any): boolean {
  return (
    w !== null &&
    typeof w === "object" &&
    typeof w.label === "string" &&
    typeof w.percent === "number" &&
    typeof w.blocking === "boolean" &&
    (w.resetAt === null || typeof w.resetAt === "number")
  );
}

/** Read and validate the persisted cache entry: anything corrupt,
 * misshapen, for another provider, or older than the TTL reads as absent. */
function readPersistedCache(
  store: StateStore,
  provider: string,
  now: number,
): CachedQuota | null {
  const raw = store.getItem<CachedQuota>(cacheKey(provider));
  if (raw === null || typeof raw !== "object") return null;
  const { report, fetchedAt } = raw;
  if (
    typeof fetchedAt !== "number" ||
    !report ||
    typeof report !== "object" ||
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
    emitter.listenerCount("report") +
    emitter.listenerCount("reset") +
    emitter.listenerCount("error");

  const emit = (
    event: keyof QuotaEventMap,
    ...args: unknown[]
  ): void => {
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
      emit("error", err instanceof Error ? err : new Error(String(err)));
      if (listeners() > 0) schedule(quotaRetryDelay(err, QUOTA_RETRY_MS));
      return;
    }
    if (started !== generation) return;
    inFlight = false;
    const previous = last;
    last = report;
    lastAt = now();
    emit("report", report);
    if (previous && didQuotaReset(previous, report)) {
      emit("reset", report, previous);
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
      return adapter ? readPersistedCache(store, adapter.provider, now()) : null;
    },
  };
}

/** Shared monitor over the live endpoints (one poll loop per process). */
export const quotaMonitor: QuotaMonitor = createQuotaMonitor();

/** Point the shared monitor at the active provider, with pi's model
 * registry resolving its key. */
export function trackQuotaProvider(
  provider: string | undefined,
  keys: QuotaKeySource,
): void {
  quotaMonitor.setProvider(provider, async () =>
    provider ? keys.getApiKeyForProvider(provider) : undefined,
  );
}
