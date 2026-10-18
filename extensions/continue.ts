/**
 * /continue — queue a prompt across a GLM (zai) quota window reset.
 *
 * Usage:
 *   /continue            (queues the default "continue where you left off" prompt)
 *   /continue <text>     (queues that text instead)
 *   /continue status     (shows the queued prompt and target reset time)
 *   /continue cancel     (drops the queued prompt and the widget)
 *
 * When the 5-hour coding-plan window is exhausted, the prompt is queued and
 * a widget above the editor shows the target reset clock, a live countdown,
 * and a two-line preview of the prompt. Two watchers run while a prompt is
 * queued: the shared quota monitor (lib/quota-monitor.ts) polls the window
 * and a reset event sends the prompt the moment the endpoint rolls the
 * window over - typically within 15s of the reset - and a wait loop sleeps
 * until the reset time plus a 30s buffer as a backstop for a lagging
 * monitor; if the window is still exhausted (the reset can shift), the new
 * reset time is read and the loop continues. The usage monitor can lag the
 * enforcement reset by a couple of minutes, so once the reported reset has
 * passed checks tighten to 15s and a minute past it the prompt is sent
 * anyway; if that turn bounces on a
 * zai quota 429 it is re-queued automatically for up to 10 minutes after
 * firing. Failed quota checks retry every 60s without losing the queue and
 * notify only once per failure streak. When the window still has headroom,
 * the prompt is sent immediately instead of queueing. A quota endpoint
 * that is unreachable (e.g. a 502) no longer dead-ends the command: it
 * falls back to the monitor's cached window - persisted on disk and
 * shared across pi sessions, or an unknown-reset queue when nothing is
 * cached - and the wait loop's retries sort out the rest.
 *
 * Firing sends the prompt as a user message (followUp delivery when the
 * agent is mid-turn) and only in the session it was queued in. The queue
 * is persisted in the shared extension state keyed by session id, so it
 * survives /reload, /quit, crashes, and session switches in dormant form
 * and re-arms itself when its session starts again (firing within seconds
 * if the window has since reopened). When an assistant message ends with
 * a zai quota 429 (code 1308 / "Usage limit reached") a warning hint
 * offers /continue with the reset clock - and a prompt this extension
 * fired recently that bounced on quota is re-queued automatically.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  fetchZaiQuotaReport,
  hasWindowQuota,
  isQuotaError,
  type ZaiQuotaReport,
} from "./lib/zai-utils.ts";
import { formatClock, formatRemaining } from "./lib/time-utils.ts";
import { quotaMonitor } from "./lib/quota-monitor.ts";
import { createEventLog, state } from "./lib/state.ts";

const DEFAULT_PROMPT =
  "Your quota window reset; continue where you left off. Respawn any subagents that were previously used if needed";
const WIDGET_KEY = "continue";
/** State-store key for the persisted queue (survives reloads/restarts). */
const QUEUE_KEY = "continue";
/** Bounded event log shown by /continue status. */
const events = createEventLog("continue:events");
/** Buffer past the window reset before re-checking the quota. */
const RESET_BUFFER_MS = 30_000;
/** Delay between retries after a failed quota fetch. */
const FETCH_RETRY_MS = 60_000;
/** Poll cadence once the reported reset has passed but the endpoint still
 * claims the window is exhausted (the monitor lags enforcement). */
const POST_RESET_POLL_MS = 15_000;
/** Grace past the reported reset before the prompt is sent even though the
 * endpoint still claims exhaustion; the provider's 429 clock is what
 * matters and a bounce is re-queued automatically. */
const OPTIMISTIC_FIRE_MS = 60_000;
/** How long after firing a bounced prompt is still auto-re-queued. */
const REQUEUE_WINDOW_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Formatting helpers (plain text; widgets render unstyled lines)
// ---------------------------------------------------------------------------

/** At most the first two lines of the queued prompt, hard-truncated to a
 * ~80 char width with a trailing ellipsis. */
