/**
 * /schedule — fire a prompt once at a chosen time.
 *
 * Usage:
 *   /schedule in 45m <prompt>        (relative: 30s, 2h30m, 1d12h, ...)
 *   /schedule at 14:30 <prompt>      (today, or tomorrow if already passed)
 *   /schedule at 14:30 tomorrow <prompt>
 *   /schedule status                 (list pending prompts)
 *   /schedule cancel <id>|all
 *
 * Each slot owns one setTimeout; firing sends the prompt as a user message
 * (followUp delivery when the agent is mid-turn) and only in the session it
 * was scheduled in. Slots are persisted in the shared extension state
 * keyed by session id, so they survive /reload, /quit, crashes, and
 * session switches in dormant form and re-arm themselves when their
 * session starts again - a slot whose time passed while no instance had
 * the session open fires within seconds of the next open. A widget above
 * the editor lists pending slots with their fire clock, a live countdown,
 * and a preview; it refreshes once a minute and disappears when the last
 * slot is gone. Timers are cleared on session_shutdown while the persisted
 * slots stay dormant on disk.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  formatClock,
  formatRemaining,
  parseWhen,
} from "./lib/time-utils.ts";
import { createEventLog, state } from "./lib/state.ts";

const WIDGET_KEY = "schedule";
/** State-store key for the persisted slots (survive reloads/restarts). */
const SLOTS_KEY = "schedule";
/** Bounded event log shown by /schedule status. */
const events = createEventLog("schedule:events");
const USAGE =
  "usage: /schedule in 45m <prompt> · /schedule at 14:30 <prompt> · /schedule at 14:30 tomorrow <prompt>";

type Slot = {
  id: number;
  prompt: string;
  fireAt: number;
  /** Session the slot was scheduled in; it re-arms when that session
   * starts again after a switch, reload, or restart. */
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

/** A slot as persisted: the armed Slot minus its live timer. */
type PersistedSlot = {
  id: number;
  prompt: string;
  fireAt: number;
  sessionId: string;
}

const slots = new Map<number, Slot>();
let nextId = 1;
let tickTimer: ReturnType<typeof setInterval> | null = null;
/** Session the extension last saw start; a stale tick must not render. */
let activeSessionId: string | null = null;

// ---------------------------------------------------------------------------
// Widget
// ---------------------------------------------------------------------------

/** First line of the prompt, hard-truncated to a ~70 char width with a
 * trailing ellipsis. */
function previewLine(prompt: string): string {
  const line = prompt.split("\n", 1)[0];
  return line.length > 70 ? `${line.slice(0, 69)}…` : line;
}

function slotLine(slot: Slot): string {
  return `#${slot.id} fires ${formatClock(slot.fireAt)} (${formatRemaining(slot.fireAt)}) · ${previewLine(slot.prompt)}`;
}

function stopTick(): void {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function renderWidget(ctx: ExtensionContext): void {
  if (slots.size === 0) {
    stopTick();
    ctx.ui.setWidget(WIDGET_KEY, undefined);
    return;
  }
  ctx.ui.setWidget(
    WIDGET_KEY,
    [
      `⏳ ${slots.size} scheduled · cancel: /schedule cancel <id>`,
      ...[...slots.values()].map(slotLine),
    ],
    { placement: "aboveEditor" },
  );
}

function ensureTick(ctx: ExtensionContext): void {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    if (
      activeSessionId !== null &&
      ctx.sessionManager.getSessionId() !== activeSessionId
    )
      return;
    renderWidget(ctx);
  }, 60_000);
}

// ---------------------------------------------------------------------------
// Slot lifecycle
// ---------------------------------------------------------------------------

/** The persisted slot list; malformed entries read as absent. */
function persistedSlots(): PersistedSlot[] {
  const saved = state.getItem<unknown>(SLOTS_KEY);
  if (!Array.isArray(saved)) return [];
  return saved.filter(
    (s): s is PersistedSlot =>
      typeof s === "object" &&
      s !== null &&
      typeof (s as PersistedSlot).id === "number" &&
      typeof (s as PersistedSlot).prompt === "string" &&
      typeof (s as PersistedSlot).fireAt === "number" &&
      typeof (s as PersistedSlot).sessionId === "string",
  );
}

