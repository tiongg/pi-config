import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isWsl,
  readClipboard,
} from '../extensions/lib/clipboard/clipboard-reader.ts';
import type { CommandRunner } from '../extensions/lib/clipboard/clipboard.types.ts';

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff,
]);

type Reply = Buffer | string | { code: unknown; killed?: boolean };

/**
 * Fake runner keyed by "command arg1 arg2" (a record, or a lookup function);
 * unknown commands exit non-zero.
 */
function fakeRunner(
  replies: Record<string, Reply> | ((key: string) => Reply | undefined),
) {
  const lookup =
    typeof replies === 'function' ? replies : (key: string) => replies[key];
  const calls: string[] = [];
  const run: CommandRunner = async (command, args) => {
    const key = [command, ...args].join(' ');
    calls.push(key);
    const reply = lookup(key) ?? { code: 1 };
    if (Buffer.isBuffer(reply)) return reply;
    if (typeof reply === 'string') return Buffer.from(reply);
    throw Object.assign(new Error(`${key} failed`), reply);
  };
  return { run, calls };
}

const enoent = { code: 'ENOENT' };

const WSL_KERNEL = 'Linux version 5.15.153.1-microsoft-standard-WSL2';

/** Stands in for /proc/version and /.dockerenv, so results do not depend on the test host. */
const wslProbe = (procVersion: string, inDocker = false) => ({
  procVersion: () => procVersion,
  inDocker: () => inDocker,
});

const OSASCRIPT_PNG = 'osascript -e the clipboard as «class PNGf»';
const WL_TYPES = 'wl-paste --list-types';
const XCLIP_TARGETS = 'xclip -selection clipboard -t TARGETS -o';

describe('readClipboard on darwin', () => {
  it('parses the osascript «data PNGf<hex>» output', async () => {
    const { run } = fakeRunner({
      [OSASCRIPT_PNG]: `«data PNGf${PNG.toString('hex').toUpperCase()}»\n`,
    });
    const content = await readClipboard({ platform: 'darwin', env: {}, run });
    assert.deepEqual(content, {
      kind: 'image',
      data: PNG,
      mimeType: 'image/png',
    });
  });

  it('returns empty when osascript has no PNG, without reading text', async () => {
    const { run, calls } = fakeRunner({});
    assert.deepEqual(
      await readClipboard({ platform: 'darwin', env: {}, run }),
      { kind: 'empty' },
    );
    assert.deepEqual(calls, [OSASCRIPT_PNG]);
  });
});

describe('readClipboard on WSL', () => {
  const powershell = (image: Reply) =>
    fakeRunner((key) => {
      if (!key.startsWith('powershell.exe -NoProfile -Command '))
        return undefined;
      return key.includes('ContainsImage()') ? image : undefined;
    });

  it('decodes the powershell base64 PNG and is detected from WSL_DISTRO_NAME', async () => {
    const { run } = powershell(`${PNG.toString('base64')}\r\n`);
    const env = { WSL_DISTRO_NAME: 'Ubuntu' };
    const content = await readClipboard({
      platform: 'linux',
      env,
      wslProbe: wslProbe(''),
      run,
    });
    assert.deepEqual(content, {
      kind: 'image',
      data: PNG,
      mimeType: 'image/png',
    });
  });

  it('never asks wl-paste even with WAYLAND_DISPLAY set', async () => {
    const { run, calls } = powershell('');
    const env = {
      WSL_INTEROP: '/run/WSL/1_interop',
      WAYLAND_DISPLAY: 'wayland-0',
    };
    const content = await readClipboard({
      platform: 'linux',
      env,
      wslProbe: wslProbe(''),
      run,
    });
    assert.deepEqual(content, { kind: 'empty' });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith('powershell.exe '));
  });

  it('reports unavailable when powershell.exe is missing', async () => {
    const { run } = powershell(enoent);
    const content = await readClipboard({
      platform: 'linux',
      env: {},
      wsl: true,
      run,
    });
    assert.equal(content.kind, 'unavailable');
    assert.match(
      (content as { reason: string }).reason,
      /powershell\.exe not found/,
    );
  });
});

