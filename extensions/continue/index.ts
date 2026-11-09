/**
 * /continue - queue a prompt to send when the active provider's quota window resets.
 *
 * Usage: /continue [text] | /continue status | /continue cancel
 *
 * The usage endpoint can lag enforcement, so the prompt also fires a minute past the
 * reported reset; a quota bounce within 10 minutes of firing re-queues it. The queue
 * is persisted per session id and re-armed when that session starts again.
 */

import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { getQuotaAdapter } from '../lib/quota/quota-registry.ts';
import { quotaRetryDelay } from '../lib/quota/quota.errors.ts';
import { fetchQuotaReport } from '../lib/quota/quota.service.ts';
import type { QuotaAdapter, QuotaReport } from '../lib/quota/quota.types.ts';
import {
  exhaustedWindows,
  hasQuota,
  wakeTime,
} from '../lib/quota/quota.utils.ts';
import { formatClock, formatRemaining } from '../lib/time-utils.ts';
import {
  type CachedQuota,
  quotaMonitor,
  trackQuotaProvider,
} from '../lib/quota-monitor.ts';
import { createEventLog, state } from '../lib/state.ts';

const DEFAULT_PROMPT =
  'Your quota window reset; continue where you left off. Respawn any subagents that were previously used if needed';
const WIDGET_KEY = 'continue';
const QUEUE_KEY = 'continue';
const events = createEventLog('continue:events');
/** Lets the provider actually reopen the window before we re-check. */
const RESET_BUFFER_MS = 30_000;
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

function previewLines(prompt: string): string[] {
  return prompt
    .split('\n')
    .slice(0, 2)
    .map((line) => (line.length > 80 ? `${line.slice(0, 79)}…` : line));
}

function widgetLines(prompt: string, resetAt: number | null): string[] {
  const when =
    resetAt === null
      ? ''
      : ` - fires ${formatClock(resetAt)} (${formatRemaining(resetAt, 'resetting')})`;
  return [
    `⏳ /continue queued${when} · /continue cancel`,
    ...previewLines(prompt),
  ];
}

export function quotaExhaustedHint(
  provider: string,
  report: QuotaReport | null,
): string {
  const labels = report ? exhaustedWindows(report).map((w) => w.label) : [];
  const windows = labels.length > 0 ? ` (${labels.join(', ')})` : '';
  const wake = report ? wakeTime(report) : null;
  const clock =
    wake === null
      ? ''
      : ` - resets ${formatClock(wake)} (${formatRemaining(wake, 'resetting')})`;
  return `${provider} quota exhausted${windows}${clock}. /continue to queue a prompt.`;
}

// Timers are never started in the extension factory; they are cleared on fire, cancel, replace, and session_shutdown.

type QueuedPrompt = {
  prompt: string;
  sessionId: string;
  provider: string;
  /** Distinguishes the active wait loop from replaced ones. */
  generation: number;
};

type PersistedQueue = { prompt: string; sessionId: string; provider?: string };

let queued: QueuedPrompt | null = null;
let queueGeneration = 0;
let queuedResetAt: number | null = null;
let waitTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let sleepResolve: (() => void) | null = null;
/** Unsubscribe for the shared quota-monitor reset watcher; armed while a
 * queue lives so the singleton stops polling when nothing waits. */
let offQuotaReset: (() => void) | null = null;
/** Session the extension last saw start; stale events must not hint. */
let activeSessionId: string | null = null;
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

/** Also resolves a pending sleep() so the awaiting wait loop can exit. */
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

/** Leaves the persisted queue untouched: shutdown keeps it dormant on disk. */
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
    placement: 'aboveEditor',
  });
}

export function nextWakeTime(report: QuotaReport, now: number): number {
  const wake = wakeTime(report);
  return wake === null ? now + FETCH_RETRY_MS : wake + RESET_BUFFER_MS;
}

/** Floors at POST_RESET_POLL_MS so a lagging endpoint near or past the reset is polled instead of idling. */
export function pollDelay(report: QuotaReport, now: number): number {
  return Math.max(POST_RESET_POLL_MS, nextWakeTime(report, now) - now);
}

export function shouldFireOptimistically(
  report: QuotaReport,
  now: number,
): boolean {
  const wake = wakeTime(report);
  return wake !== null && now >= wake + OPTIMISTIC_FIRE_MS;
}