function persistSlots(list: PersistedSlot[]): void {
  state.setItem(SLOTS_KEY, list);
}

/** Fresh slot id that cannot collide with persisted ones. */
function nextSlotId(): number {
  const ids = persistedSlots().map((s) => s.id);
  const max = ids.length > 0 ? Math.max(...ids) : 0;
  nextId = Math.max(nextId, max + 1);
  return nextId++;
}

/** Arm a persisted slot: register it in the map and start its timer. A
 * fire time already in the past (a slot missed while no instance had its
 * session open) fires on the next event-loop turn. */
function armSlot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  saved: PersistedSlot,
): Slot {
  const slot: Slot = {
    ...saved,
    timer: setTimeout(
      () => fireSlot(pi, ctx, slot),
      Math.max(0, saved.fireAt - Date.now()),
    ),
  };
  slots.set(saved.id, slot);
  return slot;
}

/** Remove a slot and its timer; re-renders the widget. Persistence is the
 * caller's business: firing claims first, cancel removes explicitly. */
function dropSlot(ctx: ExtensionContext, id: number): boolean {
  const slot = slots.get(id);
  if (!slot) return false;
  clearTimeout(slot.timer);
  slots.delete(id);
  renderWidget(ctx);
  return true;
}

function fireSlot(pi: ExtensionAPI, ctx: ExtensionContext, slot: Slot): void {
  try {
    if (ctx.sessionManager.getSessionId() !== slot.sessionId) {
      events.log(`#${slot.id} session switched at fire time - dormant`);
      ctx.ui.notify(
        `scheduled prompt #${slot.id} dropped: session switched`,
        "warning",
      );
      dropSlot(ctx, slot.id);
      return;
    }
    // Claim the persisted slot first so two instances sharing a session
    // cannot both send it.
    const remaining = persistedSlots();
    const saved = remaining.find(
      (s) => s.id === slot.id && s.sessionId === slot.sessionId,
    );
    if (!saved || saved.prompt !== slot.prompt) {
      events.log(`#${slot.id} claimed elsewhere - dropped`);
      ctx.ui.notify(
        `scheduled prompt #${slot.id} already sent or replaced elsewhere - dropping`,
        "info",
      );
      dropSlot(ctx, slot.id);
      return;
    }
    persistSlots(remaining.filter((s) => s !== saved));
    events.log(`sent #${slot.id}`);
    // sendUserMessage always triggers a turn when idle; while streaming it
    // needs an explicit delivery mode - followUp waits for the current turn.
    const send = ctx.isIdle()
      ? pi.sendUserMessage(slot.prompt)
      : pi.sendUserMessage(slot.prompt, { deliverAs: "followUp" });
    ctx.ui.notify(`scheduled prompt #${slot.id} sent`, "info");
    dropSlot(ctx, slot.id);
    send.catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.log(`[schedule] sending #${slot.id} failed: ${message}`);
      events.log(`sending #${slot.id} failed: ${message}`);
      ctx.ui.notify(
        `Sending scheduled prompt #${slot.id} failed (${message}) - schedule it again`,
        "warning",
      );
    });
  } catch (err) {
    // A timer path must never crash the host; the slot simply goes away.
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[schedule] firing #${slot.id} failed: ${message}`);
    events.log(`firing #${slot.id} failed: ${message}`);
    dropSlot(ctx, slot.id);
  }
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

function showStatus(ctx: ExtensionContext): void {
  if (slots.size === 0) {
    const lines = ["/schedule: nothing scheduled - /schedule in 30m <prompt>"];
    // Recent events make slots that died overnight diagnosable.
    const recent = events.recent(3);
    if (recent.length > 0) lines.push("recent:", ...recent);
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }
  ctx.ui.notify([...slots.values()].map(slotLine).join("\n"), "info");
}

