/**
 * Shared GLM quota monitor - one poll loop, many listeners.
 *
 * stats-footer (renders the window bar) and /continue (fires queued
 * prompts) both need quota data; polling independently doubles the
 * requests and lets their views drift apart. This module wraps the zai
 * quota client in a small event emitter:
 * - "report": every successful fetch (fresh data for footers/widgets).
 * - "reset": the 5-hour window rolled over - identity changed, it closed
 *   after a reset, or headroom returned. Verify with hasWindowQuota
 *   before acting: another session may already have burned the new window.
 * - "error": a fetch failed (retry is internal).
 *
 * While at least one listener is subscribed the monitor polls on an
 * adaptive cadence: every 5 minutes mid-window with headroom, at most
 * every minute while the window reads exhausted (the reset can shift),
 * and every 15s from just before a reported reset until the endpoint
 * rolls the window over. With no listeners all timers stop. jiti shares
 * one module instance across extensions, so `quotaMonitor` is a true
 * process-wide singleton.
 */

import { EventEmitter } from "node:events";
import { fetchZaiQuotaReport, type ZaiQuotaReport } from "./zai-utils.ts";

/** Tight cadence through a pending or just-passed reset. */
export const QUOTA_POLL_MIN_MS = 15_000;
/** Relaxed cadence mid-window with headroom. */
export const QUOTA_POLL_MAX_MS = 5 * 60_000;
/** Cadence cap while the window reads exhausted. */
export const QUOTA_EXHAUSTED_POLL_MS = 60_000;
/** Delay before retrying after a failed fetch. */
export const QUOTA_RETRY_MS = 60_000;
/** Buffer past a reported reset before the endpoint is expected to roll. */
const RESET_BUFFER_MS = 30_000;

export type QuotaEventMap = {
  report: [report: ZaiQuotaReport];
  reset: [report: ZaiQuotaReport, previous: ZaiQuotaReport];
  error: [error: Error];
}

export type QuotaMonitor = {
  /** Subscribe to an event; returns an unsubscribe function. The first
   * subscription starts the poll loop, the last unsubscribe stops it. */
  on<K extends keyof QuotaEventMap>(
    event: K,
    listener: (...args: QuotaEventMap[K]) => void,
  ): () => void;
  /** Ask for an immediate re-check (no-op while one is in flight). */
  refresh(): void;
  /** The most recent successful report, or null before the first. */
  getReport(): ZaiQuotaReport | null;
}

/**
 * True when `next` shows a window the reset already rolled over. The
 * endpoint rolls in three shapes: the old reset time is replaced by a
 * later one (something already consumed the new window), the window
 * closes entirely (0% with no reset time until usage reopens it), or -
 * rarely - headroom returns while the reported clock stays put.
 */
export function didQuotaReset(
  previous: ZaiQuotaReport,
  next: ZaiQuotaReport,
): boolean {
  const p = previous.window;
  const n = next.window;
  if (p.resetAt === null) return false;
  if (n.resetAt === null) return true;
  if (p.resetAt !== n.resetAt) return true;
  return p.percent >= 100 && n.percent < 100;
}

/**
 * How long to wait before the next poll, given the freshest report. Aims
 * 30s past a reported reset, clamped to [15s, 5min]; an exhausted window
 * never waits longer than a minute because its reset can shift at any
 * time. A null report (nothing known yet) checks at once.
 */
export function nextQuotaPollDelay(
  report: ZaiQuotaReport | null,
  now: number,
): number {
  if (!report) return 0;
  const { percent, resetAt } = report.window;
  if (resetAt === null) return QUOTA_POLL_MAX_MS;
  const base = Math.min(
    Math.max(resetAt + RESET_BUFFER_MS - now, QUOTA_POLL_MIN_MS),
    QUOTA_POLL_MAX_MS,
  );
  return percent >= 100 ? Math.min(base, QUOTA_EXHAUSTED_POLL_MS) : base;
}

export function createQuotaMonitor(
  fetchReport: () => Promise<ZaiQuotaReport> = fetchZaiQuotaReport,
  now: () => number = Date.now,
): QuotaMonitor {
  const emitter = new EventEmitter();
  let last: ZaiQuotaReport | null = null;
  let lastAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;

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

  const check = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    let report: ZaiQuotaReport;
    try {
      report = await fetchReport();
    } catch (err) {
      inFlight = false;
      emit("error", err instanceof Error ? err : new Error(String(err)));
      if (listeners() > 0) schedule(QUOTA_RETRY_MS);
      return;
    }
    inFlight = false;
    const previous = last;
    last = report;
    lastAt = now();
    emit("report", report);
    if (previous && didQuotaReset(previous, report)) {
      emit("reset", report, previous);
    }
    if (listeners() > 0) schedule(nextQuotaPollDelay(report, now()));
  };

  return {
    on(event, listener) {
      emitter.on(event, listener);
      // A first (or re-)subscription with missing or stale data checks at
      // once; otherwise the cached report keeps driving the cadence.
      if (!timer && !inFlight) {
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
  };
}

/** Shared monitor over the live endpoint (one poll loop per process). */
export const quotaMonitor: QuotaMonitor = createQuotaMonitor();
