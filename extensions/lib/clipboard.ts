import { requestClipboard } from "./clipboard-bridge.ts";
import { readClipboard } from "./clipboard-reader.ts";
import type { ClipboardContent } from "./clipboard.types.ts";

/** Inside the sandbox, `pid` sets PI_CLIPBOARD_BRIDGE to the bridge dir shared with the host. */
export async function readClipboardContent(env = process.env): Promise<ClipboardContent> {
  return env.PI_CLIPBOARD_BRIDGE ? requestClipboard(env.PI_CLIPBOARD_BRIDGE) : readClipboard();
}