function cancelSlots(ctx: ExtensionContext, target: string): void {
  if (slots.size === 0) {
    ctx.ui.notify("/schedule: nothing scheduled", "info");
    return;
  }
  if (!target) {
    ctx.ui.notify("usage: /schedule cancel <id>|all", "warning");
    return;
  }
  if (target.toLowerCase() === "all") {
    const count = slots.size;
    for (const slot of slots.values()) clearTimeout(slot.timer);
    slots.clear();
    // Only this session's slots go; other sessions' stay dormant.
    const sessionId = ctx.sessionManager.getSessionId();
    persistSlots(persistedSlots().filter((s) => s.sessionId !== sessionId));
    events.log(`cancelled ${count} scheduled prompt(s)`);
    renderWidget(ctx);
    ctx.ui.notify(
      `cancelled ${count} scheduled prompt${count === 1 ? "" : "s"}`,
      "info",
    );
    return;
  }
  const id = Number(target);
  if (!Number.isInteger(id) || !dropSlot(ctx, id)) {
    ctx.ui.notify(`/schedule cancel: no scheduled prompt #${target}`, "warning");
    return;
  }
  const sessionId = ctx.sessionManager.getSessionId();
  persistSlots(
    persistedSlots().filter(
      (s) => !(s.id === id && s.sessionId === sessionId),
    ),
  );
  events.log(`cancelled #${id}`);
  ctx.ui.notify(`cancelled #${id}`, "info");
}

/**
 * Re-arm slots persisted by an earlier process (/quit, crash, /reload) or
 * an earlier session in this one, when their session starts again. A slot
 * whose fire time already passed fires on the next event-loop turn.
 */
function restoreSlots(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const sessionId = ctx.sessionManager.getSessionId();
  const mine = persistedSlots().filter((s) => s.sessionId === sessionId);
  if (mine.length === 0) return;
  ctx.ui.notify(
    `restoring ${mine.length} scheduled prompt${mine.length === 1 ? "" : "s"}`,
    "info",
  );
  events.log(
    `restored ${mine.length} scheduled prompt(s) (${mine
      .map((s) => `#${s.id}`)
      .join(" ")})`,
  );
  for (const saved of mine) {
    if (!slots.has(saved.id)) armSlot(pi, ctx, saved);
  }
  renderWidget(ctx);
  ensureTick(ctx);
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function scheduleExtension(pi: ExtensionAPI) {
  pi.registerCommand("schedule", {
    description: "Schedule a prompt to fire later (in 45m / at 14:30)",
    getArgumentCompletions: (prefix) => {
      const options = ["status", "cancel"];
      if (prefix.startsWith("cancel")) options.push("all");
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((o) => ({ value: o, label: o }))
        : null;
    },
    handler: async (args, ctx) => {
      const text = args.trim();
      const [sub, ...rest] = text.split(/\s+/);
      const lower = sub.toLowerCase();
      if (lower === "status" || lower === "") {
        showStatus(ctx);
        return;
      }
      if (lower === "cancel") {
        cancelSlots(ctx, rest.join(" "));
        return;
      }
      const parsed = parseWhen(text, Date.now());
      if ("error" in parsed) {
        ctx.ui.notify(`${parsed.error}\n${USAGE}`, "warning");
        return;
      }
      const id = nextSlotId();
      const saved: PersistedSlot = {
        id,
        prompt: parsed.prompt,
        fireAt: parsed.fireAt,
        sessionId: ctx.sessionManager.getSessionId(),
      };
      persistSlots([...persistedSlots(), saved]);
      const slot = armSlot(pi, ctx, saved);
      events.log(`scheduled #${id} - ${previewLine(slot.prompt)}`);
      ctx.ui.notify(
        `scheduled #${id} fires ${formatClock(slot.fireAt)} (${formatRemaining(slot.fireAt)})`,
        "info",
      );
      renderWidget(ctx);
      ensureTick(ctx);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    activeSessionId = ctx.sessionManager.getSessionId();
    restoreSlots(pi, ctx);
  });

  // Teardown on quit, /reload, and every session switch. Only the live
  // machinery dies here; the persisted slots stay dormant on disk and are
  // re-armed by restoreSlots when their session next starts.
  pi.on("session_shutdown", (_event, ctx) => {
    for (const slot of slots.values()) clearTimeout(slot.timer);
    slots.clear();
    stopTick();
    activeSessionId = null;
    ctx.ui.setWidget(WIDGET_KEY, undefined);
  });
}