export type ResetAction = 'fire' | 'hold' | 'ignore';

export function resetAction(
  slot: { sessionId: string; provider: string },
  report: QuotaReport,
  activeSessionId: string,
): ResetAction {
  if (slot.sessionId !== activeSessionId) return 'ignore';
  if (report.provider !== slot.provider) return 'ignore';
  return hasQuota(report) ? 'fire' : 'hold';
}

/** Fast path: the monitor polls every 15s through a reset, so this usually fires before the wait loop's reset+30s wake. */
function armQuotaResetWatcher(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (offQuotaReset) return;
  offQuotaReset = quotaMonitor.on('reset', (report) => {
    const slot = queued;
    if (!slot) return;
    const action = resetAction(slot, report, ctx.sessionManager.getSessionId());
    if (action === 'fire') {
      events.log('quota reset detected - sending');
      fireQueued(pi, ctx);
      return;
    }
    if (action === 'hold') {
      queuedResetAt = wakeTime(report);
      renderWidget(ctx);
    }
  });
}

/** Claims the persisted queue before sending so two instances sharing a session cannot both send. sendUserMessage returns void: send failures surface as host extension errors; quota bounces are re-queued by message_end. */
function fireQueued(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const slot = queued;
  if (!slot) return;
  if (ctx.sessionManager.getSessionId() !== slot.sessionId) {
    events.log('session switched at fire time - queue stays dormant');
    ctx.ui.notify('queued prompt dropped: session switched', 'warning');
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
    events.log('queue claimed elsewhere - dropped');
    ctx.ui.notify(
      'queued prompt already sent or replaced elsewhere - dropping',
      'info',
    );
    clearQueue(ctx);
    return;
  }
  state.removeItem(QUEUE_KEY);
  events.log('sent queued prompt');
  // sendUserMessage always triggers a turn when idle; while streaming it
  // needs an explicit delivery mode - followUp waits for the current turn.
  if (ctx.isIdle()) pi.sendUserMessage(slot.prompt);
  else pi.sendUserMessage(slot.prompt, { deliverAs: 'followUp' });
  firedPrompt = {
    prompt: slot.prompt,
    sessionId: slot.sessionId,
    at: Date.now(),
  };
  ctx.ui.notify('quota reset - sending queued prompt', 'info');
  clearQueue(ctx);
}

/** The sleep is recomputed every pass because the reset can shift. After a failed fetch, the retry sleep replaces the scheduled delay (refetchNow) instead of stacking on it. */
async function waitForReset(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  adapter: QuotaAdapter,
  first: QuotaReport,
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
        report = await fetchQuotaReport(adapter, ctx.modelRegistry);
        failureNotified = false;
      } catch (err) {
        if (!active()) return;
        const retryMs = quotaRetryDelay(err, FETCH_RETRY_MS);
        if (!failureNotified) {
          failureNotified = true;
          const message = err instanceof Error ? err.message : String(err);
          console.log(`[continue] quota fetch failed: ${message}`);
          events.log(`quota check failed: ${message}`);
          ctx.ui.notify(
            `Quota check failed (${message}) - retrying in ${Math.ceil(retryMs / 1000)}s, prompt stays queued`,
            'warning',
          );
        }
        await sleep(retryMs);
        if (!active()) return;
        refetchNow = true;
        continue;
      }
      if (!active()) return;
      if (hasQuota(report)) {
        fireQueued(pi, ctx);
        return;
      }
      queuedResetAt = wakeTime(report);
      if (shouldFireOptimistically(report, Date.now())) {
        events.log('monitor still exhausted past reset - sending anyway');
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
      'warning',
    );
  }
}

function showStatus(ctx: ExtensionContext): void {
  if (!queued) {
    const lines = [
      '/continue: nothing queued - /continue <text> to queue a prompt',
    ];
    // Recent events make a queue that died overnight diagnosable.
    const recent = events.recent(3);
    if (recent.length > 0) lines.push('recent:', ...recent);
    ctx.ui.notify(lines.join('\n'), 'info');
    return;
  }
  const when =
    queuedResetAt === null
      ? 'reset time unknown (waiting for a quota check)'
      : `fires ${formatClock(queuedResetAt)} (${formatRemaining(queuedResetAt, 'resetting')})`;
  ctx.ui.notify(
    [
      `/continue queued - ${when}`,
      ...previewLines(queued.prompt),
      ...(events.recent(2).length > 0 ? ['recent:', ...events.recent(2)] : []),
    ].join('\n'),
    'info',
  );
}

