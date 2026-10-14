import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createEventLog, createStateStore } from "../extensions/lib/state.ts";

/** A fresh store over a not-yet-existing file in its own temp dir. */
function makeStore() {
  const file = join(mkdtempSync(join(tmpdir(), "pi-state-")), "state.json");
  return { file, store: createStateStore(file) };
}

describe("createStateStore", () => {
  it("getItem returns null when the file is missing", () => {
    const { store } = makeStore();
    assert.equal(store.getItem("anything"), null);
    assert.equal(store.getItem<number>("count"), null);
  });

  it("round-trips numbers, objects, and arrays", () => {
    const { store } = makeStore();
    store.setItem("count", 42);
    store.setItem("nested", { list: [1, "two", { three: true }] });
    assert.equal(store.getItem<number>("count"), 42);
    assert.deepEqual(store.getItem("nested"), {
      list: [1, "two", { three: true }],
    });
  });

  it("persists write-through: the raw file on disk holds the value", () => {
    const { file, store } = makeStore();
    store.setItem("count", 7);
    const onDisk = JSON.parse(readFileSync(file, "utf-8"));
    assert.deepEqual(onDisk, { count: 7 });

    // A second store built from the same path reads the same data back.
    const reopened = createStateStore(file);
    assert.equal(reopened.getItem<number>("count"), 7);
  });

  it("has() reflects key presence", () => {
    const { store } = makeStore();
    assert.equal(store.has("key"), false);
    store.setItem("key", null);
    assert.equal(store.has("key"), true);
    store.removeItem("key");
    assert.equal(store.has("key"), false);
  });

  it("removeItem deletes a key and is a no-op when absent", () => {
    const { file, store } = makeStore();
    store.setItem("kept", "v");
    const before = readFileSync(file, "utf-8");
    store.removeItem("absent"); // must not rewrite or throw
    assert.equal(readFileSync(file, "utf-8"), before);
    store.removeItem("kept");
    assert.equal(store.getItem("kept"), null);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), {});
  });

  it("clear() empties the store but keeps the file", () => {
    const { file, store } = makeStore();
    store.setItem("a", 1);
    store.setItem("b", 2);
    store.clear();
    assert.ok(existsSync(file));
    assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), {});
    assert.equal(store.getItem("a"), null);
  });

  it("treats corrupt JSON as a fresh store", () => {
    const { file, store } = makeStore();
    writeFileSync(file, "{ not valid json", "utf-8");
    assert.equal(store.getItem("key"), null);
    store.setItem("key", "value"); // overwrites the corrupt content
    assert.equal(createStateStore(file).getItem("key"), "value");
  });

  it("creates parent directories on write", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-state-"));
    const file = join(dir, "nested", "deep", "state.json");
    const store = createStateStore(file);
    store.setItem("key", true);
    assert.ok(existsSync(file));
  });
});

describe("createEventLog", () => {
  it("returns entries oldest-first with timestamps", () => {
    const { store } = makeStore();
    const log = createEventLog("ev", 20, store);
    log.log("queued");
    log.log("sent");
    const recent = log.recent(5);
    assert.equal(recent.length, 2);
    assert.match(recent[0], /^\d{2}:\d{2}:\d{2} queued$/);
    assert.match(recent[1], / sent$/);
  });

  it("trims to capacity, dropping the oldest entries", () => {
    const { store } = makeStore();
    const log = createEventLog("ev", 3, store);
    for (const n of ["one", "two", "three", "four"]) log.log(n);
    const recent = log.recent(10);
    assert.equal(recent.length, 3);
    assert.ok(recent[0].endsWith("two"));
    assert.ok(recent[2].endsWith("four"));
  });

  it("reads back empty when nothing was logged", () => {
    const { store } = makeStore();
    const log = createEventLog("ev", 20, store);
    assert.deepEqual(log.recent(3), []);
  });
});
