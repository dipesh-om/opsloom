import assert from "node:assert/strict";
import { describe, test, mock } from "node:test";
import { AUTOSAVE_DEBOUNCE_MS, autosaveOn, createAutosave } from "./autosave.ts";

type V = Record<string, unknown>;
const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function harness(opts: { apply?: (r: V, sent: V) => V | void; fail?: boolean } = {}) {
  const saved: V[] = [];
  const busy: boolean[] = [];
  const sent: V[] = [];
  const pending: { resolve: (r: V) => void; reject: (e: unknown) => void }[] = [];
  const applied: V[] = [];
  const errors: unknown[] = [];
  const a = createAutosave<V, V>({
    save: (values) => {
      sent.push(values);
      return new Promise<V>((resolve, reject) => pending.push({ resolve, reject }));
    },
    apply: (r, s) => {
      applied.push(r);
      return opts.apply ? opts.apply(r, s) : undefined;
    },
    onSaved: (r) => saved.push(r),
    onBusy: (b) => busy.push(b),
    onError: (e) => errors.push(e),
    initial: { qty: 1 },
  });
  return { a, sent, pending, applied, errors, saved, busy };
}

describe("[rules] autosave: save on change", () => {
  test("[rules] autosaveOn is true only for settings.save = change", () => {
    assert.equal(autosaveOn({ settings: { save: "change" } } as never), true);
    assert.equal(autosaveOn({ settings: { save: "submit" } } as never), false);
    assert.equal(autosaveOn({ settings: {} } as never), false);
  });

  test("[rules] saves 400 ms after the last change, with the latest values, once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS - 1);
    h.a.change({ qty: 3 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS - 1);
    assert.equal(h.sent.length, 0);
    t.mock.timers.tick(1);
    assert.deepEqual(h.sent, [{ qty: 3 }]);
  });

  test("[rules] the calc column comes back recomputed and is applied without saving again", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness({ apply: (r) => ({ qty: 3, total: r.total }) });
    h.a.change({ qty: 3 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    h.pending[0]!.resolve({ total: 30 });
    await flushMicrotasks();
    assert.deepEqual(h.applied, [{ total: 30 }]);
    // the form now holds the applied values: the change event that setting them raises must not schedule a save
    h.a.change({ qty: 3, total: 30 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS * 3);
    assert.equal(h.sent.length, 1);
  });

  test("[rules] an edit made while a save is in flight wins: the late answer is not applied and the next save carries the edit", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    h.a.change({ qty: 5 }); // typed while the first save is out
    h.pending[0]!.resolve({ total: 20 });
    await flushMicrotasks();
    assert.deepEqual(h.applied, [], "the answer for old values is dropped");
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    assert.deepEqual(h.sent, [{ qty: 2 }, { qty: 5 }]);
    h.pending[1]!.resolve({ total: 50 });
    await flushMicrotasks();
    assert.deepEqual(h.applied, [{ total: 50 }]);
  });

  test("[rules] only one save is in flight: a debounce that fires meanwhile waits for the answer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    h.a.change({ qty: 4 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS * 2);
    assert.equal(h.sent.length, 1);
    h.pending[0]!.resolve({});
    await flushMicrotasks();
    assert.deepEqual(h.sent, [{ qty: 2 }, { qty: 4 }]);
  });

  test("[rules] a change back to the saved values schedules nothing", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 9 });
    h.a.change({ qty: 1 }); // the initial values again
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS * 2);
    assert.equal(h.sent.length, 0);
  });

  test("[rules] a failed save is reported, keeps the edit and does not retry by itself", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    h.pending[0]!.reject(new Error("refused"));
    await flushMicrotasks();
    assert.equal(h.errors.length, 1);
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS * 5);
    assert.equal(h.sent.length, 1);
    h.a.change({ qty: 2, note: "x" });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    assert.equal(h.sent.length, 2);
  });

  test("[rules] an edit made during a save still records the saved row version: the next save carries it, with no conflict", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // the host's save reads the version it learned from `onSaved`, like the edit form's ref
    let version = 1;
    const sentVersions: number[] = [];
    const pending: ((r: { version: number }) => void)[] = [];
    const a = createAutosave<V, { version: number }>({
      save: (_v) => {
        sentVersions.push(version);
        return new Promise((resolve) => pending.push(resolve));
      },
      apply: () => undefined,
      onSaved: (r) => {
        version = r.version;
      },
      initial: { qty: 1 },
    });
    a.change({ qty: 2 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    a.change({ qty: 5 }); // typed while the first save is out: its answer is dropped, not its version
    pending[0]!({ version: 2 });
    await flushMicrotasks();
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    assert.deepEqual(sentVersions, [1, 2], "the second save expects the version the first one produced");
  });

  test("[rules] onSaved sees applied and dropped answers, and busy brackets each save", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    assert.deepEqual(h.busy, [true]);
    h.a.change({ qty: 3 });
    h.pending[0]!.resolve({ version: 2 });
    await flushMicrotasks();
    assert.deepEqual(h.saved, [{ version: 2 }]);
    assert.deepEqual(h.applied, []);
    assert.deepEqual(h.busy, [true, false]);
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    h.pending[1]!.resolve({ version: 3 });
    await flushMicrotasks();
    assert.deepEqual(h.saved, [{ version: 2 }, { version: 3 }]);
    assert.deepEqual(h.applied, [{ version: 3 }]);
  });

  test("[rules] flush saves the pending edit now, once", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    h.a.flush();
    assert.deepEqual(h.sent, [{ qty: 2 }]);
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS * 2);
    assert.equal(h.sent.length, 1);
    h.a.flush(); // nothing new
    assert.equal(h.sent.length, 1);
  });

  test("[rules] dispose flushes a pending edit and ignores the answer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    h.a.dispose();
    assert.deepEqual(h.sent, [{ qty: 2 }], "the unsaved edit is not lost on close");
    h.pending[0]!.resolve({ total: 1 });
    await flushMicrotasks();
    assert.deepEqual(h.applied, []);
    assert.deepEqual(h.saved, []);
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS * 2);
    assert.equal(h.sent.length, 1);
    // nothing unsaved: nothing is sent
    const h2 = harness();
    h2.a.dispose();
    assert.equal(h2.sent.length, 0);
  });

  test("[rules] dispose behind an in-flight save sends the newer edit when the answer is in, and ignores that answer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.a.change({ qty: 2 });
    t.mock.timers.tick(AUTOSAVE_DEBOUNCE_MS);
    h.a.change({ qty: 7 });
    h.a.dispose();
    assert.equal(h.sent.length, 1);
    h.pending[0]!.resolve({});
    await flushMicrotasks();
    assert.deepEqual(h.sent, [{ qty: 2 }, { qty: 7 }]);
    assert.deepEqual(h.applied, []);
  });
});
void mock;
