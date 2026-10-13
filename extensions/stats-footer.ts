/**
 * Stats footer - custom replacement for pi's built-in footer stats line.
 *
 * Footer layout:
 *   line 1: last cwd segment (git branch) • session name   [████░░] 22% 18:15 (4h03m)
 *   line 2: In {input} Out {output} | ▲ {step} | {context}/{window}    {model}
 *   line 3: extension statuses
 *
 * Below 60 columns: cwd line, quota bar, stats; the model name hides.
 *
 * - In / Out : cumulative session input / output tokens, aggregated exactly
 *              like the built-in footer (assistant, toolResult, usage,
 *              compaction, and branch-summary entries all count).
 * - ▲ / ▼    : context growth of the previous step - totalTokens (prompt +
 *              response) of the most recent completed LLM call minus the call
 *              before it. Compaction shrinks the context, so the first call
 *              after a compaction reports a shrinking ▼ (shown in green).
 * - context  : raw estimated context tokens over the model's context window
 *              (e.g. "64k / 1000k") instead of a percentage; "?" while
 *              unknown (right after compaction, before the next response).
 *              Still color-coded: yellow above 70%, red above 90%, otherwise
 *              near-white. Each group has its own hue: I/O teal, per-turn
 *              step near-white, separators dim.
 * - Removed  : cache read/write counters, cache-hit rate, and cost.
 *
 * Values update per LLM call, not per user turn: assistant usage entries are
 * appended at every message_end, the footer recomputes on every render frame
 * (cached by session id / leaf / entry count / model), and message_end and
 * agent_end events nudge a re-render.
 *
 * GLM quota: when the active provider is zai, the 5-hour coding-plan window
 * renders right-aligned on line 1 as a bar with percentage, local reset
 * clock time, and remaining time. The quota is account-wide, so it is
 * fetched on session start, after each turn, and every 5 minutes; the
 * countdown recomputes from the cached reset time on a 1-minute render
 * tick. A failed fetch keeps the last data (dim, `*` marker); the failure
 * logs once per streak, then stays quiet. The bar hides when the provider
 * is not zai or no fetch ever succeeded. /glm-usage prints both quota
 * windows and the plan level. With no usage in the current window the API
 * omits the window reset time; the bar then shows 0% without a countdown
 * (the next request starts a fresh window) - it must not borrow the
 * monthly period reset.
 *
 * The pwd line shows only the last cwd segment and git branch (near-white,
 * session name dim); the model name and thinking level are near-white;
 * extension statuses match the built-in footer. Re-applied automatically on
 * every session switch (/new, /resume, /fork, /clone) and on /reload.
 * Toggle with /stats-footer.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

type PiModel = NonNullable<ExtensionContext["model"]>;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/**
 * Format token counts for compact footer display (same rules as the built-in
 * footer). `megaAt` sets when the k -> M switch happens: I/O counters switch
 * at 1M, but context pairs share the unit until 10M so "64k / 1000k" never
 * becomes "64k / 1.0M". The M unit is always millions; `megaAt` only sets
 * when the switch happens.
 */
export function formatTokens(count: number, megaAt = 1_000_000): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < megaAt) return `${Math.round(count / 1000)}k`;
  if (count < megaAt * 10) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

/** Shorten the cwd like the built-in footer (~ for home). */
function formatCwd(cwd: string, home: string): string {
  if (!home) return cwd;
  const r = relative(resolve(home), resolve(cwd));
  const inside =
    r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  if (!inside) return cwd;
  return r === "" ? "~" : `~${sep}${r}`;
}

/** Collapse whitespace in extension status texts. */
function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// GLM (zai) coding-plan quota. Self-contained so it can be swapped or
// deleted when the provider changes.
// ---------------------------------------------------------------------------

interface QuotaInfo {
  /** Percent of the 5-hour usage window consumed. */
  percent: number;
  /** Epoch ms when the window resets; null when no window is active. */
  resetAt: number | null;
}

interface ZaiQuotaReport {
  level: string;
  window: { percent: number; resetAt: number | null };
  period: {
    percent: number;
    used: number | null;
    total: number | null;
    resetAt: number | null;
  } | null;
}

