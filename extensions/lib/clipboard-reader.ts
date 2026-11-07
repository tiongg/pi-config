/**
 * Reads an image from the host clipboard through platform CLI tools. Text is
 * never read: terminals paste text themselves. Node builtins only: the
 * clipboard bridge runs this file under plain `node` on the host, outside pi.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { ClipboardContent } from "./clipboard.types.ts";

/** Resolves with stdout; rejects with execFile's error (code "ENOENT" when missing, killed on timeout). */
export type CommandRunner = (command: string, args: string[]) => Promise<Buffer>;

/** Filesystem checks behind WSL detection. */
export type WslProbe = { procVersion(): string; inDocker(): boolean };

type ClipboardImage = { data: Buffer; mimeType: string };

type Backend = () => Promise<ClipboardImage | null>;

const COMMAND_TIMEOUT_MS = 5_000;
const COMMAND_MAX_BUFFER = 128 * 1024 * 1024;
const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

const POWERSHELL_IMAGE_SCRIPT =
  "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; " +
  "if ([System.Windows.Forms.Clipboard]::ContainsImage()) { " +
  "$ms = New-Object System.IO.MemoryStream; " +
  "[System.Windows.Forms.Clipboard]::GetImage().Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); " +
  "[Convert]::ToBase64String($ms.ToArray()) }";

class ClipboardUnavailableError extends Error {}

const runCommand: CommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { encoding: "buffer", timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });

const hostWslProbe: WslProbe = {
  procVersion() {
    try {
      return readFileSync("/proc/version", "utf8");
    } catch {
      return "";
    }
  },
  inDocker: () => existsSync("/.dockerenv"),
};

/**
 * Runs a clipboard command. A missing command, oversized output or a timeout
 * means the backend is unusable; any other failure (non-zero exit) means "no
 * image on the clipboard" and resolves null.
 */
async function tryRun(
  run: CommandRunner,
  command: string,
  args: string[],
  installHint: string,
): Promise<Buffer | null> {
  try {
    return await run(command, args);
  } catch (err) {
    const error = err as { code?: unknown; killed?: boolean };
    if (error.code === "ENOENT") {
      throw new ClipboardUnavailableError(`${command} not found, ${installHint}`);
    }
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new ClipboardUnavailableError("clipboard image too large");
    }
    if (error.killed) throw new ClipboardUnavailableError(`${command} timed out`);
    return null;
  }
}

function pickImageType(types: string): string | undefined {
  const offered = new Set(types.split(/\r?\n/).map((t) => t.trim()));
  return IMAGE_MIME_TYPES.find((mime) => offered.has(mime));
}

function nonEmpty(data: Buffer | null): Buffer | null {
  return data && data.length > 0 ? data : null;
}

function darwinBackend(run: CommandRunner): Backend {
  return async () => {
    const out = await tryRun(run, "osascript", ["-e", "the clipboard as «class PNGf»"], "check PATH");
    const hex = out?.toString("utf8").match(/«data PNGf([0-9A-Fa-f]*)»/)?.[1];
    const data = hex ? nonEmpty(Buffer.from(hex, "hex")) : null;
    return data ? { data, mimeType: "image/png" } : null;
  };
}

function wslBackend(run: CommandRunner): Backend {
  return async () => {
    const out = await tryRun(
      run,
      "powershell.exe",
      ["-NoProfile", "-Command", POWERSHELL_IMAGE_SCRIPT],
      "enable WSL Windows interop",
    );
    const base64 = out?.toString("utf8").trim();
    const data = base64 ? nonEmpty(Buffer.from(base64, "base64")) : null;
    return data ? { data, mimeType: "image/png" } : null;
  };
}

function waylandBackend(run: CommandRunner): Backend {
  const hint = "install wl-clipboard";
  return async () => {
    const types = await tryRun(run, "wl-paste", ["--list-types"], hint);
    const mimeType = types && pickImageType(types.toString("utf8"));
    if (!mimeType) return null;
    const data = nonEmpty(await tryRun(run, "wl-paste", ["--type", mimeType, "--no-newline"], hint));
    return data ? { data, mimeType } : null;
  };
}

function x11Backend(run: CommandRunner): Backend {
  const xclip = (args: string[]) =>
    tryRun(run, "xclip", ["-selection", "clipboard", ...args], "install xclip");
  return async () => {
    const targets = await xclip(["-t", "TARGETS", "-o"]);
    const mimeType = targets && pickImageType(targets.toString("utf8"));
    if (!mimeType) return null;
    const data = nonEmpty(await xclip(["-t", mimeType, "-o"]));
    return data ? { data, mimeType } : null;
  };
}

/** Docker Desktop on WSL2 reports "microsoft" in /proc/version inside containers too. */
export function isWsl(env: NodeJS.ProcessEnv, probe: WslProbe = hostWslProbe): boolean {
  if (probe.inDocker()) return false;
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || /microsoft/i.test(probe.procVersion());
}

function selectBackend(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  wsl: boolean | undefined,
  wslProbe: WslProbe | undefined,
  run: CommandRunner,
): Backend | string {
  if (platform === "darwin") return darwinBackend(run);
  if (platform !== "linux") return `clipboard is not supported on ${platform}`;
  if (wsl ?? isWsl(env, wslProbe)) return wslBackend(run);
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland") return waylandBackend(run);
  if (env.DISPLAY) return x11Backend(run);
  return "no display server (DISPLAY and WAYLAND_DISPLAY are unset)";
}

export async function readClipboard(
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    run?: CommandRunner;
    /** Overrides WSL detection (/.dockerenv, env vars, then /proc/version). */
    wsl?: boolean;
    wslProbe?: WslProbe;
  } = {},
): Promise<ClipboardContent> {
  const backend = selectBackend(
    opts.platform ?? process.platform,
    opts.env ?? process.env,
    opts.wsl,
    opts.wslProbe,
    opts.run ?? runCommand,
  );
  if (typeof backend === "string") return { kind: "unavailable", reason: backend };
  try {
    const image = await backend();
    return image ? { kind: "image", ...image } : { kind: "empty" };
  } catch (err) {
    if (err instanceof ClipboardUnavailableError) return { kind: "unavailable", reason: err.message };
    throw err;
  }
}
