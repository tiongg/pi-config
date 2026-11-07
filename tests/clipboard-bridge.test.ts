import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { requestClipboard, serveClipboard } from "../extensions/lib/clipboard-bridge.ts";
import type { ClipboardContent } from "../extensions/lib/clipboard.types.ts";

const BRIDGE_SCRIPT = fileURLToPath(new URL("../extensions/lib/clipboard-bridge.ts", import.meta.url));

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

const silent = () => {};

function makeDir() {
  return mkdtempSync(join(tmpdir(), "pi-clipboard-"));
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function roundTrip(content: ClipboardContent) {
  const dir = makeDir();
  const log: string[] = [];
  const server = serveClipboard(dir, async () => content, (line) => log.push(line));
  try {
    const result = await requestClipboard(dir, { timeoutMs: 2_000 });
    return { result, leftover: readdirSync(dir), log };
  } finally {
    server.close();
  }
}

describe("clipboard bridge round trip", () => {
  for (const mimeType of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
    it(`carries ${mimeType} bytes`, async () => {
      const data = Buffer.from([0, 1, 2, 250, 255]);
      const { result, leftover, log } = await roundTrip({ kind: "image", data, mimeType });
      assert.deepEqual(result, { kind: "image", data, mimeType });
      assert.deepEqual(leftover, []);
      assert.equal(log.length, 1);
      assert.match(log[0], ISO_TIMESTAMP);
      assert.ok(log[0].endsWith(` image ${mimeType}`));
    });
  }

  it("carries empty", async () => {
    const { result, leftover, log } = await roundTrip({ kind: "empty" });
    assert.deepEqual(result, { kind: "empty" });
    assert.deepEqual(leftover, []);
    assert.equal(log.length, 1);
    assert.match(log[0], ISO_TIMESTAMP);
    assert.ok(log[0].endsWith(" empty"));
  });

  it("carries unavailable with its reason", async () => {
    const content: ClipboardContent = { kind: "unavailable", reason: "install xclip" };
    const { result, leftover } = await roundTrip(content);
    assert.deepEqual(result, content);
    assert.deepEqual(leftover, []);
  });

  it("turns a throwing reader into unavailable", async () => {
    const dir = makeDir();
    const server = serveClipboard(
      dir,
      async () => {
        throw new Error("boom");
      },
      silent,
    );
    try {
      assert.deepEqual(await requestClipboard(dir, { timeoutMs: 2_000 }), {
        kind: "unavailable",
        reason: "boom",
      });
    } finally {
      server.close();
    }
  });

  it("answers a request that was already waiting when the server started", async () => {
    const dir = makeDir();
    writeFileSync(join(dir, "req-early"), "");
    const server = serveClipboard(dir, async () => ({ kind: "empty" }), silent);
    try {
      const deadline = Date.now() + 2_000;
      while (!readdirSync(dir).includes("res-early.empty") && Date.now() < deadline) {
        await sleep(20);
      }
      assert.deepEqual(readdirSync(dir), ["res-early.empty"]);
    } finally {
      server.close();
    }
  });

  it("reads the clipboard once per request", async () => {
    const dir = makeDir();
    let reads = 0;
    const server = serveClipboard(
      dir,
      async () => ({ kind: "unavailable", reason: String(++reads) }),
      silent,
    );
    try {
      const results = await Promise.all([
        requestClipboard(dir, { timeoutMs: 2_000 }),
        requestClipboard(dir, { timeoutMs: 2_000 }),
      ]);
      assert.deepEqual(results.map((r) => r.kind), ["unavailable", "unavailable"]);
      await sleep(600);
      assert.equal(reads, 2);
    } finally {
      server.close();
    }
  });
});

describe("requestClipboard", () => {
  it("times out without a server and removes its request", async () => {
    const dir = makeDir();
    const result = await requestClipboard(dir, { timeoutMs: 150, pollMs: 20 });
    assert.deepEqual(result, { kind: "unavailable", reason: "clipboard bridge did not respond" });
    assert.deepEqual(readdirSync(dir), []);
  });

  it("leaves no orphan response when the server answers after the client gave up", async () => {
    const dir = makeDir();
    const log: string[] = [];
    let reads = 0;
    const server = serveClipboard(
      dir,
      async () => {
        reads++;
        await sleep(300);
        return { kind: "empty" };
      },
      (line) => log.push(line),
    );
    try {
      const result = await requestClipboard(dir, { timeoutMs: 100, pollMs: 20 });
      assert.deepEqual(result, { kind: "unavailable", reason: "clipboard bridge did not respond" });
      await sleep(500);
      assert.equal(reads, 1);
      assert.deepEqual(readdirSync(dir), []);
      assert.deepEqual(log, []);
    } finally {
      server.close();
    }
  });

  it("is unavailable when the bridge dir is missing", async () => {
    const result = await requestClipboard(join(makeDir(), "missing"), { timeoutMs: 100 });
    assert.equal(result.kind, "unavailable");
  });
});

describe("clipboard-bridge.ts CLI", () => {
  it("serves under plain node and exits cleanly on SIGTERM", async () => {
    const dir = makeDir();
    const child = spawn(process.execPath, [BRIDGE_SCRIPT, dir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    try {
      const result = await requestClipboard(dir, { timeoutMs: 5_000 });
      assert.notEqual(
        (result as { reason?: string }).reason,
        "clipboard bridge did not respond",
        stderr,
      );
    } finally {
      child.kill("SIGTERM");
    }
    const [code, signal] = await once(child, "exit");
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.match(stdout, ISO_TIMESTAMP);
  });

  it("exits with usage when no dir is given", async () => {
    const child = spawn(process.execPath, [BRIDGE_SCRIPT], { stdio: "ignore" });
    const [code] = await once(child, "exit");
    assert.equal(code, 1);
  });
});
