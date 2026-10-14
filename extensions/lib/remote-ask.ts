/**
 * Routes approval prompts to the active remote bridge (telegram-remote)
 * with a ctx.ui.confirm fallback.
 *
 * Gate extensions (auto-approve) call askUser() instead of ctx.ui.confirm
 * so their ASK prompts reach the user wherever they are: while a remote
 * bridge is active the question goes to its Telegram topic (Allow/Deny
 * buttons, deny on timeout), otherwise it is a plain TUI confirm. The
 * provider resolves:
 *   true/false - the remote user answered allow/deny
 *   undefined  - remote unavailable; the caller should fall back to the TUI
 *
 * telegram-remote registers/clears itself via setRemoteAskProvider() /
 * clearRemoteAskProvider() as the bridge starts and stops.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type RemoteAskProvider = (
  question: string,
  detail: string | undefined,
  timeoutMs: number,
) => Promise<boolean | undefined>;

let provider: RemoteAskProvider | undefined;

export function setRemoteAskProvider(next: RemoteAskProvider): void {
  provider = next;
}

export function clearRemoteAskProvider(registrant: RemoteAskProvider): void {
  if (provider === registrant) provider = undefined;
}

export async function askUser(
  ctx: ExtensionContext,
  question: string,
  opts?: { detail?: string; timeoutMs?: number },
): Promise<boolean> {
  if (provider) {
    const answer = await provider(
      question,
      opts?.detail,
      opts?.timeoutMs ?? 10 * 60_000,
    );
    if (answer !== undefined) return answer;
  }
  return ctx.ui.confirm(question, opts?.detail);
}
