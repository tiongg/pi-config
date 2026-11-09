/**
 * Deletes session transcripts older than STALE_AFTER_DAYS from every project
 * dir under the sessions root: automatically on session_start (at most once
 * per 24h, failures swallowed) and on demand via /cleanup [dry]. Session
 * files opened this run are never touched.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { state, type StateStore } from '../lib/state.ts';

const STALE_AFTER_DAYS = 7;
const DAY_MS = 86_400_000;
const THROTTLE_MS = 86_400_000;
const LAST_RUN_KEY = 'staleSessions.lastRun';
const LAST_CLEANUP_KEY = 'staleSessions.lastCleanup';
const BYTES_PER_MB = 1024 * 1024;

export interface StaleSession {
  path: string;
  ageDays: number;
  bytes: number;
}

export interface SweepOutcome {
  candidates: StaleSession[];
  removed: StaleSession[];
  bytes: number;
}

const protectedFiles = new Set<string>();

let store: StateStore = state;

export function setStateStore(replacement: StateStore): void {
  store = replacement;
}

function formatMB(bytes: number): string {
  return (bytes / BYTES_PER_MB).toFixed(1);
}

function formatSize(bytes: number): string {
  return bytes < BYTES_PER_MB
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${formatMB(bytes)} MB`;
}

/** Throws only if the sessions root (parent of sessionDir) is unreadable; per-dir and per-file errors are skipped. */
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
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const path = join(projectPath, file.name);
      if (protectedFiles.has(path)) continue;
      let stats;
      try {
        stats = statSync(path);
      } catch {
        continue;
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

/** Mirrors pi's session selector: `trash` first so files stay recoverable, unlink as fallback. */
function removeFile(path: string): boolean {
  const args = path.startsWith('-') ? ['--', path] : [path];
  const trashed = spawnSync('trash', args, { encoding: 'utf-8' });
  if (trashed.status === 0 || !existsSync(path)) return true;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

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
      } catch {}
    }

    store.setItem(LAST_CLEANUP_KEY, {
      when: now,
      files: removed.map((entry) => entry.path),
      bytes,
    });
  }

  return { candidates, removed, bytes };
}

function reportRemoval(
  ctx: ExtensionContext,
  removed: number,
  bytes: number,
): void {
  ctx.ui.notify(
    `Removed ${removed} stale session(s) (${formatMB(bytes)} MB freed)`,
    'info',
  );
}

function onSessionStart(ctx: ExtensionContext): void {
  const file = ctx.sessionManager.getSessionFile();
  if (file) protectedFiles.add(file);

  const lastRun = store.getItem<number>(LAST_RUN_KEY);
  if (typeof lastRun === 'number' && Date.now() - lastRun < THROTTLE_MS) return;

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

function listDryRun(sessionDir: string, ctx: ExtensionCommandContext): void {
  const { candidates } = runSweep(sessionDir, true);
  if (candidates.length === 0) {
    ctx.ui.notify('No stale sessions found.', 'info');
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
      'Dry run - stale sessions that would be deleted:',
      ...lines,
      `${candidates.length} session(s), ${formatMB(bytes)} MB would be freed`,
    ].join('\n'),
    'info',
  );
}

export default function cleanupExtension(pi: ExtensionAPI) {
  pi.on('session_start', (_event, ctx) => {
    onSessionStart(ctx);
  });

  pi.registerCommand('cleanup', {
    description: 'Delete stale session files (older than 7 days)',
    getArgumentCompletions: (prefix) => {
      const options = ['dry'];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((o) => ({ value: o, label: o }))
        : null;
    },
    handler: async (args, ctx) => {
      const dry = args.trim().toLowerCase() === 'dry';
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
        else ctx.ui.notify('No stale sessions found.', 'info');
      } catch (err) {
        ctx.ui.notify(
          `Cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
  });
}
