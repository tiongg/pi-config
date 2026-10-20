/**
 * Stats footer - custom replacement for pi's built-in footer stats line.
 *
 * Footer layout:
 *   line 1: last cwd segment (git branch) • session name   [████░░] 22% 18:15 (4h03m)
 *   line 2: In {input} Out {output} | ▲ {step} | {context}/{window}    {model}
 *   line 3: extension statuses
 *
 * Below 60 columns: cwd line, quota bar, stats; the model name and the
 * secondary quota segments hide.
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
 * Quota: when the active provider has a quota adapter (lib/quota), its
 * 5-hour window renders right-aligned on line 1 as a bar with percentage,
 * local reset clock time, and remaining time, followed by compact
 * segments for the other blocking windows (" · wk 13%"). When one of
 * those is exhausted the 5h bar collapses and only that window shows,
 * with its reset day/clock and remaining time. Non-blocking windows (zai
 * monthly) stay out of the footer. The quota is account-wide, so the data
 * comes from the shared monitor in lib/quota-monitor.ts, pointed at the
 * active provider on session start and model change: while the footer
 * is installed it subscribes (keeping one poll loop alive for all
 * extensions), the monitor polls every 5 minutes mid-window, at most every
 * minute while exhausted, and every 15s through a reset, plus a nudge
 * after each turn; the countdown recomputes from the cached reset time on
 * a 1-minute render tick. A failed fetch keeps the last data (dim, `*`
 * marker); the failure logs once per streak, then stays quiet. The quota
 * hides when the provider has no adapter or no fetch ever succeeded.
 * /usage [provider] prints every window and the plan of the active (or
 * named) provider. With no usage in the current window the API omits the
 * window reset time; the bar then shows 0% without a countdown (the next
 * request starts a fresh window).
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
import { isAbsolute, relative, resolve, sep } from "node:path";

import { getQuotaAdapter } from "../lib/quota/quota-registry.ts";
import { fetchQuotaReport } from "../lib/quota/quota.service.ts";
import type { QuotaReport, QuotaWindow } from "../lib/quota/quota.types.ts";
import { quotaMonitor, trackQuotaProvider } from "../lib/quota-monitor.ts";
import { formatClock, formatRemaining } from "../lib/time-utils.ts";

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

// ---------------------------------------------------------------------------
// Provider quota. Fetching, polling cadence, and reset detection live in the
// shared monitor (lib/quota-monitor.ts); this layer only caches the latest
// report and renders it.
// ---------------------------------------------------------------------------

let quotaReport: QuotaReport | null = null;
let quotaStale = false;
let quotaFailureLogged = false;

const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Countdown that switches to days past 24h: "45m", "4h03m", "2d3h". */
export function formatCountdown(resetAt: number): string {
  const minutes = Math.ceil((resetAt - Date.now()) / 60_000);
  if (minutes < 1440) return formatRemaining(resetAt, "resetting");
  return `${Math.floor(minutes / 1440)}d${Math.floor((minutes % 1440) / 60)}h`;
}

/** Reset clock, prefixed with the weekday once it is a day or more away. */
function formatResetClock(resetAt: number): string {
  const clock = formatClock(resetAt);
  return resetAt - Date.now() >= DAY_MS
    ? `${WEEKDAYS[new Date(resetAt).getDay()]} ${clock}`
    : clock;
}

const quotaColor = (percent: number) =>
  percent >= 80 ? "error" : percent >= 50 ? "warning" : "success";

type QuotaSegment = { text: string; percent: number };

function barSegment(w: QuotaWindow): QuotaSegment {
  const width = 20;
  const filled = Math.min(width, Math.round((w.percent / 100) * width));
  const bar = `${"▮".repeat(filled)}${"▯".repeat(width - filled)}`;
  const countdown =
    w.resetAt === null
      ? ""
      : ` ${formatClock(w.resetAt)} (${formatRemaining(w.resetAt, "resetting")})`;
  return {
    text: `${bar} ${Math.round(w.percent)}%${countdown}`,
    percent: w.percent,
  };
}

function compactSegment(w: QuotaWindow, withReset: boolean): QuotaSegment {
  const reset =
    withReset && w.resetAt !== null
      ? ` ${formatResetClock(w.resetAt)} (${formatCountdown(w.resetAt)})`
      : "";
  return {
    text: `${w.label} ${Math.round(w.percent)}%${reset}`,
    percent: w.percent,
  };
}

/**
 * The footer quota for the active provider: the 5h bar plus compact
 * segments for the other blocking windows, or only the first exhausted
 * non-5h window (with its reset) since the 5h headroom is moot then.
 * Empty when the provider has no adapter or no report for it exists yet.
 * `primaryOnly` drops the secondary segments for the narrow layout.
 */
