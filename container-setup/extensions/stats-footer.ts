/**
 * Stats footer — custom replacement for pi's built-in footer stats line.
 *
 * Stats line format:
 *   ↑{input} ↓{output} Δ{step} {context}/{window}    {model}
 *
 * - ↑ / ↓   : cumulative session input / output tokens, aggregated exactly
 *             like the built-in footer (assistant, toolResult, usage,
 *             compaction, and branch-summary entries all count).
 * - Δ       : context growth of the previous step — totalTokens (prompt +
 *             response) of the most recent completed LLM call minus the call
 *             before it. Compaction shrinks the context, so the first call
 *             after a compaction reports a negative Δ (shown in green).
 * - context : raw estimated context tokens over the model's context window
 *             (e.g. "64k / 1000k") instead of a percentage; "?" while
 *             unknown (right after compaction, before the next response).
 *             Still color-coded: yellow above 70%, red above 90%.
 * - Removed : cache read/write counters, cache-hit rate, and cost.
 *
 * Values update per LLM call, not per user turn: assistant usage entries are
 * appended at every message_end, the footer recomputes on every render frame
 * (cached by session id / leaf / entry count / model), and message_end and
 * agent_end events nudge a re-render.
 *
 * The pwd line, right-aligned model name, and extension-status line match
 * the built-in footer. Re-applied automatically on every session switch
 * (/new, /resume, /fork, /clone) and on /reload. Toggle with /stats-footer.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	calculateContextTokens,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** Format token counts for compact footer display (same rules as the built-in footer). */
function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/**
 * Format for the context pair and Δ: both values share the same unit —
 * "64k / 1000k" rather than "64k / 1.0M" — switching to M only past 10M.
 */
function formatContextTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 10000000) return `${Math.round(count / 1000)}k`;
	if (count < 100000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/** Shorten the cwd like the built-in footer (~ for home). */
function formatCwd(cwd: string, home: string): string {
	if (!home) return cwd;
	const r = relative(resolve(home), resolve(cwd));
	const inside = r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
	if (!inside) return cwd;
	return r === "" ? "~" : `~${sep}${r}`;
}

/** Collapse whitespace in extension status texts. */
function sanitizeStatusText(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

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

function computeStats(ctx: ExtensionContext): Stats {
	// Cumulative input/output totals — same aggregation as the built-in footer.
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

function installStatsFooter(pi: ExtensionAPI, ctx: ExtensionContext) {
	ctx.ui.setFooter((tui, theme, footerData) => {
		const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
		// Usage entries land right after message_end (deferred one tick so the
		// entry is already appended) and agent_end fires when a turn settles —
		// together these re-render the footer at every LLM call, not just at
		// the end of a user turn.
		const unsubMessageEnd = pi.on("message_end", () => {
			setTimeout(() => tui.requestRender(), 0);
		});
		const unsubAgentEnd = pi.on("agent_end", () => tui.requestRender());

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
			},
			invalidate() {},
			render(width: number): string[] {
				const s = getStats();

				// Line 1: cwd (git branch) • session name
				let pwd = formatCwd(
					ctx.sessionManager.getCwd(),
					process.env.HOME || process.env.USERPROFILE || "",
				);
				const branch = footerData.getGitBranch();
				if (branch) pwd = `${pwd} (${branch})`;
				const sessionName = ctx.sessionManager.getSessionName();
				if (sessionName) pwd = `${pwd} • ${sessionName}`;

				// Line 2: stats on the left, model on the right
				const parts: string[] = [];
				if (s.input > 0) parts.push(theme.fg("dim", `↑${formatTokens(s.input)}`));
				if (s.output > 0) parts.push(theme.fg("dim", `↓${formatTokens(s.output)}`));
				if (s.delta !== null) {
					const sign = s.delta >= 0 ? "+" : "-";
					const text = `Δ${sign}${formatContextTokens(Math.abs(s.delta))}`;
					// Negative means the context shrank (compaction) — highlight it.
					parts.push(s.delta < 0 ? theme.fg("success", text) : theme.fg("dim", text));
				}
				const contextText =
					s.contextTokens === null
						? `? / ${formatContextTokens(s.contextWindow)}`
						: `${formatContextTokens(s.contextTokens)} / ${formatContextTokens(s.contextWindow)}`;
				const contextStyled =
					s.contextPercent !== null && s.contextPercent > 90
						? theme.fg("error", contextText)
						: s.contextPercent !== null && s.contextPercent > 70
							? theme.fg("warning", contextText)
							: theme.fg("dim", contextText);
				parts.push(contextStyled);

				let statsLeft = parts.join(" ");

				const model = ctx.model;
				let right = model ? model.id : "no-model";
				if (model?.reasoning) {
					const level = ctx.thinkingLevel || "off";
					right = level === "off" ? `${right} • thinking off` : `${right} • ${level}`;
				}

				let statsLeftWidth = visibleWidth(statsLeft);
				if (statsLeftWidth > width) {
					statsLeft = truncateToWidth(statsLeft, width, "...");
					statsLeftWidth = visibleWidth(statsLeft);
				}
				if (model && footerData.getAvailableProviderCount() > 1) {
					const withProvider = `(${model.provider}) ${right}`;
					if (statsLeftWidth + 2 + visibleWidth(withProvider) <= width) {
						right = withProvider;
					}
				}
				const rightWidth = visibleWidth(right);
				let statsLine: string;
				if (statsLeftWidth + 2 + rightWidth <= width) {
					const padding = " ".repeat(width - statsLeftWidth - rightWidth);
					statsLine = statsLeft + padding + theme.fg("dim", right);
				} else {
					const available = width - statsLeftWidth - 2;
					if (available > 0) {
						const truncated = truncateToWidth(right, available, "");
						const padding = " ".repeat(Math.max(0, width - statsLeftWidth - visibleWidth(truncated)));
						statsLine = statsLeft + padding + theme.fg("dim", truncated);
					} else {
						statsLine = statsLeft;
					}
				}

				const lines = [
					truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "...")),
					statsLine,
				];

				// Line 3: extension statuses (like the built-in footer)
				const statuses = footerData.getExtensionStatuses();
				if (statuses.size > 0) {
					const text = [...statuses.entries()]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([, t]) => sanitizeStatusText(t))
						.join(" ");
					lines.push(truncateToWidth(theme.fg("dim", text), width, theme.fg("dim", "...")));
				}
				return lines;
			},
		};
	});
}

export default function statsFooterExtension(pi: ExtensionAPI) {
	let enabled = true;

	// Install on startup and re-install after every session switch
	// (/new, /resume, /fork, /clone) and /reload — pi resets custom UI then.
	pi.on("session_start", (_event, ctx) => {
		if (!enabled || ctx.mode !== "tui") return;
		installStatsFooter(pi, ctx);
	});

	pi.registerCommand("stats-footer", {
		description: "Toggle the custom stats footer (↑↓ Δ context/window)",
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
}
