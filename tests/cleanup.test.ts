import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import ext, { setStateStore } from "../extensions/cleanup/index.ts";
import { createStateStore } from "../extensions/lib/state.ts";
import { createPiStub } from "./helpers.ts";

const DAY_MS = 86_400_000;
/** One stale file is exactly 1 MB so toasts come out as clean "1.0"/"2.0". */
const MB = 1024 * 1024;

type Tree = ReturnType<typeof makeSessionsTree>;

/**
 * Temp sessions tree: root/project/{fresh,stale,current}.jsonl plus
 * root/old-project/old.jsonl. "stale" and "old" get mtimes 10 days ago;
 * "current" is also 10 days old but is the session the stub ctx reports,
 * so only protection keeps it alive. old-project holds nothing else, so a
 * sweep that removes old.jsonl must prune the directory.
 */
function makeSessionsTree() {
  const root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  const project = join(root, "project");
  const oldProject = join(root, "old-project");
  mkdirSync(project);
  mkdirSync(oldProject);

  const tree = {
    root,
    project,
    oldProject,
    fresh: join(project, "fresh.jsonl"),
    stale: join(project, "stale.jsonl"),
    current: join(project, "current.jsonl"),
    oldStale: join(oldProject, "old.jsonl"),
  };

  writeFileSync(tree.fresh, "fresh".repeat(100));
  writeFileSync(tree.stale, "x".repeat(MB));
  writeFileSync(tree.current, "c".repeat(MB));
  writeFileSync(tree.oldStale, "o".repeat(MB));

  const tenDaysAgo = new Date(Date.now() - 10 * DAY_MS);
  for (const file of [tree.stale, tree.current, tree.oldStale]) {
    utimesSync(file, tenDaysAgo, tenDaysAgo);
  }
  return tree;
}

/** Register the extension against a temp state file and a ctx for `tree`. */
function makeHarness(tree: Tree) {
  const stateFile = join(mkdtempSync(join(tmpdir(), "pi-cleanup-state-")), "state.json");
  setStateStore(createStateStore(stateFile));

  const notified: Array<{ message: string; type?: string }> = [];
  const ctx = {
    hasUI: true,
    sessionManager: {
      getSessionDir: () => tree.project,
      getSessionFile: () => tree.current,
    },
    ui: {
      notify: (message: string, type?: string) => void notified.push({ message, type }),
    },
  };

  const { pi, commands, dispatch } = createPiStub();
  ext(pi);
  const start = () => dispatch("session_start", { type: "session_start" }, ctx);
  const cleanup = (args: string) => commands.get("cleanup").handler(args, ctx);

  return { stateFile, notified, ctx, commands, start, cleanup };
}

describe("automatic sweep on session_start", () => {
  it("deletes only stale files and shows a toast", async () => {
    const tree = makeSessionsTree();
    const { notified, start } = makeHarness(tree);

    await start();

    assert.equal(existsSync(tree.stale), false);
    assert.equal(existsSync(tree.oldStale), false);
    assert.equal(existsSync(tree.fresh), true);
    assert.equal(existsSync(tree.current), true); // protected: opened this run
    assert.equal(existsSync(tree.oldProject), false); // emptied dir pruned
    assert.deepEqual(notified, [
      { message: "Removed 2 stale session(s) (2.0 MB freed)", type: "info" },
    ]);
  });

  it("records lastRun and the lastCleanup audit entry", async () => {
    const tree = makeSessionsTree();
    const { stateFile, start } = makeHarness(tree);
    const before = Date.now();

    await start();

    const store = createStateStore(stateFile);
    const lastRun = store.getItem<number>("staleSessions.lastRun");
    assert.ok(typeof lastRun === "number" && lastRun >= before);
    const audit = store.getItem<{
      when: number;
      files: string[];
      bytes: number;
    }>("staleSessions.lastCleanup");
    assert.deepEqual([...audit!.files].sort(), [tree.oldStale, tree.stale].sort());
    assert.equal(audit!.bytes, 2 * MB);
    assert.ok(audit!.when >= before);
  });

  it("skips when the last run is under 24h ago", async () => {
    const tree = makeSessionsTree();
    const { stateFile, notified, start } = makeHarness(tree);
    const recent = Date.now() - 60_000;
    createStateStore(stateFile).setItem("staleSessions.lastRun", recent);

    await start();

    assert.equal(existsSync(tree.stale), true); // nothing deleted
    assert.deepEqual(notified, []); // fully silent
    assert.equal(createStateStore(stateFile).getItem("staleSessions.lastRun"), recent);
    assert.equal(createStateStore(stateFile).getItem("staleSessions.lastCleanup"), null);
  });

  it("stays silent when nothing is stale", async () => {
    const tree = makeSessionsTree();
    const { notified, start } = makeHarness(tree);
    // Age the tree's only stale-but-unprotected files into freshness.
    const now = new Date();
    utimesSync(tree.stale, now, now);
    utimesSync(tree.oldStale, now, now);

    await start();

    assert.deepEqual(notified, []);
    assert.equal(existsSync(tree.stale), true);
  });
});

