import assert from "node:assert/strict";
import { test } from "node:test";
import { readOpen, writeOpen, type Store } from "./section-memory.ts";

const mem = (): Store & { data: Record<string, string> } => ({
  data: {},
  getItem(k) {
    return this.data[k] ?? null;
  },
  setItem(k, v) {
    this.data[k] = v;
  },
});

test("a choice is remembered per table and card", () => {
  const s = mem();
  assert.equal(readOpen(s, "t1", "costs"), undefined);
  writeOpen(s, "t1", "costs", true);
  writeOpen(s, "t1", "visit", false);
  assert.equal(readOpen(s, "t1", "costs"), true);
  assert.equal(readOpen(s, "t1", "visit"), false);
  assert.equal(readOpen(s, "t2", "costs"), undefined);
});

test("no storage, a throwing storage and a corrupt value all behave as nothing remembered", () => {
  assert.equal(readOpen(null, "t1", "a"), undefined);
  writeOpen(null, "t1", "a", true);
  const bad: Store = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.equal(readOpen(bad, "t1", "a"), undefined);
  writeOpen(bad, "t1", "a", true);
  const junk = mem();
  junk.data["wb-record-sections:t1"] = "{not json";
  assert.equal(readOpen(junk, "t1", "a"), undefined);
});

test("a stored value that is not an object, or not a boolean, is ignored and a write repairs it", () => {
  const s = mem();
  s.data["wb-record-sections:t1"] = "[1,2]";
  assert.equal(readOpen(s, "t1", "a"), undefined);
  s.data["wb-record-sections:t1"] = '{"a":"yes"}';
  assert.equal(readOpen(s, "t1", "a"), undefined);
  writeOpen(s, "t1", "b", true);
  assert.equal(readOpen(s, "t1", "b"), true);
  assert.deepEqual(JSON.parse(s.data["wb-record-sections:t1"]!), { b: true }); // the bad entry is gone
  s.data["wb-record-sections:t1"] = "{not json";
  writeOpen(s, "t1", "c", false);
  assert.deepEqual(JSON.parse(s.data["wb-record-sections:t1"]!), { c: false }); // unparsable text is replaced
});

test("a write reports whether it was kept", () => {
  assert.equal(writeOpen(mem(), "t1", "a", true), true);
  assert.equal(writeOpen(null, "t1", "a", true), false);
  const bad: Store = { getItem: () => null, setItem() { throw new Error("full"); } };
  assert.equal(writeOpen(bad, "t1", "a", true), false);
});
