/**
 * File-handshake clipboard bridge between a sandboxed pi and the host.
 *
 * The client writes `req-<id>`; the host server answers with exactly one of
 * `res-<id>.png|.jpg|.webp|.gif|.empty|.unavailable` and deletes the
 * request. Every file is written to a dot-prefixed tmp name, then renamed,
 * so neither side ever reads a partial file.
 *
 * The dir is writable by the untrusted container, so the host server only
 * answers UUID ids and creates tmp files with random names and O_EXCL: a
 * planted symlink must never redirect a host write.
 *
 * Host usage: node extensions/lib/clipboard/clipboard-bridge.ts <dir>
 */

import { randomUUID } from 'node:crypto';
import { realpathSync, watch } from 'node:fs';
import {
  access,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readClipboard } from './clipboard-reader.ts';
import type { ClipboardContent } from './clipboard.types.ts';

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const RESCAN_MS = 500;

const REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function writeAtomic(
  dir: string,
  name: string,
  data: Buffer | string,
): Promise<void> {
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  await writeFile(tmp, data, { flag: 'wx' });
  await rename(tmp, join(dir, name));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseResponse(extension: string, data: Buffer): ClipboardContent {
  const mimeType = Object.keys(IMAGE_EXTENSIONS).find(
    (m) => IMAGE_EXTENSIONS[m] === extension,
  );
  if (mimeType) return { kind: 'image', data, mimeType };
  if (extension === 'empty') return { kind: 'empty' };
  if (extension === 'unavailable')
    return { kind: 'unavailable', reason: data.toString('utf8') };
  return {
    kind: 'unavailable',
    reason: `unexpected clipboard bridge response: ${extension}`,
  };
}

export async function requestClipboard(
  dir: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<ClipboardContent> {
  const { timeoutMs = 12_000, pollMs = 50 } = opts;
  const id = randomUUID();
  const request = join(dir, `req-${id}`);
  const responsePrefix = `res-${id}.`;
  try {
    await writeAtomic(dir, `req-${id}`, '');
  } catch (err) {
    return {
      kind: 'unavailable',
      reason: `clipboard bridge unreachable: ${(err as Error).message}`,
    };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const name = (await readdir(dir).catch(() => [])).find((n) =>
      n.startsWith(responsePrefix),
    );
    if (!name) continue;
    const file = join(dir, name);
    const data = await readFile(file);
    await rm(file, { force: true });
    return parseResponse(name.slice(responsePrefix.length), data);
  }
  await rm(request, { force: true });
  return { kind: 'unavailable', reason: 'clipboard bridge did not respond' };
}

function encodeResponse(content: ClipboardContent): {
  extension: string;
  data: Buffer | string;
} {
  switch (content.kind) {
    case 'image': {
      const extension = IMAGE_EXTENSIONS[content.mimeType];
      return extension
        ? { extension, data: content.data }
        : {
            extension: 'unavailable',
            data: `unsupported image type ${content.mimeType}`,
          };
    }
    case 'empty':
      return { extension: 'empty', data: '' };
    case 'unavailable':
      return { extension: 'unavailable', data: content.reason };
  }
}

export function serveClipboard(
  dir: string,
  read: () => Promise<ClipboardContent> = () => readClipboard(),
): { close(): void } {
  // Never cleared: a scan that listed a request before it was deleted must
  // not answer it a second time.
  const seen = new Set<string>();

  const answer = async (id: string) => {
    const content = await read().catch((err): ClipboardContent => ({
      kind: 'unavailable',
      reason: (err as Error).message,
    }));
    const request = join(dir, `req-${id}`);
    // The client deletes its request on timeout; answering it would orphan the response.
    const pending = await access(request).then(
      () => true,
      () => false,
    );
    if (!pending) return;
    const { extension, data } = encodeResponse(content);
    await writeAtomic(dir, `res-${id}.${extension}`, data);
    await rm(request, { force: true });
  };

  const scan = async () => {
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      if (!name.startsWith('req-')) continue;
      const id = name.slice('req-'.length);
      if (!REQUEST_ID.test(id) || seen.has(id)) continue;
      seen.add(id);
      answer(id).catch(() => {});
    }
  };

  const watcher = watch(dir, () => void scan());
  watcher.on('error', () => {});
  const timer = setInterval(() => void scan(), RESCAN_MS);
  void scan();

  return {
    close() {
      watcher.close();
      clearInterval(timer);
    },
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node clipboard-bridge.ts <dir>');
    process.exit(1);
  }
  const server = serveClipboard(dir);
  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