describe("/cleanup dry", () => {
  it("lists candidates without deleting or updating state", async () => {
    const tree = makeSessionsTree();
    const { stateFile, notified, cleanup } = makeHarness(tree);

    await cleanup("dry");

    // Nothing deleted, including the unprotected stale files.
    assert.equal(existsSync(tree.stale), true);
    assert.equal(existsSync(tree.oldStale), true);
    assert.equal(existsSync(tree.fresh), true);
    assert.equal(existsSync(tree.current), true);

    // No state writes in dry mode.
    const store = createStateStore(stateFile);
    assert.equal(store.getItem("staleSessions.lastRun"), null);
    assert.equal(store.getItem("staleSessions.lastCleanup"), null);

    // One listing: each candidate's relative path, age, size + summary.
    assert.equal(notified.length, 1);
    const { message, type } = notified[0];
    assert.equal(type, "info");
    assert.ok(message.includes("project/stale.jsonl"), message);
    assert.ok(message.includes("old-project/old.jsonl"), message);
    assert.ok(message.includes("10.0 days"), message);
    assert.ok(
      message.endsWith("2 session(s), 2.0 MB would be freed"),
      message,
    );
    assert.ok(!message.includes("current.jsonl"), message);
    assert.ok(!message.includes("fresh.jsonl"), message);
  });

  it("reports when there is nothing stale", async () => {
    const tree = makeSessionsTree();
    const { notified, cleanup } = makeHarness(tree);
    const now = new Date();
    utimesSync(tree.stale, now, now);
    utimesSync(tree.oldStale, now, now);

    await cleanup("dry");

    assert.deepEqual(notified, [{ message: "No stale sessions found.", type: "info" }]);
  });
});

describe("/cleanup (manual)", () => {
  it("sweeps immediately, ignoring the 24h throttle", async () => {
    const tree = makeSessionsTree();
    const { stateFile, notified, cleanup } = makeHarness(tree);
    // A run one minute ago would throttle the automatic path.
    createStateStore(stateFile).setItem("staleSessions.lastRun", Date.now() - 60_000);

    await cleanup("");

    assert.equal(existsSync(tree.stale), false);
    assert.equal(existsSync(tree.oldStale), false);
    assert.equal(existsSync(tree.current), true);
    assert.deepEqual(notified, [
      { message: "Removed 2 stale session(s) (2.0 MB freed)", type: "info" },
    ]);
    const store = createStateStore(stateFile);
    assert.ok(typeof store.getItem<number>("staleSessions.lastRun") === "number");
    assert.equal(store.getItem<{ bytes: number }>("staleSessions.lastCleanup")!.bytes, 2 * MB);
  });

  it("completes only the 'dry' argument", () => {
    const tree = makeSessionsTree();
    const { commands } = makeHarness(tree);
    const completions = commands.get("cleanup").getArgumentCompletions;
    assert.deepEqual(completions("dr"), [{ value: "dry", label: "dry" }]);
    assert.deepEqual(completions(""), [{ value: "dry", label: "dry" }]);
    assert.equal(completions("other"), null);
  });
});
