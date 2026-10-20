import assert from "node:assert/strict";
import { describe, it } from "node:test";
import ext, { classify, fastPathAllow } from "../extensions/auto-approve/index.ts";
import { createPiStub, ctxWithStream, textDelta } from "./helpers.ts";

// The extension is inert unless PI_AUTO_APPROVE=1 (sandbox image only);
// the handler tests exercise the activated form.
process.env.PI_AUTO_APPROVE = "1";

const bashEvent = (command: string) => ({
  toolName: "bash",
  toolCallId: "t1",
  input: { command },
});

describe("fastPathAllow", () => {
  it("allows simple read-only commands", () => {
    assert.equal(fastPathAllow("ls -la"), true);
    assert.equal(fastPathAllow("cat package.json"), true);
    assert.equal(fastPathAllow("rg -n foo src"), true);
  });

  it("rejects commands with shell metacharacters", () => {
    assert.equal(fastPathAllow("cat a; rm b"), false);
    assert.equal(fastPathAllow("echo a | sh"), false);
    assert.equal(fastPathAllow("echo $(rm -rf /)"), false);
  });

  it("fast-paths git subcommands with global flags", () => {
    assert.equal(fastPathAllow("git -C /workspace log"), true);
    assert.equal(fastPathAllow("git --no-pager diff"), true);
    assert.equal(fastPathAllow("git -c core.pager=cat status"), true);
    assert.equal(fastPathAllow("git -C /w -c x=1 status"), true);
  });

  it("does not fast-path push, unknown subcommands, or bare git", () => {
    assert.equal(fastPathAllow("git push"), false);
    assert.equal(fastPathAllow("git frobnicate"), false);
    assert.equal(fastPathAllow("git"), false);
  });

  it("does not fast-path env (dumps environment)", () => {
    assert.equal(fastPathAllow("env"), false);
  });
});

describe("tool_call handler", () => {
  it("hard-blocks git push patterns deterministically", async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    for (const command of [
      "git push origin main",
      "git -C /workspace push",
      "cd /tmp && git push",
    ]) {
      const [verdict] = await dispatch("tool_call", bashEvent(command));
      assert.equal(verdict.block, true);
      assert.match(verdict.reason, /git push is manual-only/);
    }
  });

  it("allows fast-path commands without a model call", async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream("hang"); // would hang the test if called
    const [verdict] = await dispatch("tool_call", bashEvent("ls -la"), ctx);
    assert.equal(verdict, undefined);
    assert.equal(ctx.calls(), 0);
  });

  it("runs classifier-allowed commands and caches the verdict", async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream([textDelta("ALLOW")]);
    const command = "npm install --unique-cache-probe-1";
    const [first] = await dispatch("tool_call", bashEvent(command), ctx);
    assert.equal(first, undefined);
    const [second] = await dispatch("tool_call", bashEvent(command), ctx);
    assert.equal(second, undefined);
    assert.equal(ctx.calls(), 1); // second call hit the per-command cache
  });

  it("blocks when the user declines an ASK verdict", async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream([textDelta("ASK")]);
    const [verdict] = await dispatch(
      "tool_call",
      bashEvent("rm -rf /tmp/scratch-probe-2"),
      ctx,
    );
    assert.equal(verdict.block, true);
    assert.match(verdict.reason, /not approved/);
  });
});

describe("classify", () => {
  it("returns ALLOW for an ALLOW verdict", async () => {
    const ctx = ctxWithStream([textDelta("ALLOW")]);
    assert.equal(await classify(ctx, "cargo build"), "ALLOW");
  });

  it("only matches ALLOW at the start of the reply", async () => {
    const ctx = ctxWithStream([textDelta("DISALLOW")]);
    assert.equal(await classify(ctx, "x"), "ASK");
  });

  it("fails safe to ASK on stream errors", async () => {
    const ctx = ctxWithStream([
      { type: "error", error: { errorMessage: "boom" } },
    ]);
    assert.equal(await classify(ctx, "cargo build"), "ASK");
  });

  it("fails safe to ASK when the classifier model is missing", async () => {
    const ctx = ctxWithStream([]);
    ctx.modelRegistry.find = () => undefined;
    assert.equal(await classify(ctx, "cargo build"), "ASK");
  });

  it("fails safe to ASK on timeout without hanging", async () => {
    const ctx = ctxWithStream("hang");
    assert.equal(await classify(ctx, "cargo build", 25), "ASK");
  });

  it("uses the active provider's fast tier by default", async () => {
    const ctx = ctxWithStream([textDelta("ALLOW")]);
    ctx.model = { provider: "zai", id: "glm-5.3" };
    await classify(ctx, "cargo build");
    assert.deepEqual(ctx.finds, ["zai/glm-5.3-flash"]);
  });

  it("uses PI_APPROVAL_PROVIDER/MODEL when both are set", async (t) => {
    process.env.PI_APPROVAL_PROVIDER = "zai";
    process.env.PI_APPROVAL_MODEL = "glm-custom";
    t.after(() => {
      delete process.env.PI_APPROVAL_PROVIDER;
      delete process.env.PI_APPROVAL_MODEL;
    });
    const ctx = ctxWithStream([textDelta("ALLOW")]);
    ctx.model = { provider: "anthropic", id: "claude-opus-5-5" };
    await classify(ctx, "cargo build");
    assert.deepEqual(ctx.finds, ["zai/glm-custom"]);
  });

  it("ignores a partial env override", async (t) => {
    process.env.PI_APPROVAL_PROVIDER = "zai";
    t.after(() => {
      delete process.env.PI_APPROVAL_PROVIDER;
    });
    const ctx = ctxWithStream([textDelta("ALLOW")]);
    ctx.model = { provider: "anthropic", id: "claude-opus-5-5" };
    await classify(ctx, "cargo build");
    assert.deepEqual(ctx.finds, ["anthropic/claude-haiku-5-5"]);
  });
});
