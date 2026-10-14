/**
 * localStorage-style persistent state for pi extensions.
 *
 * Backed by a plain JSON object at PI_CODING_AGENT_DIR/state.json (default
 * ~/.pi/agent/state.json): a flat `{ "key": value }` map stored as UTF-8.
 * Values are arbitrary JSON (numbers, objects, arrays), not just strings.
 *
 * Sync API, write-through: every mutating call re-reads and rewrites the
 * file, which is tiny. A missing or corrupt file reads as an empty store
 * rather than an error, so bad state can never block startup; the next
 * write replaces it. createStateStore() lets callers (and tests) point at
 * an explicit file; the `state` singleton is just that over the default.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface StateStore {
  /** Value stored under key, or null when the key (or file) is absent. */
  getItem<T>(key: string): T | null;
  /** Store value under key and persist immediately. */
  setItem(key: string, value: unknown): void;
  /** Remove key; a no-op when absent. */
  removeItem(key: string): void;
  /** True when key is present. */
  has(key: string): boolean;
  /** Remove every key, leaving an empty store on disk. */
  clear(): void;
}

/** Read the file as a plain object; missing or corrupt content reads as {}. */
function load(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Write the store to disk, creating the parent directory if needed. */
function save(file: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf-8");
}

/** Timestamp as local "HH:MM:SS" for event-log lines. */
function logStamp(d = new Date()): string {
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

/** Build a store over an explicit file; all reads and writes go there. */
export function createStateStore(file: string): StateStore {
  return {
    getItem<T>(key: string): T | null {
      const data = load(file);
      return key in data ? (data[key] as T) : null;
    },
    setItem(key: string, value: unknown): void {
      const data = load(file);
      data[key] = value;
      save(file, data);
    },
    removeItem(key: string): void {
      const data = load(file);
      if (!(key in data)) return;
      delete data[key];
      save(file, data);
    },
    has(key: string): boolean {
      return key in load(file);
    },
    clear(): void {
      save(file, {});
    },
  };
}

const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

/** Shared singleton over <agentDir>/state.json. */
export const state = createStateStore(join(agentDir, "state.json"));

export type EventLog = {
  /** Append one timestamped line; oldest entries drop off past capacity. */
  log(message: string): void;
  /** The newest entries, oldest first (at most `count`). */
  recent(count: number): string[];
}

/**
 * A bounded event log persisted under a state-store key. Extensions
 * (/continue, /schedule) log their transitions so a queue that died
 * overnight stays diagnosable from the extension's status command.
 */
export function createEventLog(
  key: string,
  capacity = 20,
  store: StateStore = state,
): EventLog {
  return {
    log(message: string): void {
      const events = store.getItem<string[]>(key) ?? [];
      const line = `${logStamp()} ${message}`;
      store.setItem(key, [...events, line].slice(-capacity));
    },
    recent(count: number): string[] {
      return (store.getItem<string[]>(key) ?? []).slice(-count);
    },
  };
}
