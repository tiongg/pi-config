/**
 * telegram-remote - drive the current pi session from a Telegram forum
 * topic (one topic per session).
 *
 * Layers: telegram.ts owns the grammY transport (zero pi imports); this
 * module maps THIS session onto one topicId, wires pi events outbound and
 * injects inbound messages via pi.sendUserMessage(). Inbound messages for
 * a foreign topicId are ignored at the bridge - that is the seam a future
 * multi-session build will hook into.
 *
 * TUI commands: /remote on [label] | off | status | setup.
 * State persists as "telegram-remote" custom entries on the session
 * branch ({ topicId, label } or { deleted: true }); polling is never
 * auto-started, only via /remote on or the /remote setup probe.
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PollConflictError,
  TelegramTransport,
  type TelegramCallback,
  type TelegramMessage,
} from "./telegram.ts";
import { escapeHtml, markdownChunks } from "./markdown.ts";
import {
  clearRemoteAskProvider,
  setRemoteAskProvider,
  type RemoteAsk,
  type RemoteAskProvider,
} from "../lib/remote-ask.ts";

type RemoteConfig = {
  botToken: string;
  chatId: number;
  allowedUserIds: number[];
  notifyTools: string[];
  relayPermissions: boolean;
  permissionTimeoutMin: number;
};

type StoredState = {
  topicId: number;
  label: string;
};

type LockInfo = {
  pid: number;
  ts: string;
  label?: string;
};

const CONFIG_PATH = fileURLToPath(
  new URL("../../config/remote.config.json", import.meta.url),
);
const LOCK_PATH = fileURLToPath(
  new URL("../../config/.telegram-remote.lock", import.meta.url),
);
const EXAMPLE_RELATIVE = "extensions/telegram-remote/remote.config.example.json";
const LOCK_REFRESH_MS = 60_000;
const SHUTDOWN_SEND_TIMEOUT_MS = 5_000;
const FORWARD_CHUNK_CHARS = 3800;
const DIGEST_CHUNK_CHARS = 3800;
const DEFAULT_LABEL = "pi-session";

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => (part as { type?: string }).type === "text")
    .map((part) => String((part as { text?: string }).text ?? ""))
    .join("\n");
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/** One-line tool-args summary: agent + task for subagent-style calls, JSON otherwise. */
function summarizeArgs(args: unknown, cap: number): string {
  const input = (args ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof input.agent === "string" && typeof input.task === "string") {
    parts.push(`${input.agent} - ${input.task}`);
  }
  for (const key of ["tasks", "chain"]) {
    if (Array.isArray(input[key])) {
      for (const item of input[key]) {
        const entry = item as { agent?: string; task?: string };
        parts.push(
          entry.agent && entry.task
            ? `${entry.agent}: ${entry.task}`
            : JSON.stringify(item),
        );
      }
    }
  }
  const text = parts.length > 0 ? parts.join("; ") : JSON.stringify(input);
  return text.length > cap ? `${text.slice(0, Math.max(0, cap - 1))}...` : text;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function loadConfig(): Promise<RemoteConfig> {
  const fail = (detail: string): Error =>
    new Error(
      `${detail}. Copy ${EXAMPLE_RELATIVE} to ${CONFIG_PATH} and fill it in (see extensions/telegram-remote/README.md).`,
    );
  let raw: string;
  try {
    raw = await readFile(CONFIG_PATH, "utf8");
  } catch {
    throw fail(`config file not found: ${CONFIG_PATH}`);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw fail(
      `invalid JSON in ${CONFIG_PATH} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const botToken = parsed.botToken;
  if (typeof botToken !== "string" || !botToken.trim()) {
    throw fail("botToken is empty");
  }
  const rawChatId = parsed.chatId;
  const chatId = Number(rawChatId);
  if (!rawChatId || !Number.isFinite(chatId) || chatId === 0) {
    throw fail("chatId is missing");
  }
  const allowed = Array.isArray(parsed.allowedUserIds)
    ? parsed.allowedUserIds.map(Number).filter((id) => Number.isFinite(id))
    : [];
  if (allowed.length === 0) {
    throw fail("allowedUserIds is empty");
  }
  return {
    botToken: botToken.trim(),
    chatId,
    allowedUserIds: allowed,
    notifyTools: Array.isArray(parsed.notifyTools)
      ? parsed.notifyTools.map(String)
      : ["subagent"],
    relayPermissions: parsed.relayPermissions !== false,
    permissionTimeoutMin:
      typeof parsed.permissionTimeoutMin === "number" &&
      parsed.permissionTimeoutMin > 0
        ? parsed.permissionTimeoutMin
        : 10,
  };
}

const HELP_HTML = [
  "<b>topic commands</b>",
  "/steer &lt;text&gt; - steer the running agent",
  "/stop - abort the current run",
  "/status - show remote status",
  "/help - list these commands",
].join("\n");

export default function telegramRemote(pi: ExtensionAPI) {
  let config: RemoteConfig | undefined;
  let transport: TelegramTransport | undefined;
  let active: { topicId: number; label: string; since: number } | undefined;
  let stored: StoredState | undefined;
  let runtimeCtx: ExtensionCommandContext | undefined;

  let probing = false;
  let probeTransport: TelegramTransport | undefined;

  let lockTimer: ReturnType<typeof setInterval> | undefined;
  let lockLabel = "";

  let runStart: number | undefined;
  let toolCount = 0;
  let lastAssistantText: string | undefined;

  // Queued (followUp) messages awaiting delivery; matched and quoted as
  // "sent" when pi actually delivers them (user message_end).
  const pendingQueued: { text: string; messageId: number }[] = [];

  // Loop guard for bridge-injected user messages (cleared belatedly on
  // purpose: sendUserMessage triggers the turn asynchronously).
  let injecting = false;
  // Remote asks in flight; gates the ui_prompt_start forward so the topic
  // does not get a "waiting for input" echo next to its own button message.
  let askDepth = 0;

  function audit(text: string): void {
    runtimeCtx?.ui.notify(text, "info");
  }

  // --- lock file ---------------------------------------------------------

  async function readLock(): Promise<LockInfo | undefined> {
    try {
      return JSON.parse(await readFile(LOCK_PATH, "utf8")) as LockInfo;
    } catch {
      return undefined;
    }
  }

  async function writeLock(label: string): Promise<void> {
    lockLabel = label;
    await mkdir(dirname(LOCK_PATH), { recursive: true });
    await writeFile(
      LOCK_PATH,
      `${JSON.stringify({ pid: process.pid, ts: new Date().toISOString(), label }, null, "\t")}\n`,
    );
  }

  async function refreshLock(): Promise<void> {
    if (!lockLabel) return;
    try {
      await writeLock(lockLabel);
    } catch {
      // Next refresh tick retries; losing a refresh is not fatal.
    }
  }

  async function removeLock(): Promise<void> {
    lockLabel = "";
    await rm(LOCK_PATH, { force: true });
  }

  function startLockRefresh(): void {
    stopLockRefresh();
    lockTimer = setInterval(() => void refreshLock(), LOCK_REFRESH_MS);
    lockTimer.unref?.();
  }

  function stopLockRefresh(): void {
    if (lockTimer) clearInterval(lockTimer);
    lockTimer = undefined;
  }

  /** False (with a loud notify) when a live foreign pid owns the poller. */
  async function acquireLock(label: string, ctx: ExtensionContext): Promise<boolean> {
    const lock = await readLock();
    if (lock && lock.pid !== process.pid && pidAlive(lock.pid)) {
      ctx.ui.notify(
        `another session owns the Telegram poller (pid ${lock.pid}, since ${lock.ts}${lock.label ? `, ${lock.label}` : ""})`,
        "error",
      );
      return false;
    }
    await writeLock(label);
    return true;
  }

  async function ownershipText(): Promise<string> {
    const lock = await readLock();
    if (!lock) return "poller: unowned";
    if (lock.pid === process.pid) {
      return `poller: owned by this session (pid ${lock.pid}${lock.label ? `, ${lock.label}` : ""})`;
    }
    const state = pidAlive(lock.pid) ? "owned" : "stale lock";
    return `poller: ${state} by pid ${lock.pid}${lock.label ? ` (${lock.label})` : ""}, since ${lock.ts}`;
  }

  // --- inbound -----------------------------------------------------------

  function inject(
    ctx: ExtensionCommandContext,
    text: string,
    mode: "normal" | "steer",
    sourceMessageId?: number,
  ): void {
    const busy = ctx.signal !== undefined;
    const current = active;
    const sender = transport;
    injecting = true;
    setTimeout(() => {
      injecting = false;
    }, 2000).unref?.();
    if (busy) {
      pi.sendUserMessage(`[tg] ${text}`, {
        deliverAs: mode === "steer" ? "steer" : "followUp",
      });
      if (mode === "normal" && current && sender) {
        if (sourceMessageId) {
          pendingQueued.push({
            text: `[tg] ${text}`,
            messageId: sourceMessageId,
          });
        }
        void sender.sendToTopic(
          current.topicId,
          "queued - will run after current turn",
        );
      }
    } else {
      pi.sendUserMessage(`[tg] ${text}`);
    }
  }

  async function handleTopicCommand(
    ctx: ExtensionCommandContext,
    text: string,
  ): Promise<void> {
    const current = active;
    const sender = transport;
    if (!current || !sender) return;
    const cmd = text.split(/\s+/, 1)[0].toLowerCase();
    const arg = text.slice(cmd.length).trim();
    switch (cmd) {
      case "/steer":
        if (!arg) {
          await sender.sendToTopic(current.topicId, "usage: /steer &lt;text&gt;");
          return;
        }
        inject(ctx, arg, "steer");
        return;
      case "/stop":
        ctx.abort();
        await sender.sendToTopic(current.topicId, "stop requested");
        return;
      case "/status":
        await sender.sendToTopic(
          current.topicId,
          escapeHtml(`${statusLine()}\n${await ownershipText()}`),
        );
        return;
      case "/help":
        await sender.sendToTopic(current.topicId, HELP_HTML);
        return;
      default:
        await sender.sendToTopic(current.topicId, "unknown command");
    }
  }

  /** Starts polling; rejects (e.g. PollConflictError) so /remote on can fail loudly. */
  async function wireInbound(ctx: ExtensionCommandContext): Promise<void> {
    const sender = transport;
    if (!sender) return;
    await sender.start(
      (msg: TelegramMessage) => {
        const current = active;
        const cfg = config;
        if (!current || !cfg) return;
        if (msg.chatId !== cfg.chatId) return;
        if (msg.topicId !== current.topicId) return;
        if (!cfg.allowedUserIds.includes(msg.fromUserId)) {
          audit(`ignored telegram message from user ${msg.fromUserId}`);
          return;
        }
        const text = msg.text?.trim();
        if (msg.isMedia || !text) {
          void sender.sendToTopic(current.topicId, "media not supported (yet)");
          return;
        }
        if (text.startsWith("/")) {
          void handleTopicCommand(ctx, text);
          return;
        }
        inject(ctx, text, "normal", msg.messageId);
      },
      (callback: TelegramCallback) => {
        const cfg = config;
        if (cfg && !cfg.allowedUserIds.includes(callback.fromUserId)) {
          audit(`ignored telegram callback from user ${callback.fromUserId}`);
        }
      },
    );
  }

  // --- lifecycle ---------------------------------------------------------

  async function deactivate(): Promise<void> {
    clearRemoteAskProvider(askProvider);
    pendingQueued.length = 0;
    active = undefined;
    runtimeCtx = undefined;
    stopLockRefresh();
    await removeLock();
    await transport?.stop();
  }

  async function stopProbe(): Promise<void> {
    probing = false;
    stopLockRefresh();
    await removeLock();
    await probeTransport?.stop();
    probeTransport = undefined;
  }

  function statusLine(): string {
    if (active) {
      return `active - ${active.label} (topic ${active.topicId}, up ${formatDuration(Date.now() - active.since)})`;
    }
    if (stored) {
      return `paused - stored topic '${stored.label}' (id ${stored.topicId})`;
    }
    return "inactive";
  }

  /**
   * Answers gate prompts (extensions/lib/remote-ask) in the topic.
   * Returns a cancellable handle: askUser races this against a TUI confirm
   * and cancels the loser, so approvals are answerable from both sides.
   */
  const askProvider: RemoteAskProvider = (
    question,
    detail,
    timeoutMs,
  ): RemoteAsk => {
    const current = active;
    const sender = transport;
    const cfg = config;
    if (!current || !sender || !cfg) {
      return { answer: Promise.resolve(undefined), cancel: () => {} };
    }
    const html = [
      "<b>approval needed</b>",
      `<pre>${escapeHtml(question)}</pre>`,
      detail ? `<code>${escapeHtml(detail)}</code>` : "",
    ]
      .filter(Boolean)
      .join("\n");
    askDepth++;
    const ask = sender.askInTopic(
      current.topicId,
      html,
      [
        { label: "Allow", data: "allow" },
        { label: "Deny", data: "deny" },
      ],
      {
        timeoutMs: cfg.permissionTimeoutMin
          ? cfg.permissionTimeoutMin * 60_000
          : timeoutMs,
        accept: (callback) => {
          if (cfg.allowedUserIds.includes(callback.fromUserId)) return true;
          audit(`ignored telegram callback from user ${callback.fromUserId}`);
          return false;
        },
      },
    );
    const done = () => {
      askDepth--;
    };
    void ask.result.then(done, done);
    return {
      answer: ask.result.then((outcome) => {
        if (outcome === undefined) return undefined; // not sent or cancelled
        if (outcome === "timeout") return false; // fail-safe deny
        return outcome.data === "allow";
      }),
      cancel: (reason) => {
        ask.cancel(reason ? `<i>${escapeHtml(reason)}</i>` : undefined);
      },
    };
  };

  function makeTransport(
    cfg: RemoteConfig,
    ctx: ExtensionContext,
  ): TelegramTransport {
    return new TelegramTransport({
      botToken: cfg.botToken,
      chatId: cfg.chatId,
      onError: (err) => {
        if (err instanceof PollConflictError) {
          ctx.ui.notify(
            "another session owns the Telegram poller; remote deactivated",
            "error",
          );
          void deactivate();
          return;
        }
        ctx.ui.notify(`telegram: ${err.message}`, "error");
      },
    });
  }

  // --- TUI commands ------------------------------------------------------

  async function cmdOn(
    labelArg: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    if (active) {
      ctx.ui.notify(
        `remote already active - ${active.label} (topic ${active.topicId})`,
        "warning",
      );
      return;
    }
    if (probing) {
      ctx.ui.notify(
        "setup probe is running; run /remote setup to stop it first",
        "error",
      );
      return;
    }
    let cfg: RemoteConfig;
    try {
      cfg = await loadConfig();
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      return;
    }
    const label = labelArg || pi.getSessionName() || DEFAULT_LABEL;
    if (!(await acquireLock(label, ctx))) return;
    const sender = makeTransport(cfg, ctx);
    try {
      config = cfg;
      transport = sender;
      runtimeCtx = ctx;
      await wireInbound(ctx);
      startLockRefresh();
      let topicId: number;
      let topicLabel: string;
      if (stored && (await sender.topicExists(stored.topicId))) {
        topicId = stored.topicId;
        topicLabel = stored.label;
      } else {
        topicId = await sender.createTopic(label);
        topicLabel = label;
      }
      active = { topicId, label: topicLabel, since: Date.now() };
      if (cfg.relayPermissions) setRemoteAskProvider(askProvider);
      stored = { topicId, label: topicLabel };
      pi.appendEntry("telegram-remote", { topicId, label: topicLabel });
      await sender.sendToTopic(
        topicId,
        [
          "<b>pi remote active</b>",
          `<code>${escapeHtml(topicLabel)}</code>`,
          "Messages in this topic reach the pi session. /help lists commands.",
        ].join("\n"),
      );
      ctx.ui.notify(
        `Telegram remote active - ${topicLabel} (topic ${topicId})`,
        "info",
      );
    } catch (err) {
      if (err instanceof PollConflictError) {
        ctx.ui.notify(
          "another session owns the Telegram poller (Telegram reports a competing getUpdates request)",
          "error",
        );
      } else {
        ctx.ui.notify(
          `telegram remote failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
      await deactivate();
    }
  }

  async function cmdOff(ctx: ExtensionCommandContext): Promise<void> {
    const current = active;
    const sender = transport;
    if (!current || !sender) {
      ctx.ui.notify("remote is not active", "warning");
      return;
    }
    let confirmed = false;
    if (ctx.hasUI) {
      confirmed = await ctx.ui.confirm(
        `Delete Telegram topic '${current.label}'?`,
        "Its chat history cannot be undone.",
      );
    }
    if (!confirmed) {
      await sender.sendToTopic(
        current.topicId,
        "<b>paused</b> - disabled from the TUI\nrun /remote on to reconnect",
      );
      await deactivate();
      ctx.ui.notify(
        `remote stopped; topic '${current.label}' kept`,
        "info",
      );
      return;
    }
    try {
      await sender.deleteTopic(current.topicId);
    } catch (err) {
      ctx.ui.notify(
        `could not delete topic: ${err instanceof Error ? err.message : String(err)} (continuing)`,
        "warning",
      );
    }
    pi.appendEntry("telegram-remote", { deleted: true });
    stored = undefined;
    await deactivate();
    ctx.ui.notify(`remote off; topic '${current.label}' deleted`, "info");
  }

  async function cmdStatus(ctx: ExtensionCommandContext): Promise<void> {
    const lines = [statusLine()];
    if (!active && stored) {
      try {
        config = config ?? (await loadConfig());
        const probe = makeTransport(config, ctx);
        const exists = await probe.topicExists(stored.topicId);
        lines.push(
          exists
            ? `topic '${stored.label}' (id ${stored.topicId}) still exists; /remote on reconnects to it`
            : `topic '${stored.label}' (id ${stored.topicId}) no longer exists; /remote on creates a new one`,
        );
      } catch {
        lines.push(
          `topic existence unknown (config unavailable); /remote on will check`,
        );
      }
    }
    lines.push(await ownershipText());
    ctx.ui.notify(lines.join("\n"), "info");
  }

  async function cmdSetup(ctx: ExtensionCommandContext): Promise<void> {
    if (probing) {
      await stopProbe();
      ctx.ui.notify("setup probe stopped", "info");
      return;
    }
    if (active) {
      ctx.ui.notify("remote is active; run /remote off first", "error");
      return;
    }
    let cfg: RemoteConfig;
    try {
      cfg = await loadConfig();
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      return;
    }
    if (!(await acquireLock("setup probe", ctx))) return;
    const probe = makeTransport(cfg, ctx);
    try {
      config = cfg;
      await probe.start((msg: TelegramMessage) => {
        if (msg.chatType !== "group" && msg.chatType !== "supergroup") return;
        ctx.ui.notify(
          `chat_id: ${msg.chatId}, user_id: ${msg.fromUserId}, text: ${msg.text ?? "(no text)"}`,
          "info",
        );
      });
      startLockRefresh();
      probeTransport = probe;
      probing = true;
      ctx.ui.notify(
        "setup probe running: send a message in the group to see its chat_id and user_id here; /remote setup again to stop",
        "info",
      );
    } catch (err) {
      if (err instanceof PollConflictError) {
        ctx.ui.notify(
          "another session owns the Telegram poller (Telegram reports a competing getUpdates request)",
          "error",
        );
      } else {
        ctx.ui.notify(
          `telegram setup failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
      stopLockRefresh();
      await removeLock();
      await probe.stop();
    }
  }

  pi.registerCommand("remote", {
    description: "Control pi from a Telegram forum topic (on/off/status/setup)",
    getArgumentCompletions: (prefix) => {
      const subs = ["on", "off", "status", "setup"].filter((s) =>
        s.startsWith(prefix),
      );
      return subs.length > 0 ? subs.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/);
      const sub = parts[0];
      const rest = parts.slice(1).join(" ");
      switch (sub) {
        case "on":
          await cmdOn(rest, ctx);
          return;
        case "off":
          await cmdOff(ctx);
          return;
        case "status":
          await cmdStatus(ctx);
          return;
        case "setup":
          await cmdSetup(ctx);
          return;
        default:
          ctx.ui.notify(
            "usage: /remote on [label] | off | status | setup",
            "warning",
          );
      }
    },
  });

  // --- pi events ---------------------------------------------------------

  pi.on("session_start", (_event, ctx) => {
    stored = undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== "telegram-remote") {
        continue;
      }
      const data = entry.data as
        | { topicId?: number; label?: string; deleted?: boolean }
        | undefined;
      stored =
        data && !data.deleted && typeof data.topicId === "number"
          ? { topicId: data.topicId, label: data.label ?? DEFAULT_LABEL }
          : undefined;
    }
  });

  pi.on("session_shutdown", async (event) => {
    if (probing) await stopProbe();
    const current = active;
    const sender = transport;
    if (!current || !sender) return;
    const reasonText =
      event.reason === "quit"
        ? "pi exited"
        : event.reason === "reload"
          ? "runtime reloaded"
          : "session switched";
    await withTimeout(
      sender.sendToTopic(
        current.topicId,
        `<b>paused</b> - ${escapeHtml(reasonText)}\nresume the session and run /remote on to reconnect`,
      ),
      SHUTDOWN_SEND_TIMEOUT_MS,
    );
    await deactivate();
  });

  pi.on("agent_start", () => {
    runStart = Date.now();
    toolCount = 0;
    lastAssistantText = undefined;
  });

  pi.on("agent_settled", async (event) => {
    const started = runStart;
    runStart = undefined;
    const current = active;
    const sender = transport;
    if (!current || !sender || started === undefined) return;
    const subtext = `Done in ${formatDuration(Date.now() - started)} - ${toolCount} tool call${toolCount === 1 ? "" : "s"}`;
    const body = event.aborted
      ? ["Run aborted"]
      : lastAssistantText?.trim()
        ? markdownChunks(lastAssistantText, DIGEST_CHUNK_CHARS)
        : [];
    if (body.length === 0) {
      await sender.sendToTopic(
        current.topicId,
        `<i>${escapeHtml(subtext)}, no output</i>`,
      );
      return;
    }
    for (let i = 0; i < body.length; i++) {
      const tail =
        i === body.length - 1 ? `\n\n<i>${escapeHtml(subtext)}</i>` : "";
      await sender.sendToTopic(current.topicId, body[i] + tail);
    }
  });

  pi.on("tool_execution_start", async (event) => {
    const current = active;
    const sender = transport;
    if (!current || !sender) return;
    if (!config?.notifyTools.includes(event.toolName)) return;
    const summary = summarizeArgs(event.args, 80);
    await sender.sendToTopic(
      current.topicId,
      `-&gt; ${escapeHtml(event.toolName)}: ${escapeHtml(summary)}`,
    );
  });

  pi.on("tool_execution_end", (event) => {
    if (runStart !== undefined && !event.parentToolCallId) toolCount += 1;
  });

  pi.on("message_end", async (event) => {
    const message = event.message as { role: string; content: unknown };
    if (message.role === "assistant") {
      lastAssistantText = messageText(message.content) || undefined;
      return;
    }
    const current = active;
    const sender = transport;
    if (!current || !sender || message.role !== "user") return;
    const text = messageText(message.content);
    if (text.startsWith("[tg] ")) {
      // A queued telegram message reached the agent: quote it as sent.
      const index = pendingQueued.findIndex((q) => q.text === text);
      if (index !== -1) {
        const [queued] = pendingQueued.splice(index, 1);
        await sender.sendToTopic(current.topicId, "sent", {
          replyToMessageId: queued.messageId,
        });
      }
      return;
    }
    if (injecting) return;
    for (const chunk of markdownChunks(text, FORWARD_CHUNK_CHARS)) {
      await sender.sendToTopic(
        current.topicId,
        `<b>TUI</b>\n<blockquote>${chunk}</blockquote>`,
      );
    }
  });

  pi.on("ui_prompt_start", async (event) => {
    const current = active;
    const sender = transport;
    if (!current || !sender) return;
    // A two-sided ask already put the question in the topic with buttons;
    // forwarding "waiting for input" for it would be noise.
    if (askDepth > 0) return;
    const title = event.title ? `: ${event.title}` : "";
    await sender.sendToTopic(
      current.topicId,
      escapeHtml(`waiting for input in the TUI (${event.kind}${title})`),
    );
  });

  pi.on("ui_prompt_end", async () => {
    const current = active;
    const sender = transport;
    if (!current || !sender) return;
    await sender.sendToTopic(current.topicId, "resumed");
  });
}
