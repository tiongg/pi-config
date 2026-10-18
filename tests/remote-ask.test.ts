import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  askUser,
  clearRemoteAskProvider,
  setRemoteAskProvider,
  type RemoteAsk,
} from "../extensions/lib/remote-ask.ts";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A controllable remote side: one pending ask plus its cancel calls. */
function registerRemote(): {
  answer: (value: boolean | undefined) => void;
  cancelReasons: string[];
} {
  const d = deferred<boolean | undefined>();
  const cancelReasons: string[] = [];
  const handle: RemoteAsk = {
    answer: d.promise,
    cancel: (reason) => {
      cancelReasons.push(reason ?? "");
    },
  };
  setRemoteAskProvider(() => handle);
  return { answer: (v) => d.resolve(v), cancelReasons };
}

type TuiSide = {
  ctx: { hasUI: boolean; ui: { confirm: typeof confirmFn } };
  confirmCalls: { title: string; message: string; signal?: AbortSignal }[];
  signal: () => AbortSignal | undefined;
  answer: (value: boolean) => void;
};

const confirmFn = (
  _title: string,
  _message: string,
  _opts?: { signal?: AbortSignal },
): Promise<boolean> => Promise.resolve(false);

function tuiCtx(hasUI = true): TuiSide {
  const confirmCalls: TuiSide["confirmCalls"] = [];
  const d = deferred<boolean>();
  const confirm = (
    title: string,
    message: string,
    opts?: { signal?: AbortSignal },
  ): Promise<boolean> => {
    confirmCalls.push({ title, message, signal: opts?.signal });
    return d.promise;
  };
  return {
    ctx: { hasUI, ui: { confirm } },
    confirmCalls,
    signal: () => confirmCalls[0]?.signal,
    answer: (value) => d.resolve(value),
  };
}

describe("askUser", () => {
  it("falls back to a plain TUI confirm when no provider is registered", async () => {
    const side = tuiCtx();
    const result = askUser(side.ctx as never, "run it?", {
      detail: "bash",
    });
    await Promise.resolve();
    assert.equal(side.confirmCalls.length, 1);
    assert.equal(side.confirmCalls[0].title, "run it?");
    assert.equal(side.confirmCalls[0].message, "bash");
    assert.equal(side.signal(), undefined);
    side.answer(true);
    assert.equal(await result, true);
  });

  it("TUI answer wins: cancels the remote ask with a reason", async () => {
    const remote = registerRemote();
    const side = tuiCtx();
    const result = askUser(side.ctx as never, "run it?");
    await Promise.resolve();
    assert.equal(side.confirmCalls.length, 1);
    side.answer(true);
    assert.equal(await result, true);
    assert.deepEqual(remote.cancelReasons, ["answered in the TUI"]);
    remote.answer(false); // late remote answer must not change the outcome
  });

  it("remote answer wins: aborts the TUI dialog and settles", async () => {
    const remote = registerRemote();
    const side = tuiCtx();
    const result = askUser(side.ctx as never, "run it?");
    await Promise.resolve();
    assert.ok(side.signal());
    remote.answer(true);
    assert.equal(await result, true);
    assert.equal(side.signal()!.aborted, true);
    assert.deepEqual(remote.cancelReasons, []);
    side.answer(false); // late TUI answer must not change the outcome
  });

  it("remote timeout denies and dismisses the TUI dialog", async () => {
    const remote = registerRemote();
    const side = tuiCtx();
    const result = askUser(side.ctx as never, "run it?");
    await Promise.resolve();
    remote.answer(false); // providers map an unanswered timeout to deny
    assert.equal(await result, false);
    assert.equal(side.signal()!.aborted, true);
  });

  it("remote unavailable keeps waiting for the TUI", async () => {
    const remote = registerRemote();
    const side = tuiCtx();
    const result = askUser(side.ctx as never, "run it?");
    await Promise.resolve();
    remote.answer(undefined); // send failed - the TUI side decides alone
    side.answer(true);
    assert.equal(await result, true);
  });

  it("headless (hasUI false): the remote side decides alone", async () => {
    const side = tuiCtx(false);
    const remote = registerRemote();
    const result = askUser(side.ctx as never, "run it?");
    assert.equal(side.confirmCalls.length, 0);
    remote.answer(true);
    assert.equal(await result, true);

    const remote2 = registerRemote();
    const result2 = askUser(side.ctx as never, "run it?");
    remote2.answer(undefined); // remote gone and no TUI -> fail-safe deny
    assert.equal(await result2, false);
  });

  it("shares the provider across module copies (pi loads extensions uncached)", async () => {
    // A query string forces a separate module instance, mimicking jiti with
    // moduleCache: false - the very thing that broke the relay originally.
    const copy = await import(
      `../extensions/lib/remote-ask.ts?copy=${Math.random()}`
    );
    const side = tuiCtx();
    const remote = registerRemote();
    const result = copy.askUser(side.ctx as never, "run it?");
    await Promise.resolve();
    assert.equal(side.confirmCalls.length, 1);
    remote.answer(true);
    assert.equal(await result, true);
    assert.equal(side.signal()!.aborted, true);
    assert.equal(typeof copy.clearRemoteAskProvider, "function");
  });

  it("clearRemoteAskProvider only clears the matching registrant", async () => {
    const remote = registerRemote();
    const stranger: RemoteAsk = {
      answer: Promise.resolve(undefined),
      cancel: () => {},
    };
    clearRemoteAskProvider(() => stranger);
    const side = tuiCtx();
    const result = askUser(side.ctx as never, "run it?");
    await Promise.resolve();
    // Provider survived the stranger's clear: a two-sided ask started.
    assert.equal(side.confirmCalls.length, 1);
    remote.answer(true);
    assert.equal(await result, true);
  });
});
