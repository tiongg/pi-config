/**
 * pi cleanup extension
 *
 * Auto-deletes stale session transcripts so the sessions directory does not
 * grow forever. On session_start, at most once every 24h, a sweep scans
 * every project dir under the sessions root (the parent of the current
 * project's session dir) and removes *.jsonl files whose mtime is older
 * than STALE_AFTER_DAYS. Session files opened during the current run -
 * recorded from every session_start's getSessionFile() - are never touched.
 *
 * Deletion follows pi's own session-selector pattern: `trash` first (so
 * files stay recoverable when installed), permanent unlink as fallback.
 * Project dirs the sweep empties are pruned. Each non-dry run records
 * staleSessions.lastRun and an audit entry staleSessions.lastCleanup in
 * state.json; when something was removed and a UI is present, one info
 * toast reports the count and bytes freed. The automatic path never
 * confirms, never blocks, and swallows its own failures.
 *
 * Commands:
 *   /cleanup       sweep now, ignoring the 24h throttle
 *   /cleanup dry   list candidates with age and size, delete nothing
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { state, type StateStore } from "../lib/state.ts";

const STALE_AFTER_DAYS = 7;
const DAY_MS = 86_400_000;
/** Automatic sweeps run at most this often (24h). */
const THROTTLE_MS = 86_400_000;
const LAST_RUN_KEY = "staleSessions.lastRun";
const LAST_CLEANUP_KEY = "staleSessions.lastCleanup";
const BYTES_PER_MB = 1024 * 1024;

/** A stale session file found by a scan. */
export interface StaleSession {
  /** Absolute path of the session file. */
  path: string;
  /** Age in days at scan time. */
  ageDays: number;
  /** File size in bytes. */
  bytes: number;
}

/** What a sweep found and (unless dry) removed. */
export interface SweepOutcome {
  /** All stale candidates; also populated in dry mode. */
  candidates: StaleSession[];
  /** Successfully removed candidates; empty in dry mode. */
  removed: StaleSession[];
  /** Sum of the removed files' sizes. */
  bytes: number;
}

/** Session files opened this run; a sweep must never delete these. */
const protectedFiles = new Set<string>();

/** State store backing the throttle and audit; replaceable for tests. */
let store: StateStore = state;

/** Point the extension at another state store (tests use a temp file). */
export function setStateStore(replacement: StateStore): void {
  store = replacement;
}

/** Bytes as MB with one decimal, e.g. "3.2". */
function formatMB(bytes: number): string {
  return (bytes / BYTES_PER_MB).toFixed(1);
}