let quotaInfo: QuotaInfo | null = null;
let quotaStale = false;
let quotaInFlight = false;
let quotaFailureLogged = false;

function readZaiApiKey(): string | null {
  try {
    const dir =
      process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    const key = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))?.zai
      ?.key;
    return typeof key === "string" && key ? key : null;
  } catch {
    return null;
  }
}

async function fetchZaiQuotaReport(): Promise<ZaiQuotaReport> {
  const key = readZaiApiKey();
  if (!key) throw new Error("no zai API key in auth.json");
  const res = await fetch("https://api.z.ai/api/monitor/usage/quota/limit", {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`quota endpoint returned HTTP ${res.status}`);
  return parseZaiQuotaBody(await res.json());
}

/** Parse the /usage/quota/limit response body into a ZaiQuotaReport. */
export function parseZaiQuotaBody(body: any): ZaiQuotaReport {
  const limits: any[] = body?.data?.limits ?? [];
  const win = limits.find((l) => l?.type === "TOKENS_LIMIT");
  const period = limits.find((l) => l?.type === "TIME_LIMIT");
  if (!win && !period) throw new Error("unexpected quota response shape");
  // On a fresh window (no usage yet, e.g. the session idled across a
  // reset) the API reports percentage as null and omits nextResetTime:
  // percent is 0 and resetAt null. Never fall back to the period (monthly)
  // reset here - that would show a ~720h countdown on the 5h window.
  const percent = typeof win?.percentage === "number" ? win.percentage : 0;
  const resetAt =
    typeof win?.nextResetTime === "number" ? win.nextResetTime : null;
  return {
    level: typeof body?.data?.level === "string" ? body.data.level : "?",
    window: { percent, resetAt },
    period:
      period && typeof period.percentage === "number"
        ? {
            percent: period.percentage,
            used:
              typeof period.currentValue === "number"
                ? period.currentValue
                : null,
            total: typeof period.usage === "number" ? period.usage : null,
            resetAt:
              typeof period.nextResetTime === "number"
                ? period.nextResetTime
                : null,
          }
        : null,
  };
}

async function refreshQuota(): Promise<void> {
  if (quotaInFlight) return;
  quotaInFlight = true;
  try {
    const report = await fetchZaiQuotaReport();
    quotaInfo = {
      percent: report.window.percent,
      resetAt: report.window.resetAt,
    };
    quotaStale = false;
    quotaFailureLogged = false;
  } catch (err) {
    // Keep showing the last known window; mark it stale. The first failure
    // of a streak logs once - a persistent outage must not spam.
    if (quotaInfo) quotaStale = true;
    if (!quotaFailureLogged) {
      quotaFailureLogged = true;
      console.log(
        `[stats-footer] quota fetch failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  } finally {
    quotaInFlight = false;
  }
}

function formatRemaining(resetAt: number): string {
  const minutes = Math.ceil((resetAt - Date.now()) / 60_000);
  if (minutes <= 0) return "resetting";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function quotaBarText(theme: Theme): string {
  if (!quotaInfo) return "";
  const { percent, resetAt } = quotaInfo;
  const width = 20;
  const filled = Math.min(width, Math.round((percent / 100) * width));
  const bar = `${"▮".repeat(filled)}${"▯".repeat(width - filled)}`;
  const color = percent >= 80 ? "error" : percent >= 50 ? "warning" : "success";
  const countdown =
    resetAt === null
      ? ""
      : ` ${formatClock(resetAt)} (${formatRemaining(resetAt)})`;
  const text = `${bar} ${percent}%${countdown}`;
  return quotaStale ? theme.fg("dim", `${text}*`) : theme.fg(color, text);
}

// ---------------------------------------------------------------------------
// Stats computation
// ---------------------------------------------------------------------------

interface Stats {
  input: number;
  output: number;
  /** Context growth of the previous step; null until two LLM calls completed. */
  delta: number | null;
  /** Estimated context tokens; null when unknown (right after compaction). */
  contextTokens: number | null;
  contextWindow: number;
  contextPercent: number | null;
}

export function computeStats(ctx: ExtensionContext): Stats {
  // Cumulative input/output totals - same aggregation as the built-in footer.
  let input = 0;
  let output = 0;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "usage") {
      input += entry.usage.input;
      output += entry.usage.output;
    } else if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "assistant") {
        const m = message as AssistantMessage;
        input += m.usage.input;
        output += m.usage.output;
      } else if (message.role === "toolResult" && message.usage) {
        input += message.usage.input;
        output += message.usage.output;
      }
    } else if (
      (entry.type === "branch_summary" || entry.type === "compaction") &&
      entry.usage
    ) {
      input += entry.usage.input;
      output += entry.usage.output;
    }
  }

  // Context growth of the previous step: totalTokens (prompt + response) of
  // the most recent completed LLM call vs. the one before it. Compaction
  // shrinks the context, so the first call after compaction is negative.
  const branch = ctx.sessionManager.getBranch();
  let last: number | null = null;
  let prev: number | null = null;
  for (let i = branch.length - 1; i >= 0 && prev === null; i--) {
    const entry = branch[i];
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "assistant") continue;
    const m = message as AssistantMessage;
    if (m.stopReason === "aborted" || m.stopReason === "error") continue;
    const tokens = calculateContextTokens(m.usage);
    if (tokens <= 0) continue;
    if (last === null) last = tokens;
    else prev = tokens;
  }
  const delta = last !== null && prev !== null ? last - prev : null;

  const contextUsage = ctx.getContextUsage();
  return {
    input,
    output,
    delta,
    contextTokens: contextUsage?.tokens ?? null,
    contextWindow: contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
    contextPercent: contextUsage?.percent ?? null,
  };
}

// ---------------------------------------------------------------------------
// Footer line builders (pure: styled string in, styled string out)
// ---------------------------------------------------------------------------

/** Line 1 left half: last cwd segment (branch) • session name. */
export function pwdLineText(
  cwd: string,
  branch: string,
  sessionName: string,
  theme: Theme,
): string {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const lastSegment =
    formatCwd(cwd, home).split(sep).filter(Boolean).at(-1) || sep;
  let pwd = theme.fg("text", lastSegment);
  if (branch)
    pwd +=
      theme.fg("dim", " (") + theme.fg("text", branch) + theme.fg("dim", ")");
  if (sessionName) pwd += theme.fg("dim", ` • ${sessionName}`);
  return pwd;
}

/** Line 2 left half: In/Out tokens, per-step delta, context/window. */
export function statsParts(s: Stats, theme: Theme): string[] {
  const parts: string[] = [];
  const io: string[] = [];
  if (s.input > 0)
    io.push(theme.fg("syntaxVariable", `In ${formatTokens(s.input)}`));
  if (s.output > 0)
    io.push(theme.fg("syntaxVariable", `Out ${formatTokens(s.output)}`));
  if (io.length > 0) parts.push(io.join(" "));
  if (s.delta !== null) {
    const triangle = s.delta >= 0 ? "▲" : "▼";
    const text = `${triangle} ${formatTokens(Math.abs(s.delta), 10_000_000)}`;
    // Negative means the context shrank (compaction) - highlight it.
    parts.push(
      s.delta < 0 ? theme.fg("success", text) : theme.fg("text", text),
    );
  }
  const contextText =
    s.contextTokens === null
      ? `? / ${formatTokens(s.contextWindow, 10_000_000)}`
      : `${formatTokens(s.contextTokens, 10_000_000)} / ${formatTokens(s.contextWindow, 10_000_000)}`;
  const contextStyled =
    s.contextPercent !== null && s.contextPercent > 90
      ? theme.fg("error", contextText)
      : s.contextPercent !== null && s.contextPercent > 70
        ? theme.fg("warning", contextText)
        : theme.fg("text", contextText);
  parts.push(contextStyled);
  return parts;
}

/** Model id plus thinking level, optionally prefixed with the provider. */
export function modelBaseText(
  model: PiModel | undefined,
  thinkingLevel: string,
  theme: Theme,
): string {
  let text = model
    ? theme.fg("text", model.id)
    : theme.fg("text", "no-model");
  if (model?.reasoning) {
    const level = thinkingLevel || "off";
    text +=
      theme.fg("dim", level === "off" ? " • thinking " : " • ") +
      theme.fg("text", level);
  }
  return text;
}

/** Wide layout line 1: quota right-aligned next to the pwd text. */
export function withQuotaOnLine1(
  line1: string,
  quota: string,
  width: number,
  theme: Theme,
): string {
  const leftWidth = visibleWidth(line1);
  const quotaWidth = visibleWidth(quota);
  if (leftWidth + 2 + quotaWidth <= width) {
    return line1 + " ".repeat(width - leftWidth - quotaWidth) + quota;
  }
  const available = width - quotaWidth - 1;
  return available > 0
    ? truncateToWidth(line1, available, theme.fg("dim", "...")) + " " + quota
    : truncateToWidth(quota, width, "");
}

/** Wide layout line 2: stats left, model right-aligned; drops the model
 * (not the stats) when they do not both fit. */
export function statsAndModelLine(
  parts: string[],
  model: PiModel | undefined,
  thinkingLevel: string,
  showProvider: boolean,
  width: number,
  theme: Theme,
): string {
  let statsLeft = parts.join(theme.fg("dim", " | "));
  let statsLeftWidth = visibleWidth(statsLeft);
  if (statsLeftWidth > width) {
    statsLeft = truncateToWidth(statsLeft, width, "...");
    statsLeftWidth = visibleWidth(statsLeft);
  }
  let right = modelBaseText(model, thinkingLevel, theme);
  if (model && showProvider) {
    const withProvider = `(${model.provider}) ${right}`;
    if (statsLeftWidth + 2 + visibleWidth(withProvider) <= width) {
      right = withProvider;
    }
  }
  const rightWidth = visibleWidth(right);
  if (statsLeftWidth + 2 + rightWidth <= width) {
    const padding = " ".repeat(width - statsLeftWidth - rightWidth);
    return statsLeft + padding + theme.fg("dim", right);
  }
  const available = width - statsLeftWidth - 2;
  if (available > 0) {
    const truncated = truncateToWidth(right, available, "");
    const padding = " ".repeat(
      Math.max(0, width - statsLeftWidth - visibleWidth(truncated)),
    );
    return statsLeft + padding + theme.fg("dim", truncated);
  }
  return statsLeft;
}

/** Line 3: extension statuses (like the built-in footer). */
export function extensionStatusLine(
  statuses: Map<string, string>,
  width: number,
  theme: Theme,
): string | undefined {
  if (statuses.size === 0) return undefined;
  const text = [...statuses.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, t]) => sanitizeStatusText(t))
    .join(" ");
  return truncateToWidth(theme.fg("dim", text), width, theme.fg("dim", "..."));
}

// ---------------------------------------------------------------------------
// Footer installation
// ---------------------------------------------------------------------------

function installStatsFooter(pi: ExtensionAPI, ctx: ExtensionContext) {
  ctx.ui.setFooter((tui, theme, footerData) => {
    const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
    // Usage entries land right after message_end (deferred one tick so the
    // entry is already appended) and agent_end fires when a turn settles -
    // together these re-render the footer at every LLM call, not just at
    // the end of a user turn.
    const unsubMessageEnd = pi.on("message_end", () => {
      setTimeout(() => tui.requestRender(), 0);
    });
    const unsubAgentEnd = pi.on("agent_end", () => {
      tui.requestRender();
      if (ctx.model?.provider === "zai") void refreshQuota();
    });
    // The quota is account-wide (other sessions consume it too): poll every
    // 5 minutes. The 1-minute tick re-renders so the cached countdown stays
    // fresh while idle.
    const quotaTimer = setInterval(() => {
      if (ctx.model?.provider === "zai") void refreshQuota();
    }, 5 * 60_000);
    const tickTimer = setInterval(() => tui.requestRender(), 60_000);

    // Stats recompute only when session content changes; the footer itself
    // renders on every frame.
    let cacheKey = "";
    let cached: Stats | undefined;
    const getStats = (): Stats => {
      const sm = ctx.sessionManager;
      const key = [
        sm.getSessionId(),
        sm.getLeafId(),
        sm.getEntryCount(),
        ctx.model?.id ?? "",
        ctx.thinkingLevel ?? "",
      ].join("|");
      if (!cached || key !== cacheKey) {
        cacheKey = key;
        cached = computeStats(ctx);
      }
      return cached;
    };

    return {
      dispose() {
        unsubBranch();
        unsubMessageEnd();
        unsubAgentEnd();
        clearInterval(quotaTimer);
        clearInterval(tickTimer);
      },
      invalidate() {},
      render(width: number): string[] {
        const s = getStats();

        // Line 1: last cwd segment (git branch) • session name.
        const lines: string[] = [
          truncateToWidth(
            pwdLineText(
              ctx.sessionManager.getCwd(),
              footerData.getGitBranch() ?? "",
              ctx.sessionManager.getSessionName(),
              theme,
            ),
            width,
            theme.fg("dim", "..."),
          ),
        ];

        if (width < 60) {
          // Narrow: quota bar above the stats; the model name hides.
          if (ctx.model?.provider === "zai" && quotaInfo) {
            lines.push(truncateToWidth(quotaBarText(theme), width, ""));
          }
          lines.push(
            truncateToWidth(
              statsParts(s, theme).join(theme.fg("dim", " | ")),
              width,
              theme.fg("dim", "..."),
            ),
          );
        } else {
          // Wide: quota right-aligned on line 1, model right-aligned on line 2.
          const quota =
            ctx.model?.provider === "zai" && quotaInfo
              ? quotaBarText(theme)
              : "";
          if (quota) lines[0] = withQuotaOnLine1(lines[0], quota, width, theme);
          lines.push(
            statsAndModelLine(
              statsParts(s, theme),
              ctx.model,
              ctx.thinkingLevel ?? "",
              !!ctx.model && footerData.getAvailableProviderCount() > 1,
              width,
              theme,
            ),
          );
        }

        const statusLine = extensionStatusLine(
          footerData.getExtensionStatuses(),
          width,
          theme,
        );
        if (statusLine) lines.push(statusLine);
        return lines;
      },
    };
  });
}

export default function statsFooterExtension(pi: ExtensionAPI) {
  let enabled = true;

  // Install on startup and re-install after every session switch
  // (/new, /resume, /fork, /clone) and /reload - pi resets custom UI then.
  pi.on("session_start", (_event, ctx) => {
    if (!enabled || ctx.mode !== "tui") return;
    if (ctx.model?.provider === "zai") void refreshQuota();
    installStatsFooter(pi, ctx);
  });

  pi.registerCommand("stats-footer", {
    description: "Toggle the custom stats footer (In Out ▲ context/window)",
    handler: async (_args, ctx) => {
      enabled = !enabled;
      if (enabled) {
        if (ctx.mode === "tui") installStatsFooter(pi, ctx);
        ctx.ui.notify("Custom stats footer enabled", "info");
      } else {
        ctx.ui.setFooter(undefined);
        ctx.ui.notify("Built-in footer restored", "info");
      }
    },
  });

  pi.registerCommand("glm-usage", {
    description: "Show GLM coding-plan quota (5h window and period usage)",
    handler: async (_args, ctx) => {
      try {
        const report = await fetchZaiQuotaReport();
        const w = report.window;
        const lines = [
          `GLM plan: ${report.level}`,
          w.resetAt === null
            ? `5h window: ${w.percent}% used (no active window)`
            : `5h window: ${w.percent}% used, resets ${formatClock(w.resetAt)} (${formatRemaining(w.resetAt)})`,
        ];
        const p = report.period;
        if (p) {
          const units =
            p.used !== null && p.total !== null
              ? ` (${p.used}/${p.total} units)`
              : "";
          const reset =
            p.resetAt !== null
              ? `, resets ${new Date(p.resetAt).toLocaleString()}`
              : "";
          lines.push(`Period quota: ${p.percent}% used${units}${reset}`);
        }
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (err) {
        ctx.ui.notify(
          `GLM quota unavailable: ${err instanceof Error ? err.message : err}`,
          "error",
        );
      }
    },
  });
}
