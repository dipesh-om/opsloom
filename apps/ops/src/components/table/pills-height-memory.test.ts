import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_HEIGHT, ONE_LINE, parseHeight, readHeight, writeHeight, type Store } from "./pills-height-memory.ts";

const memory = (): Store & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

describe("[ops-ui] pills height memory", () => {
  test("a wrapped height is read back per table and column", () => {
    const s = memory();
    assert.equal(readHeight(s, "t1", "c1"), null);
    assert.equal(writeHeight(s, "t1", "c1", 161.4), true);
    assert.equal(readHeight(s, "t1", "c1"), 161);
    assert.equal(readHeight(s, "t1", "c2"), null);
    assert.equal(readHeight(s, "t2", "c1"), null);
  });

  test("one line or less reserves nothing, and a taller value is clamped", () => {
    assert.equal(parseHeight(String(ONE_LINE)), null);
    assert.equal(parseHeight("0"), null);
    assert.equal(parseHeight(String(ONE_LINE + 1)), ONE_LINE + 1);
    assert.equal(parseHeight("99999"), MAX_HEIGHT);
    const s = memory();
    writeHeight(s, "t", "c", 5000);
    assert.equal(readHeight(s, "t", "c"), MAX_HEIGHT);
    writeHeight(s, "t", "c", ONE_LINE);
    assert.equal(readHeight(s, "t", "c"), null); // the strip fits on one line again: forgotten
  });

  test("anything but a plain whole number is nothing remembered", () => {
    for (const bad of [undefined, null, "", "x", "-5", "1.5", "1e3", "0x50", " 80", "80 ", "80px", "NaN", "123456"]) assert.equal(parseHeight(bad), null, String(bad));
  });

  test("no storage or a storage that throws is nothing remembered and nothing stored", () => {
    assert.equal(readHeight(null, "t", "c"), null);
    assert.equal(writeHeight(null, "t", "c", 100), false);
    const broken: Store = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); } };
    assert.equal(readHeight(broken, "t", "c"), null);
    assert.equal(writeHeight(broken, "t", "c", 100), false);
    assert.equal(writeHeight(memory(), "t", "c", Number.NaN), false);
  });
});