/** Human-readable size: KB below 1 MB, MB above. */
function formatSize(bytes: number): string {
  return bytes < BYTES_PER_MB
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${formatMB(bytes)} MB`;
}

/**
 * Scan every project dir under the sessions root for stale *.jsonl files.
 * `sessionDir` is the current project's session dir; the root is its
 * parent. Errors on individual dirs or files are skipped; only a missing
 * sessions root propagates to the caller.
 */
export function findStaleSessions(
  sessionDir: string,
  now: number = Date.now(),
): StaleSession[] {
  const root = dirname(sessionDir);
  const cutoff = now - STALE_AFTER_DAYS * DAY_MS;
  const found: StaleSession[] = [];
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectPath = join(root, project.name);
    let files;
    try {
      files = readdirSync(projectPath, { withFileTypes: true });
    } catch {
      continue; // unreadable project dir: skip, never fail the sweep
    }
    for (const file of files) {
      // Only session transcripts sitting directly inside a project dir.
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      const path = join(projectPath, file.name);
      if (protectedFiles.has(path)) continue;
      let stats;
      try {
        stats = statSync(path);
      } catch {
        continue; // stat failures on individual files are skipped
      }
      if (stats.mtimeMs >= cutoff) continue;
      found.push({
        path,
        ageDays: (now - stats.mtimeMs) / DAY_MS,
        bytes: stats.size,
      });
    }
  }
  return found;
}

/** Delete one file the way pi's session selector does: `trash` first, then
 * permanent unlink. True when the file is gone afterwards. */
function removeFile(path: string): boolean {
  const args = path.startsWith("-") ? ["--", path] : [path];
  const trashed = spawnSync("trash", args, { encoding: "utf-8" });
  if (trashed.status === 0 || !existsSync(path)) return true;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan for stale sessions and, unless dry, delete them, prune project dirs
 * left empty, and record the audit entry. Dry mode touches nothing: no
 * deletions, no lastRun, no audit entry. Uses the store installed via
 * setStateStore() (the shared singleton by default).
 */
export function runSweep(sessionDir: string, dry = false): SweepOutcome {
  const now = Date.now();
  const candidates = findStaleSessions(sessionDir, now);
  const removed: StaleSession[] = [];
  let bytes = 0;

  if (!dry) {
    const touchedDirs = new Set<string>();
    for (const candidate of candidates) {
      if (!removeFile(candidate.path)) continue;
      removed.push(candidate);
      bytes += candidate.bytes;
      touchedDirs.add(dirname(candidate.path));
    }

    // rmdir only succeeds on an empty dir, so this prunes exactly the
    // project dirs the sweep emptied.
    for (const dir of touchedDirs) {
      try {
        rmdirSync(dir);
      } catch {
        // still holds other files: keep it
      }
    }

    store.setItem(LAST_CLEANUP_KEY, {
      when: now,
      files: removed.map((entry) => entry.path),
      bytes,
    });
  }

  return { candidates, removed, bytes };
}

/** Report a completed non-dry sweep. */
function reportRemoval(ctx: ExtensionContext, removed: number, bytes: number): void {
  ctx.ui.notify(
    `Removed ${removed} stale session(s) (${formatMB(bytes)} MB freed)`,
    "info",
  );
}

/** session_start: remember this run's session file, then run the throttled sweep. */
function onSessionStart(ctx: ExtensionContext): void {
  const file = ctx.sessionManager.getSessionFile();
  if (file) protectedFiles.add(file);

  const lastRun = store.getItem<number>(LAST_RUN_KEY);
  if (typeof lastRun === "number" && Date.now() - lastRun < THROTTLE_MS) return;

  try {
    const { removed, bytes } = runSweep(ctx.sessionManager.getSessionDir());
    if (removed.length > 0 && ctx.hasUI) {
      reportRemoval(ctx, removed.length, bytes);
    }
  } catch {
    // A broken sweep must never break session startup.
  } finally {
    store.setItem(LAST_RUN_KEY, Date.now());
  }
}

/** Show what a sweep would remove, without touching anything. */
function listDryRun(sessionDir: string, ctx: ExtensionCommandContext): void {
  const { candidates } = runSweep(sessionDir, true);
  if (candidates.length === 0) {
    ctx.ui.notify("No stale sessions found.", "info");
    return;
  }
  const root = dirname(sessionDir);
  const lines = candidates.map(
    (candidate) =>
      `  ${relative(root, candidate.path)} · ${candidate.ageDays.toFixed(1)} days · ${formatSize(candidate.bytes)}`,
  );
  const bytes = candidates.reduce((sum, candidate) => sum + candidate.bytes, 0);
  ctx.ui.notify(
    [
      "Dry run - stale sessions that would be deleted:",
      ...lines,
      `${candidates.length} session(s), ${formatMB(bytes)} MB would be freed`,
    ].join("\n"),
    "info",
  );
}

export default function cleanupExtension(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    onSessionStart(ctx);
  });

  pi.registerCommand("cleanup", {
    description: "Delete stale session files (older than 7 days)",
    getArgumentCompletions: (prefix) => {
      const options = ["dry"];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((o) => ({ value: o, label: o }))
        : null;
    },
    handler: async (args, ctx) => {
      const dry = args.trim().toLowerCase() === "dry";
      try {
        // Commands run inside the current session; its file is protected
        // like every session opened this run.
        const file = ctx.sessionManager.getSessionFile();
        if (file) protectedFiles.add(file);
        const sessionDir = ctx.sessionManager.getSessionDir();
        if (dry) {
          listDryRun(sessionDir, ctx);
          return;
        }
        const { removed, bytes } = runSweep(sessionDir);
        store.setItem(LAST_RUN_KEY, Date.now());
        if (removed.length > 0) reportRemoval(ctx, removed.length, bytes);
        else ctx.ui.notify("No stale sessions found.", "info");
      } catch (err) {
        ctx.ui.notify(
          `Cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });
}