describe('isWsl', () => {
  it('detects WSL from /proc/version', () => {
    assert.equal(isWsl({}, wslProbe(WSL_KERNEL)), true);
    assert.equal(isWsl({}, wslProbe('Linux version 6.8.0-generic')), false);
  });

  it('detects WSL from WSL_DISTRO_NAME or WSL_INTEROP', () => {
    assert.equal(isWsl({ WSL_DISTRO_NAME: 'Ubuntu' }, wslProbe('')), true);
    assert.equal(
      isWsl({ WSL_INTEROP: '/run/WSL/1_interop' }, wslProbe('')),
      true,
    );
  });

  it('is false inside a Docker Desktop container despite the microsoft kernel', () => {
    assert.equal(isWsl({}, wslProbe(WSL_KERNEL, true)), false);
  });

  it('makes readClipboard skip powershell.exe inside such a container', async () => {
    const { run, calls } = fakeRunner({});
    const content = await readClipboard({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      wslProbe: wslProbe(WSL_KERNEL, true),
      run,
    });
    assert.deepEqual(content, { kind: 'empty' });
    assert.deepEqual(calls, [XCLIP_TARGETS]);
  });
});

describe('readClipboard on Wayland', () => {
  const env = { WAYLAND_DISPLAY: 'wayland-0' };

  it('prefers image/png among the --list-types image types', async () => {
    const { run, calls } = fakeRunner({
      [WL_TYPES]: 'text/html\nimage/jpeg\nimage/png\n',
      'wl-paste --type image/png --no-newline': PNG,
    });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, {
      kind: 'image',
      data: PNG,
      mimeType: 'image/png',
    });
    assert.deepEqual(calls, [
      WL_TYPES,
      'wl-paste --type image/png --no-newline',
    ]);
  });

  it('returns empty when no supported image type is offered', async () => {
    const { run, calls } = fakeRunner({
      [WL_TYPES]: 'text/plain\nimage/bmp\n',
    });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, { kind: 'empty' });
    assert.deepEqual(calls, [WL_TYPES]);
  });

  it('is selected by XDG_SESSION_TYPE=wayland', async () => {
    const { run, calls } = fakeRunner({});
    const content = await readClipboard({
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      wsl: false,
      run,
    });
    assert.deepEqual(content, { kind: 'empty' });
    assert.deepEqual(calls, [WL_TYPES]);
  });

  it('hints at wl-clipboard when wl-paste is missing', async () => {
    const { run } = fakeRunner({ [WL_TYPES]: enoent });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, {
      kind: 'unavailable',
      reason: 'wl-paste not found, install wl-clipboard',
    });
  });
});

describe('readClipboard on X11', () => {
  const env = { DISPLAY: ':0' };

  it('reads an image target via xclip', async () => {
    const { run } = fakeRunner({
      [XCLIP_TARGETS]: 'TARGETS\nimage/webp\n',
      'xclip -selection clipboard -t image/webp -o': PNG,
    });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, {
      kind: 'image',
      data: PNG,
      mimeType: 'image/webp',
    });
  });

  it('returns empty for a text-only clipboard', async () => {
    const { run, calls } = fakeRunner({ [XCLIP_TARGETS]: 'UTF8_STRING\n' });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, { kind: 'empty' });
    assert.deepEqual(calls, [XCLIP_TARGETS]);
  });

  it('hints at xclip when it is missing', async () => {
    const { run } = fakeRunner({ [XCLIP_TARGETS]: enoent });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, {
      kind: 'unavailable',
      reason: 'xclip not found, install xclip',
    });
  });

  it('reports a timed-out command as unavailable', async () => {
    const { run } = fakeRunner({
      [XCLIP_TARGETS]: { code: null, killed: true },
    });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, {
      kind: 'unavailable',
      reason: 'xclip timed out',
    });
  });

  it('reports output over maxBuffer as too large, not timed out', async () => {
    const { run } = fakeRunner({
      [XCLIP_TARGETS]: 'image/png\n',
      'xclip -selection clipboard -t image/png -o': {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: true,
      },
    });
    const content = await readClipboard({
      platform: 'linux',
      env,
      wsl: false,
      run,
    });
    assert.deepEqual(content, {
      kind: 'unavailable',
      reason: 'clipboard image too large',
    });
  });
});

describe('readClipboard backend selection', () => {
  it('is unavailable on linux without a display server', async () => {
    const { run, calls } = fakeRunner({});
    const content = await readClipboard({
      platform: 'linux',
      env: {},
      wsl: false,
      run,
    });
    assert.equal(content.kind, 'unavailable');
    assert.deepEqual(calls, []);
  });

  it('is unavailable on unsupported platforms', async () => {
    const { run } = fakeRunner({});
    assert.deepEqual(await readClipboard({ platform: 'win32', env: {}, run }), {
      kind: 'unavailable',
      reason: 'clipboard is not supported on win32',
    });
  });
});