function previewLines(prompt: string): string[] {
  return prompt
    .split("\n")
    .slice(0, 2)
    .map((line) => (line.length > 80 ? `${line.slice(0, 79)}…` : line));
}

function widgetLines(prompt: string, resetAt: number | null): string[] {
  const when =
    resetAt === null
      ? ""
      : ` - fires ${formatClock(resetAt)} (${formatRemaining(resetAt, "resetting")})`;
  return [
    `⏳ /continue queued${when} · /continue cancel`,
    ...previewLines(prompt),
  ];
}

// ---------------------------------------------------------------------------
// Queue state. A single slot; timers are only ever started from the command
// handler (never in the factory) and always cleared on fire, cancel,
// replace, and session_shutdown.
// ---------------------------------------------------------------------------

type QueuedPrompt = {
  prompt: string;
  /** Session the prompt was queued in; it re-arms when that session
   * starts again after a switch, reload, or restart. */
  sessionId: string;
  /** Distinguishes the active wait loop from replaced ones. */
  generation: number;
}

type PersistedQueue = { prompt: string; sessionId: string }

let queued: QueuedPrompt | null = null;
let queueGeneration = 0;
/** Last known reset time for the queued prompt; drives the widget. */
let queuedResetAt: number | null = null;
let waitTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let sleepResolve: (() => void) | null = null;
/** Unsubscribe for the shared quota-monitor reset watcher; armed while a
 * queue lives so the singleton stops polling when nothing waits. */
let offQuotaReset: (() => void) | null = null;
/** Session the extension last saw start; stale events must not hint. */
let activeSessionId: string | null = null;
/** Whether the current fetch-failure streak already notified. */
let failureNotified = false;
/** The prompt this extension last fired, for quota-bounce re-queueing. */
let firedPrompt: { prompt: string; sessionId: string; at: number } | null =
  null;