function cancelQueued(ctx: ExtensionContext): void {
  if (!queued) {
    ctx.ui.notify('/continue: nothing queued', 'info');
    return;
  }
  state.removeItem(QUEUE_KEY);
  events.log('cancelled');
  clearQueue(ctx);
  ctx.ui.notify('Queued /continue prompt cancelled', 'info');
}

function cancelForProviderSwitch(ctx: ExtensionContext): void {
  state.removeItem(QUEUE_KEY);
  events.log('provider switched - cancelled');
  clearQueue(ctx);
  ctx.ui.notify('provider switched - queued /continue cancelled', 'warning');
}

function enqueue(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string,
  adapter: QuotaAdapter,
  report: QuotaReport,
): void {
  const replaced = queued !== null;
  clearQueue(ctx);
  const generation = ++queueGeneration;
  const sessionId = ctx.sessionManager.getSessionId();
  const provider = adapter.provider;
  queued = { prompt, sessionId, provider, generation };
  queuedResetAt = wakeTime(report);
  state.setItem(QUEUE_KEY, { prompt, sessionId, provider });
  events.log(
    `${replaced ? 'replaced queue' : 'queued'} - ${previewLines(prompt)[0]}`,
  );
  if (replaced) ctx.ui.notify('replaced previous queued prompt', 'info');
  armQuotaResetWatcher(pi, ctx);
  renderWidget(ctx);
  tickTimer = setInterval(() => renderWidget(ctx), 60_000);
  void waitForReset(pi, ctx, adapter, report, generation);
}

/** An exhausted placeholder whose reset lies past every deadline: the
 * wait loop refetches real state within one post-reset poll and never
 * optimistically fires off the synthetic numbers alone. */
export function syntheticReport(provider: string, now: number): QuotaReport {
  return {
    provider,
    windows: [
      {
        label: 'unknown',
        percent: 100,
        resetAt: now - OPTIMISTIC_FIRE_MS,
        blocking: true,
      },
    ],
  };
}

export function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

export type QuotaFallback = { report: QuotaReport; note: string };

/** Keeps the queue alive through a flaky endpoint (e.g. a 502): the cached report for the same provider, else a synthetic exhausted window. */
export function quotaFallback(
  provider: string,
  reason: string,
  cached: CachedQuota | null,
  now: number,
): QuotaFallback {
  if (!cached || cached.report.provider !== provider) {
    return {
      report: syntheticReport(provider, now),
      note: `quota endpoint unreachable (${reason}) - queued with unknown reset time, checking every 60s`,
    };
  }
  return {
    report: cached.report,
    note: `quota endpoint unreachable (${reason}) - using the cached window (${formatAge(now - cached.fetchedAt)} old)`,
  };
}

/** The synthetic report makes the wait loop refetch after one post-reset poll. Queues persisted before the provider was recorded fail the provider check and are cancelled. */
function restoreQueue(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (queued) return;
  const sessionId = ctx.sessionManager.getSessionId();
  const saved = state.getItem<PersistedQueue>(QUEUE_KEY);
  if (
    !saved ||
    typeof saved.prompt !== 'string' ||
    typeof saved.sessionId !== 'string' ||
    saved.sessionId !== sessionId
  ) {
    return;
  }
  const adapter = getQuotaAdapter(saved.provider);
  if (!adapter || saved.provider !== ctx.model?.provider) {
    cancelForProviderSwitch(ctx);
    return;
  }
  ctx.ui.notify('restoring queued /continue prompt', 'info');
  events.log('restored persisted queue');
  enqueue(
    pi,
    ctx,
    saved.prompt,
    adapter,
    syntheticReport(adapter.provider, Date.now()),
  );
}

