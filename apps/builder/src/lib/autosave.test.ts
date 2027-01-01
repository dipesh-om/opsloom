import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createAutosave } from "./autosave.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("[builder-ui] autosave", () => {
  test("a slow earlier save never lands after a newer one", async () => {
    const landed: number[] = [];
    const a = createAutosave<number>(
      async (v) => {
        await sleep(v === 1 ? 50 : 5);
        landed.push(v);
      },
      { debounceMs: 0 },
    );
    a.push(1);
    await sleep(1);
    a.push(2);
    await a.flush();
    await sleep(60);
    assert.equal(a.generation(), 2);
    assert.deepEqual(landed.at(-1), 2);
    assert.equal(a.dirty(), false);
  });

  test("debounces bursts into one save", async () => {
    let n = 0;
    const a = createAutosave(async () => {
      n++;
    }, { debounceMs: 20 });
    a.push(1);
    a.push(2);
    a.push(3);
    await a.flush();
    assert.equal(n, 1);
  });

  test("an older generation's result is never reported as saved", async () => {
    const results: { generation: number; ok: boolean }[] = [];
    const a = createAutosave<number>(async (v) => void (await sleep(v === 1 ? 30 : 1)), {
      debounceMs: 0,
      onResult: (r) => results.push({ generation: r.generation, ok: r.ok }),
    });
    a.push(1);
    await sleep(5);
    a.push(2);
    await a.flush();
    assert.deepEqual(results, [{ generation: 2, ok: true }]);
    assert.equal(a.savedGeneration(), 2);
  });

  test("the newest value is what gets saved after a slow save", async () => {
    const values: number[] = [];
    const a = createAutosave<number>(async (v) => {
      values.push(v);
      await sleep(20);
    }, { debounceMs: 0 });
    a.push(1);
    await sleep(5);
    a.push(2);
    a.push(3);
    await a.flush();
    assert.deepEqual(values, [1, 3]);
  });

  test("a failed save stays dirty, flush retries and rejects while it keeps failing", async () => {
    let fail = true;
    const seen: boolean[] = [];
    const a = createAutosave<number>(async () => {
      if (fail) throw new Error("boom");
    }, { debounceMs: 0, onResult: (r) => seen.push(r.ok) });
    a.push(1);
    await assert.rejects(a.flush(), /boom/);
    assert.equal(a.dirty(), true);
    fail = false;
    await a.flush();
    assert.equal(a.dirty(), false);
    assert.deepEqual(seen, [false, true]);
  });

  test("a stale failure is ignored when a newer save succeeds", async () => {
    const seen: boolean[] = [];
    const a = createAutosave<number>(async (v) => {
      if (v === 1) {
        await sleep(20);
        throw new Error("old");
      }
    }, { debounceMs: 0, onResult: (r) => seen.push(r.ok) });
    a.push(1);
    await sleep(5);
    a.push(2);
    await a.flush();
    assert.deepEqual(seen, [true]);
    assert.equal(a.dirty(), false);
  });

  test("a failed older generation does not affect a newer push made while it was in flight", async () => {
    const saved: number[] = [];
    const results: { generation: number; ok: boolean }[] = [];
    const a = createAutosave<number>(
      async (v) => {
        await sleep(v === 1 ? 20 : 1);
        if (v === 1) throw new Error("boom");
        saved.push(v);
      },
      { debounceMs: 0, onResult: (r) => results.push({ generation: r.generation, ok: r.ok }) },
    );
    a.push(1);
    await sleep(5);
    a.push(2);
    await a.flush();
    assert.deepEqual(saved, [2]);
    assert.deepEqual(results, [{ generation: 2, ok: true }]);
    assert.equal(a.savedGeneration(), 2);
    assert.equal(a.dirty(), false);
  });

  test("flush while the latest save is in flight does not save it twice", async () => {
    let n = 0;
    const a = createAutosave<number>(async () => {
      n++;
      await sleep(10);
    }, { debounceMs: 0 });
    a.push(1);
    await sleep(2);
    await a.flush();
    assert.equal(n, 1);
  });
  test("after a failed save, a newer push in flight is saved exactly once by flush", async () => {
    const saved: number[] = [];
    let release: () => void = () => undefined;
    const a = createAutosave<number>(
      async (v) => {
        if (v === 1) throw new Error("boom");
        saved.push(v);
        await new Promise<void>((r) => (release = r));
      },
      { debounceMs: 0 },
    );
    a.push(1);
    await a.flush().catch(() => undefined);
    a.push(2);
    await sleep(5);
    const f = a.flush();
    await sleep(5);
    release();
    await f;
    assert.deepEqual(saved, [2]);
  });
});
