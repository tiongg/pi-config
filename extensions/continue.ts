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
 * and a two-line preview of the prompt. The wait loop sleeps until the reset
 * time plus a 30s buffer, re-checks the quota, and fires - if the window is
 * still exhausted (the reset can shift), it re-reads the new reset time and
 * loops. Failed quota checks retry every 60s without losing the queue and
 * notify only once per failure streak. When the window still has headroom,
 * the prompt is sent immediately instead of queueing.
 *
 * Firing sends the prompt as a user message (followUp delivery when the
 * agent is mid-turn) and only in the session it was queued in: switching
 * sessions drops it. There is no auto-requeue if the fired turn dies on
 * quota again; instead, an assistant message that ends with a zai quota 429
 * (code 1308 / "Usage limit reached") triggers a warning hint offering
 * /continue with the reset clock. State is in-memory only - /reload and
 * /quit discard the queue (all timers are cleared on session_shutdown).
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

const DEFAULT_PROMPT =
  "Your quota window reset; continue where you left off. Respawn any subagents that were previously used if needed";
const WIDGET_KEY = "continue";
/** Buffer past the window reset before re-checking the quota. */
const RESET_BUFFER_MS = 30_000;
/** Delay between retries after a failed quota fetch. */
const FETCH_RETRY_MS = 60_000;

// ---------------------------------------------------------------------------
// Formatting helpers (plain text; widgets render unstyled lines)
// ---------------------------------------------------------------------------

function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatRemaining(resetAt: number): string {
  const minutes = Math.ceil((resetAt - Date.now()) / 60_000);
  if (minutes <= 0) return "resetting";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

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
      : ` - fires ${formatClock(resetAt)} (${formatRemaining(resetAt)})`;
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
  /** Session the prompt was queued in; a switch drops it. */
  sessionId: string;
  /** Distinguishes the active wait loop from replaced ones. */
  generation: number;
}

let queued: QueuedPrompt | null = null;
let queueGeneration = 0;
/** Last known reset time for the queued prompt; drives the widget. */
let queuedResetAt: number | null = null;
let waitTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let sleepResolve: (() => void) | null = null;
/** Session the extension last saw start; stale events must not hint. */
let activeSessionId: string | null = null;
/** Whether the current fetch-failure streak already notified. */
let failureNotified = false;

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

/** Drop the queued prompt, its timers, and the widget. */
function clearQueue(ctx: ExtensionContext): void {
  queued = null;
  queuedResetAt = null;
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

// ---------------------------------------------------------------------------
// Firing
// ---------------------------------------------------------------------------

function sendPrompt(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string,
): void {
  // sendUserMessage always triggers a turn when idle; while streaming it
  // needs an explicit delivery mode - followUp waits for the current turn.
  if (ctx.isIdle()) pi.sendUserMessage(prompt);
  else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
}

/** Send the queued prompt in the session it was queued in, then drop the
 * queue, timers, and widget. */
function fireQueued(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const slot = queued;
  if (!slot) return;
  if (ctx.sessionManager.getSessionId() !== slot.sessionId) {
    ctx.ui.notify("queued prompt dropped: session switched", "warning");
    clearQueue(ctx);
    return;
  }
  sendPrompt(pi, ctx, slot.prompt);
  ctx.ui.notify("quota reset - sending queued prompt", "info");
  clearQueue(ctx);
}

// ---------------------------------------------------------------------------
// Wait loop
// ---------------------------------------------------------------------------

/**
 * Sleep until the window reopens, then fire. The sleep is recomputed every
 * pass because the reset can shift; failed fetches retry after 60s, notify
 * once per streak, and never drop the queue.
 */
async function waitForReset(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  first: ZaiQuotaReport,
  generation: number,
): Promise<void> {
  const active = () => queued?.generation === generation;
  let report = first;
  try {
    while (active()) {
      // Floor the sleep so a report whose reset time already passed (server
      // clock skew, shifted windows) cannot spin the loop.
      const delay = Math.max(
        RESET_BUFFER_MS,
        nextWakeTime(report, Date.now()) - Date.now(),
      );
      await sleep(delay);
      if (!active()) return;
      try {
        report = await fetchZaiQuotaReport();
        failureNotified = false;
      } catch (err) {
        if (!active()) return;
        if (!failureNotified) {
          failureNotified = true;
          const message = err instanceof Error ? err.message : String(err);
          console.log(`[continue] quota fetch failed: ${message}`);
          ctx.ui.notify(
            `Quota check failed (${message}) - retrying in 60s, prompt stays queued`,
            "warning",
          );
        }
        await sleep(FETCH_RETRY_MS);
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
    }
  } catch (err) {
    // A timer path must never crash the host; the queue simply stops.
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[continue] wait loop failed: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

function showStatus(ctx: ExtensionContext): void {
  if (!queued) {
    ctx.ui.notify(
      "/continue: nothing queued - /continue <text> to queue a prompt",
      "info",
    );
    return;
  }
  const when =
    queuedResetAt === null
      ? "reset time unknown (waiting for a quota check)"
      : `fires ${formatClock(queuedResetAt)} (${formatRemaining(queuedResetAt)})`;
  ctx.ui.notify(
    [`/continue queued - ${when}`, ...previewLines(queued.prompt)].join("\n"),
    "info",
  );
}

function cancelQueued(ctx: ExtensionContext): void {
  if (!queued) {
    ctx.ui.notify("/continue: nothing queued", "info");
    return;
  }
  clearQueue(ctx);
  ctx.ui.notify("Queued /continue prompt cancelled", "info");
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
      // immediately; a failed fetch never queues anything (an already
      // queued prompt is kept untouched).
      let report: ZaiQuotaReport;
      try {
        report = await fetchZaiQuotaReport();
      } catch (err) {
        ctx.ui.notify(
          `/continue unavailable: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        return;
      }

      if (hasWindowQuota(report)) {
        // Queue a slot so Firing's session guard applies, then fire at
        // once. Any previously queued prompt is superseded.
        queued = { prompt, sessionId, generation: ++queueGeneration };
        ctx.ui.notify("quota available - sending now", "info");
        fireQueued(pi, ctx);
        return;
      }

      // Exhausted: queue (replacing any previous prompt) and wait.
      const replaced = queued !== null;
      clearQueue(ctx);
      const generation = ++queueGeneration;
      queued = { prompt, sessionId, generation };
      queuedResetAt = report.window.resetAt;
      if (replaced) ctx.ui.notify("replaced previous queued prompt", "info");
      renderWidget(ctx);
      tickTimer = setInterval(() => renderWidget(ctx), 60_000);
      void waitForReset(pi, ctx, report, generation);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId();
  });

  // Offer /continue when a turn dies on a zai quota 429. Cheap and
  // failure-safe: never blocks the turn, never a dialog.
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
      let clockPart = "";
      try {
        const resetAt = (await fetchZaiQuotaReport()).window.resetAt;
        if (resetAt !== null) {
          clockPart = ` - resets ${formatClock(resetAt)} (${formatRemaining(resetAt)})`;
        }
      } catch {
        // Without a fresh report, hint without the clock part.
      }
      ctx.ui.notify(
        `GLM quota exhausted${clockPart}. /continue to queue a prompt.`,
        "warning",
      );
    } catch {
      // The hint must never break the turn.
    }
  });

  // Idempotent teardown on quit, /reload, and every session switch.
  pi.on("session_shutdown", (_event, ctx) => {
    queued = null;
    queuedResetAt = null;
    failureNotified = false;
    clearTimers();
    ctx.ui.setWidget(WIDGET_KEY, undefined);
  });
}
