/**
 * Routes approval prompts to the active remote bridge (telegram-remote)
 * alongside a ctx.ui.confirm in the TUI.
 *
 * Gate extensions (auto-approve) call askUser() instead of ctx.ui.confirm
 * so their ASK prompts reach the user wherever they are: while a remote
 * bridge is active the question is asked on BOTH sides at once - a TUI
 * confirm dialog and the bridge's remote prompt (Telegram Allow/Deny
 * buttons) - and the first answer wins, dismissing the other side.
 *
 * The remote provider resolves:
 *   true/false - the remote user answered allow/deny (timeout denies)
 *   undefined  - the remote side could not ask; the TUI decides alone
 *
 * NOTE: pi loads every extension through its own jiti evaluation with the
 * module cache disabled, so plain module-level state is NOT shared between
 * extensions. The provider therefore lives on globalThis under a registered
 * symbol, which every copy of this module resolves to the same slot.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** A remote-side approval prompt, dismissable when the TUI answers first. */
export type RemoteAsk = {
  /** true/false = decided remotely (unanswered timeout denies); undefined = remote unavailable. */
  answer: Promise<boolean | undefined>;
  /** Dismiss the remote prompt; reason is shown to the remote user. */
  cancel: (reason?: string) => void;
};

export type RemoteAskProvider = (
  question: string,
  detail: string | undefined,
  timeoutMs: number,
) => RemoteAsk;

const PROVIDER_SLOT = Symbol.for("pi.extensions.remoteAskProvider");

type ProviderHolder = { provider?: RemoteAskProvider };

function holder(): ProviderHolder {
  const g = globalThis as typeof globalThis & {
    [PROVIDER_SLOT]?: ProviderHolder;
  };
  g[PROVIDER_SLOT] ??= {};
  return g[PROVIDER_SLOT]!;
}

export function setRemoteAskProvider(next: RemoteAskProvider): void {
  holder().provider = next;
}

export function clearRemoteAskProvider(registrant: RemoteAskProvider): void {
  const h = holder();
  if (h.provider === registrant) h.provider = undefined;
}

export async function askUser(
  ctx: ExtensionContext,
  question: string,
  opts?: { detail?: string; timeoutMs?: number },
): Promise<boolean> {
  const timeoutMs = opts?.timeoutMs ?? 10 * 60_000;
  let remote: RemoteAsk | undefined;
  try {
    remote = holder().provider?.(question, opts?.detail, timeoutMs);
  } catch {
    remote = undefined; // provider itself failed; TUI-only
  }
  if (!remote) {
    return ctx.ui.confirm(question, opts?.detail ?? "");
  }
  if (!ctx.hasUI) {
    // Headless: the remote side is the only side; deny when it cannot ask.
    const answer = await remote.answer;
    return answer ?? false;
  }

  const controller = new AbortController();
  const tui = ctx.ui.confirm(question, opts?.detail ?? "", {
    signal: controller.signal,
  });
  let settled = false;
  let dismissedTui = false;
  return new Promise<boolean>((resolve) => {
    const settle = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const tuiDecided = (value: boolean) => {
      if (dismissedTui) return; // our own abort; the remote side already settled
      remote?.cancel("answered in the TUI");
      settle(value);
    };
    remote.answer.then(
      (answer) => {
        if (answer === undefined) return; // remote gone; the TUI side decides
        dismissedTui = true;
        controller.abort(); // dismiss the TUI dialog
        settle(answer);
      },
      () => undefined, // remote errored; the TUI side decides
    );
    void tui.then(
      (value) => tuiDecided(value),
      () => tuiDecided(false), // confirm rejected outright - fail-safe deny
    );
  });
}
