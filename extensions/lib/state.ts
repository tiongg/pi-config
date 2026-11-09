/**
 * localStorage-style JSON store at PI_CODING_AGENT_DIR/state.json. Every
 * mutation re-reads and rewrites the file. A missing or corrupt file reads
 * as empty so bad state can never block startup.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface StateStore {
  getItem<T>(key: string): T | null;
  setItem(key: string, value: unknown): void;
  removeItem(key: string): void;
  has(key: string): boolean;
  clear(): void;
}

function load(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function save(file: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function logStamp(d = new Date()): string {
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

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

const agentDir =
  process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');

export const state = createStateStore(join(agentDir, 'state.json'));

export type EventLog = {
  log(message: string): void;
  recent(count: number): string[];
};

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