export default function continueExtension(pi: ExtensionAPI) {
  pi.registerCommand('continue', {
    description:
      "Queue a prompt to send when the active provider's quota window resets",
    getArgumentCompletions: (prefix) => {
      const options = ['status', 'cancel'];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((o) => ({ value: o, label: o }))
        : null;
    },
    handler: async (args, ctx) => {
      const text = args.trim();
      const sub = text.toLowerCase();
      if (sub === 'status') {
        showStatus(ctx);
        return;
      }
      if (sub === 'cancel') {
        cancelQueued(ctx);
        return;
      }
      const provider = ctx.model?.provider;
      const adapter = getQuotaAdapter(provider);
      if (!adapter) {
        ctx.ui.notify(`no quota info for ${provider ?? '(no model)'}`, 'error');
        return;
      }
      const prompt = text || DEFAULT_PROMPT;
      const sessionId = ctx.sessionManager.getSessionId();

      let report: QuotaReport;
      try {
        report = await fetchQuotaReport(adapter, ctx.modelRegistry);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const fallback = quotaFallback(
          adapter.provider,
          reason,
          quotaMonitor.getCachedReport(),
          Date.now(),
        );
        ctx.ui.notify(fallback.note, 'warning');
        report = fallback.report;
      }

      if (hasQuota(report)) {
        // Queue a slot so fireQueued's session guard and claim check apply.
        clearQueue(ctx);
        queued = {
          prompt,
          sessionId,
          provider: adapter.provider,
          generation: ++queueGeneration,
        };
        state.setItem(QUEUE_KEY, {
          prompt,
          sessionId,
          provider: adapter.provider,
        });
        ctx.ui.notify('quota available - sending now', 'info');
        fireQueued(pi, ctx);
        return;
      }

      enqueue(pi, ctx, prompt, adapter, report);
    },
  });

  pi.on('session_start', (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId();
    trackQuotaProvider(ctx.model?.provider, ctx.modelRegistry);
    restoreQueue(pi, ctx);
  });

  pi.on('model_select', (event, ctx) => {
    const provider = event.model.provider;
    trackQuotaProvider(provider, ctx.modelRegistry);
    if (queued && queued.provider !== provider) cancelForProviderSwitch(ctx);
  });

  // A recently fired prompt that bounced on quota is re-queued instead of
  // only hinted (the optimistic fire relies on this to self-heal).
  pi.on('message_end', async (event, ctx) => {
    try {
      const message = event.message;
      if (message.role !== 'assistant') return;
      const assistant = message as AssistantMessage;
      if (assistant.stopReason !== 'error') return;
      const errorMessage = assistant.errorMessage;
      if (typeof errorMessage !== 'string') return;
      const adapter = getQuotaAdapter(ctx.model?.provider);
      if (!adapter) return;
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
      // Some providers' quota errors look like plain throttling, so the
      // adapter needs the current quota to classify the error.
      let report: QuotaReport | null = null;
      try {
        report = await fetchQuotaReport(adapter, ctx.modelRegistry);
      } catch {
        // The cached report is shared across sessions via disk and still knows the reset clock.
        const cached = quotaMonitor.getCachedReport();
        report =
          cached?.report.provider === adapter.provider ? cached.report : null;
      }
      if (!adapter.isQuotaError(errorMessage, report)) return;
      // Teach the shared monitor about the exhaustion right away so its
      // cadence tightens while a queue may be waiting on the reset.
      quotaMonitor.refresh();
      if (fired && report && !hasQuota(report)) {
        firedPrompt = null;
        enqueue(pi, ctx, fired.prompt, adapter, report);
        events.log('fired prompt bounced on quota - re-queued');
        ctx.ui.notify(
          'fired prompt bounced off the quota again - re-queued',
          'warning',
        );
        return;
      }
      ctx.ui.notify(quotaExhaustedHint(adapter.provider, report), 'warning');
    } catch {
      // The hint must never break the turn.
    }
  });

  // The re-queue window only covers the turn the fired prompt started: any
  // other user message ending up in the transcript means the user took
  // over, so a later 429 must not resurrect the fired prompt.
  pi.on('message_end', (event) => {
    if (!firedPrompt || event.message.role !== 'user') return;
    const content = event.message.content;
    const text =
      typeof content === 'string'
        ? content
        : content
            ?.filter((part) => part.type === 'text')
            .map((part) => (part as { text: string }).text)
            .join('');
    if (text !== firedPrompt.prompt) firedPrompt = null;
  });

  // Teardown on quit, /reload, and every session switch. Only the live
  // machinery dies here; the persisted queue stays dormant on disk and is
  // re-armed by restoreQueue when its session next starts.
  pi.on('session_shutdown', (_event, ctx) => {
    failureNotified = false;
    firedPrompt = null;
    clearQueue(ctx);
  });
}