/**
 * Sleep via the shared timer handle: clearTimers() wakes (and thus ends)
 * whatever loop is awaiting - stale loops exit on their generation check.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    sleepResolve = resolve;
    waitTimer = setTimeout(() => {
      waitTimer = null;
      sleepResolve = null;
      resolve();
    }, ms);
  });
}

/** Stop all timers and wake a frozen wait loop; safe to call repeatedly. */
function clearTimers(): void {
  if (waitTimer) {
    clearTimeout(waitTimer);
    waitTimer = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (sleepResolve) {
    const resolve = sleepResolve;
    sleepResolve = null;
    resolve();
  }
}

/** Drop the queued prompt, its timers, its reset watcher, and the widget.
 * The persisted queue is deliberately untouched: shutdown leaves it
 * dormant on disk. */
function clearQueue(ctx: ExtensionContext): void {
  queued = null;
  queuedResetAt = null;
  if (offQuotaReset) {
    offQuotaReset();
    offQuotaReset = null;
  }
  clearTimers();
  ctx.ui.setWidget(WIDGET_KEY, undefined);
}

function renderWidget(ctx: ExtensionContext): void {
  if (!queued) return;
  ctx.ui.setWidget(WIDGET_KEY, widgetLines(queued.prompt, queuedResetAt), {
    placement: "aboveEditor",
  });
}

/**
 * When the wait loop should re-check the quota: 30s past the reset so the
 * provider has already reopened the window. An exhausted report always
 * carries a reset time; if one ever lacks it, re-check after the fetch
 * retry delay instead of spinning.
 */
export function nextWakeTime(report: ZaiQuotaReport, now: number): number {
  const resetAt = report.window.resetAt;
  return resetAt === null ? now + FETCH_RETRY_MS : resetAt + RESET_BUFFER_MS;
}

/**
 * How long the wait loop sleeps before the next quota check. The buffer
 * past the reset is baked into nextWakeTime, so far out this is the full
 * remaining distance; once the wake time is close or past, the monitor
 * may just be lagging the enforcement reset, so the cadence floors at the
 * post-reset poll interval instead of idling at the buffer.
 */
export function pollDelay(report: ZaiQuotaReport, now: number): number {
  return Math.max(POST_RESET_POLL_MS, nextWakeTime(report, now) - now);
}

/**
 * True when the reported reset lies far enough in the past that the prompt
 * should be sent even though the endpoint still reports the window
 * exhausted: enforcement resets on schedule, the monitor can lag it.
 */
export function shouldFireOptimistically(
  report: ZaiQuotaReport,
  now: number,
): boolean {
  const resetAt = report.window.resetAt;
  return resetAt !== null && now >= resetAt + OPTIMISTIC_FIRE_MS;
}

// ---------------------------------------------------------------------------
// Quota-reset watcher (shared monitor)
// ---------------------------------------------------------------------------

export type ResetAction = "fire" | "hold" | "ignore"

/** What a quota-monitor reset event means for a queued slot: send it when
 * the session is live and the new window has headroom; keep waiting (with
 * a refreshed clock) when the new window is already exhausted; ignore the
 * event when the queue belongs to a dormant session. */
export function resetAction(
  slot: { sessionId: string },
  report: ZaiQuotaReport,
  activeSessionId: string,
): ResetAction {
  if (slot.sessionId !== activeSessionId) return "ignore";
  return hasWindowQuota(report) ? "fire" : "hold";
}

/** Subscribe to the shared monitor's reset events for the lifetime of the
 * queued slot. This is the fast path: the monitor polls every 15s through
 * a reset, so the prompt usually fires within seconds of the window
 * rolling over - before the wait loop's reset+30s wake. */
function armQuotaResetWatcher(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (offQuotaReset) return;
  offQuotaReset = quotaMonitor.on("reset", (report) => {
    const slot = queued;
    if (!slot) return;
    const action = resetAction(
      slot,
      report,
      ctx.sessionManager.getSessionId(),
    );
    if (action === "fire") {
      events.log("quota reset detected - sending");
      fireQueued(pi, ctx);
      return;
    }
    if (action === "hold") {
      queuedResetAt = report.window.resetAt;
      renderWidget(ctx);
    }
  });
}

// ---------------------------------------------------------------------------
// Firing
// ---------------------------------------------------------------------------

/** Send the queued prompt in the session it was queued in, then drop the
 * queue, timers, and widget. Firing claims the persisted queue first so
 * two instances sharing a session cannot both send; sendUserMessage
 * returns void, so a failed send (compaction in progress, expired auth,
 * ...) is surfaced by the host as a runtime extension error, and a quota
 * bounce is re-queued by the message_end handler. */
function fireQueued(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const slot = queued;
  if (!slot) return;
  if (ctx.sessionManager.getSessionId() !== slot.sessionId) {
    events.log("session switched at fire time - queue stays dormant");
    ctx.ui.notify("queued prompt dropped: session switched", "warning");
    clearQueue(ctx);
    return;
  }
  const saved = state.getItem<PersistedQueue>(QUEUE_KEY);
  if (
    !saved ||
    saved.prompt !== slot.prompt ||
    saved.sessionId !== slot.sessionId
  ) {
    // The persisted queue was claimed, sent, or replaced elsewhere (e.g.
    // another pi instance sharing the session); this slot stands down.
    events.log("queue claimed elsewhere - dropped");
    ctx.ui.notify(
      "queued prompt already sent or replaced elsewhere - dropping",
      "info",
    );
    clearQueue(ctx);
    return;
  }
  state.removeItem(QUEUE_KEY);
  events.log("sent queued prompt");
  // sendUserMessage always triggers a turn when idle; while streaming it
  // needs an explicit delivery mode - followUp waits for the current turn.
  if (ctx.isIdle()) pi.sendUserMessage(slot.prompt);
  else pi.sendUserMessage(slot.prompt, { deliverAs: "followUp" });
  firedPrompt = {
    prompt: slot.prompt,
    sessionId: slot.sessionId,
    at: Date.now(),
  };
  ctx.ui.notify("quota reset - sending queued prompt", "info");
  clearQueue(ctx);
}

// ---------------------------------------------------------------------------
// Wait loop
// ---------------------------------------------------------------------------

/**
 * Sleep until the window reopens, then fire. The sleep is recomputed every
 * pass because the reset can shift; failed fetches retry after 60s (the
 * retry refetches at once - it must not stack the scheduled delay on top
 * of the retry sleep), notify once per streak, and never drop the queue.
 * A minute past the reported reset the endpoint's "still exhausted" is no
 * longer trusted and the prompt goes out regardless.
 */
async function waitForReset(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  first: ZaiQuotaReport,
  generation: number,
): Promise<void> {
  const active = () => queued?.generation === generation;
  let report = first;
  let refetchNow = false;
  try {
    while (active()) {
      if (!refetchNow) {
        await sleep(pollDelay(report, Date.now()));
        if (!active()) return;
      }
      refetchNow = false;
      try {
        report = await fetchZaiQuotaReport();
        failureNotified = false;
      } catch (err) {
        if (!active()) return;
        if (!failureNotified) {
          failureNotified = true;
          const message = err instanceof Error ? err.message : String(err);
          console.log(`[continue] quota fetch failed: ${message}`);
          events.log(`quota check failed: ${message}`);
          ctx.ui.notify(
            `Quota check failed (${message}) - retrying in 60s, prompt stays queued`,
            "warning",
          );
        }
        await sleep(FETCH_RETRY_MS);
        if (!active()) return;
        refetchNow = true;
        continue;
      }
      if (!active()) return;
      if (hasWindowQuota(report)) {
        fireQueued(pi, ctx);
        return;
      }
      // Still exhausted: keep the (possibly shifted) reset for the widget
      // and sleep towards the new wake time on the next pass.
      queuedResetAt = report.window.resetAt;
      if (shouldFireOptimistically(report, Date.now())) {
        events.log("monitor still exhausted past reset - sending anyway");
        fireQueued(pi, ctx);
        return;
      }
    }
  } catch (err) {
    // A timer path must never crash the host; the queue simply stops.
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[continue] wait loop failed: ${message}`);
    events.log(`wait loop stopped: ${message}`);
    ctx.ui.notify(
      `/continue wait loop stopped (${message}) - re-run /continue to re-queue`,
      "warning",
    );
  }
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

function showStatus(ctx: ExtensionContext): void {
  if (!queued) {
    const lines = ["/continue: nothing queued - /continue <text> to queue a prompt"];
    // Recent events make a queue that died overnight diagnosable.
    const recent = events.recent(3);
    if (recent.length > 0) lines.push("recent:", ...recent);
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }
  const when =
    queuedResetAt === null
      ? "reset time unknown (waiting for a quota check)"
      : `fires ${formatClock(queuedResetAt)} (${formatRemaining(queuedResetAt, "resetting")})`;
  ctx.ui.notify(
    [
      `/continue queued - ${when}`,
      ...previewLines(queued.prompt),
      ...(events.recent(2).length > 0 ? ["recent:", ...events.recent(2)] : []),
    ].join("\n"),
    "info",
  );
}

function cancelQueued(ctx: ExtensionContext): void {
  if (!queued) {
    ctx.ui.notify("/continue: nothing queued", "info");
    return;
  }
  state.removeItem(QUEUE_KEY);
  events.log("cancelled");
  clearQueue(ctx);
  ctx.ui.notify("Queued /continue prompt cancelled", "info");
}

/** Install a prompt as the queued slot (replacing any previous one) and
 * start its wait loop. Shared by the command, the quota-bounce re-queue
 * path, and session-start restores. */
function enqueue(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string,
  report: ZaiQuotaReport,
): void {
  const replaced = queued !== null;
  clearQueue(ctx);
  const generation = ++queueGeneration;
  const sessionId = ctx.sessionManager.getSessionId();
  queued = { prompt, sessionId, generation };
  queuedResetAt = report.window.resetAt;
  state.setItem(QUEUE_KEY, { prompt, sessionId });
  events.log(
    `${replaced ? "replaced queue" : "queued"} - ${previewLines(prompt)[0]}`,
  );
  if (replaced) ctx.ui.notify("replaced previous queued prompt", "info");
  armQuotaResetWatcher(pi, ctx);
  renderWidget(ctx);
  tickTimer = setInterval(() => renderWidget(ctx), 60_000);
  void waitForReset(pi, ctx, report, generation);
}

/** An exhausted placeholder whose reset lies past every deadline: the
 * wait loop refetches real state within one post-reset poll and never
 * optimistically fires off the synthetic numbers alone. */
export function syntheticReport(now: number): ZaiQuotaReport {
  return {
    level: "?",
    window: { percent: 100, resetAt: now - OPTIMISTIC_FIRE_MS },
    period: null,
  };
}

/** Age of a cached report for notify lines: "under a minute", "12m",
 * "2h05m". */
export function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export type QuotaFallback = { report: ZaiQuotaReport; note: string }

/** What /continue falls back to when the quota endpoint is unreachable
 * (e.g. a 502): the shared monitor's cached report - keeping its reset
 * clock for the widget and the wait loop - or, with nothing cached, a
 * synthetic exhausted window the wait loop retries against every 60s.
 * Either way the queue is never lost to a flaky endpoint. */
export function quotaFallback(
  reason: string,
  cached: { report: ZaiQuotaReport; fetchedAt: number } | null,
  now: number,
): QuotaFallback {
  if (!cached) {
    return {
      report: syntheticReport(now),
      note: `quota endpoint unreachable (${reason}) - queued with unknown reset time, checking every 60s`,
    };
  }
  return {
    report: cached.report,
    note: `quota endpoint unreachable (${reason}) - using the cached window (${formatAge(now - cached.fetchedAt)} old)`,
  };
}

/**
 * Re-arm a queue persisted by an earlier process (/quit, crash, /reload)
 * or an earlier session in this one, when its session starts again. The
 * synthetic report makes the wait loop refetch at once: if the window has
 * reopened the prompt fires within seconds, otherwise the loop picks up
 * the live reset time. */
function restoreQueue(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (queued) return;
  const sessionId = ctx.sessionManager.getSessionId();
  const saved = state.getItem<PersistedQueue>(QUEUE_KEY);
  if (
    !saved ||
    typeof saved.prompt !== "string" ||
    typeof saved.sessionId !== "string" ||
    saved.sessionId !== sessionId
  ) {
    return;
  }
  ctx.ui.notify("restoring queued /continue prompt", "info");
  events.log("restored persisted queue");
  enqueue(pi, ctx, saved.prompt, syntheticReport(Date.now()));
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function continueExtension(pi: ExtensionAPI) {
  pi.registerCommand("continue", {
    description: "Queue a prompt to send when the GLM quota window resets",
    getArgumentCompletions: (prefix) => {
      const options = ["status", "cancel"];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((o) => ({ value: o, label: o }))
        : null;
    },
    handler: async (args, ctx) => {
      const text = args.trim();
      const sub = text.toLowerCase();
      if (sub === "status") {
        showStatus(ctx);
        return;
      }
      if (sub === "cancel") {
        cancelQueued(ctx);
        return;
      }
      const prompt = text || DEFAULT_PROMPT;
      const sessionId = ctx.sessionManager.getSessionId();

      // Fetch once up front: with headroom left the prompt goes out
      // immediately. An unreachable endpoint (e.g. a 502) falls back to
      // the monitor's cached report - or a synthetic exhausted window
      // when nothing is cached - instead of dead-ending the command; the
      // wait loop keeps retrying without dropping the queue.
      let report: ZaiQuotaReport;
      try {
        report = await fetchZaiQuotaReport();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const fallback = quotaFallback(
          reason,
          quotaMonitor.getCachedReport(),
          Date.now(),
        );
        ctx.ui.notify(fallback.note, "warning");
        report = fallback.report;
      }

      if (hasWindowQuota(report)) {
        // Queue a slot so Firing's session guard and claim check apply
        // (clearing any previous queue's timers), then fire at once.
        clearQueue(ctx);
        queued = {
          prompt,
          sessionId,
          generation: ++queueGeneration,
        };
        state.setItem(QUEUE_KEY, { prompt, sessionId });
        ctx.ui.notify("quota available - sending now", "info");
        fireQueued(pi, ctx);
        return;
      }

      // Exhausted: queue (replacing any previous prompt) and wait.
      enqueue(pi, ctx, prompt, report);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId();
    restoreQueue(pi, ctx);
  });

  // Offer /continue when a turn dies on a zai quota 429. Cheap and
  // failure-safe: never blocks the turn, never a dialog. A prompt this
  // extension fired recently that bounced on quota is re-queued instead of
  // only hinted (the optimistic fire relies on this to self-heal).
  pi.on("message_end", async (event, ctx) => {
    try {
      const message = event.message;
      if (message.role !== "assistant") return;
      const assistant = message as AssistantMessage;
      if (assistant.stopReason !== "error") return;
      if (
        typeof assistant.errorMessage !== "string" ||
        !isQuotaError(assistant.errorMessage)
      ) {
        return;
      }
      if (ctx.model?.provider !== "zai") return;
      if (queued) return;
      if (
        activeSessionId !== null &&
        ctx.sessionManager.getSessionId() !== activeSessionId
      ) {
        return;
      }
      const fired =
        firedPrompt &&
        Date.now() - firedPrompt.at <= REQUEUE_WINDOW_MS &&
        ctx.sessionManager.getSessionId() === firedPrompt.sessionId
          ? firedPrompt
          : null;
      // Teach the shared monitor about the exhaustion right away so its
      // cadence tightens while a queue may be waiting on the reset.
      quotaMonitor.refresh();
      let report: ZaiQuotaReport | null = null;
      try {
        report = await fetchZaiQuotaReport();
      } catch {
        // Endpoint unreachable (e.g. a 502): the shared cached report
        // (this process or any other session's, persisted on disk) still
        // knows the reset clock, and a bounced fired prompt can be
        // re-queued against it.
        report = quotaMonitor.getCachedReport()?.report ?? null;
      }
      const resetAt = report?.window.resetAt ?? null;
      const clockPart =
        resetAt === null
          ? ""
          : ` - resets ${formatClock(resetAt)} (${formatRemaining(resetAt, "resetting")})`;
      if (fired && report && !hasWindowQuota(report)) {
        firedPrompt = null;
        enqueue(pi, ctx, fired.prompt, report);
        events.log("fired prompt bounced on quota - re-queued");
        ctx.ui.notify(
          "fired prompt bounced off the quota again - re-queued",
          "warning",
        );
        return;
      }
      ctx.ui.notify(
        `GLM quota exhausted${clockPart}. /continue to queue a prompt.`,
        "warning",
      );
    } catch {
      // The hint must never break the turn.
    }
  });

  // The re-queue window only covers the turn the fired prompt started: any
  // other user message ending up in the transcript means the user took
  // over, so a later 429 must not resurrect the fired prompt.
  pi.on("message_end", (event) => {
    if (!firedPrompt || event.message.role !== "user") return;
    const content = event.message.content;
    const text =
      typeof content === "string"
        ? content
        : content
            ?.filter((part) => part.type === "text")
            .map((part) => (part as { text: string }).text)
            .join("");
    if (text !== firedPrompt.prompt) firedPrompt = null;
  });

  // Teardown on quit, /reload, and every session switch. Only the live
  // machinery dies here; the persisted queue stays dormant on disk and is
  // re-armed by restoreQueue when its session next starts.
  pi.on("session_shutdown", (_event, ctx) => {
    failureNotified = false;
    firedPrompt = null;
    clearQueue(ctx);
  });
}
