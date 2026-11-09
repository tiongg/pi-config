import { requestClipboard } from './clipboard-bridge.ts';
import { readClipboard } from './clipboard-reader.ts';
import type { ClipboardContent } from './clipboard.types.ts';

/** Inside the sandbox, `pid` sets PI_CLIPBOARD_BRIDGE to the bridge dir shared with the host. */
export async function readClipboardContent(): Promise<ClipboardContent> {
  const bridge = process.env.PI_CLIPBOARD_BRIDGE;
  return bridge ? requestClipboard(bridge) : readClipboard();
}