export function quotaText(
  report: QuotaReport | null,
  provider: string | undefined,
  stale: boolean,
  theme: Theme,
  primaryOnly = false,
): string {
  if (!report || !getQuotaAdapter(provider) || report.provider !== provider) {
    return "";
  }
  const blocking = report.windows.filter((w) => w.blocking);
  const exhausted = blocking.find((w) => w.label !== "5h" && w.percent >= 100);
  const fiveHour = blocking.find((w) => w.label === "5h");
  const segments = exhausted
    ? [compactSegment(exhausted, true)]
    : [
        ...(fiveHour ? [barSegment(fiveHour)] : []),
        ...blocking
          .filter((w) => w !== fiveHour)
          .map((w) => compactSegment(w, false)),
      ];
  const shown = primaryOnly ? segments.slice(0, 1) : segments;
  if (shown.length === 0) return "";
  if (stale) {
    return theme.fg("dim", `${shown.map((s) => s.text).join(" · ")}*`);
  }
  return shown
    .map((s) => theme.fg(quotaColor(s.percent), s.text))
    .join(theme.fg("dim", " · "));
}

/** Reset suffix for /usage: clock and countdown within a day, otherwise
 * the locale date. */
function usageResetText(resetAt: number | null, now: number): string {
  if (resetAt === null) return "";
  return resetAt - now < DAY_MS
    ? `, resets ${formatClock(resetAt)} (${formatRemaining(resetAt, "resetting")})`
    : `, resets ${new Date(resetAt).toLocaleString()}`;
}

/** /usage output: the plan (if any) and every window with its percent,
 * used/total when known, and reset. */
export function usageLines(report: QuotaReport, now = Date.now()): string[] {
  const lines = [`${report.provider} quota`];
  if (report.plan) lines.push(`plan: ${report.plan}`);
  for (const w of report.windows) {
    const units =
      w.used != null && w.total != null ? ` (${w.used}/${w.total})` : "";
    lines.push(
      `${w.label}: ${Math.round(w.percent)}% used${units}${usageResetText(w.resetAt, now)}`,
    );
  }
  return lines;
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
    const unsubQuotaReport = quotaMonitor.on("report", (report) => {
      quotaReport = report;
      quotaStale = false;
      quotaFailureLogged = false;
      tui.requestRender();
    });
    const unsubQuotaError = quotaMonitor.on("error", (err) => {
      // Keep showing the last known window; mark it stale. The first
      // failure of a streak logs once - a persistent outage must not spam.
      if (quotaReport) quotaStale = true;
      if (!quotaFailureLogged) {
        quotaFailureLogged = true;
        console.log(`[stats-footer] quota fetch failed: ${err.message}`);
      }
      tui.requestRender();
    });
    const unsubAgentEnd = pi.on("agent_end", () => {
      tui.requestRender();
      quotaMonitor.refresh();
    });
    // The 1-minute tick re-renders so the cached countdown stays fresh
    // while idle.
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
        unsubQuotaReport();
        unsubQuotaError();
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
          // Narrow: primary quota segment above the stats; the model name
          // and the secondary quota segments hide.
          const quota = quotaText(
            quotaReport,
            ctx.model?.provider,
            quotaStale,
            theme,
            true,
          );
          if (quota) lines.push(truncateToWidth(quota, width, ""));
          lines.push(
            truncateToWidth(
              statsParts(s, theme).join(theme.fg("dim", " | ")),
              width,
              theme.fg("dim", "..."),
            ),
          );
        } else {
          // Wide: quota right-aligned on line 1, model right-aligned on line 2.
          const quota = quotaText(
            quotaReport,
            ctx.model?.provider,
            quotaStale,
            theme,
          );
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
    trackQuotaProvider(ctx.model?.provider, ctx.modelRegistry);
    if (!enabled || ctx.mode !== "tui") return;
    quotaMonitor.refresh();
    installStatsFooter(pi, ctx);
  });

  pi.on("model_select", (event, ctx) => {
    trackQuotaProvider(event.model.provider, ctx.modelRegistry);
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

  pi.registerCommand("usage", {
    description: "Show quota windows of the active provider (or /usage <provider>)",
    handler: async (args, ctx) => {
      const provider = args.trim() || ctx.model?.provider;
      const adapter = getQuotaAdapter(provider);
      if (!adapter) {
        ctx.ui.notify(`no quota info for ${provider ?? "(no model)"}`, "error");
        return;
      }
      try {
        const report = await fetchQuotaReport(adapter, ctx.modelRegistry);
        ctx.ui.notify(usageLines(report).join("\n"), "info");
      } catch (err) {
        ctx.ui.notify(
          `${adapter.provider} quota unavailable: ${err instanceof Error ? err.message : err}`,
          "error",
        );
      }
    },
  });
}
