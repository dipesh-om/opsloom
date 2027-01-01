import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EditQueue, SupersededError } from "./edit-queue.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
const gate = () => {
  let open!: () => void;
  let fail!: (e: Error) => void;
  const p = new Promise<void>((res, rej) => {
    open = res;
    fail = rej;
  });
  return { p, open, fail };
};

describe("[builder-ui] edit queue", () => {
  test("a successful edit shows at once and clears after the refresh", async () => {
    const q = new EditQueue<string>(() => {});
    const g = gate();
    const run = q.run("a", "x", () => g.p, async () => {});
    assert.equal(q.get("a"), "x");
    g.open();
    await run;
    assert.equal(q.has("a"), false);
  });

  test("two refused edits end with no overlay; the second is superseded and never sent", async () => {
    const q = new EditQueue<string>(() => {});
    const sent: string[] = [];
    const g1 = gate();
    const r1 = q.run("a", "x1", () => (sent.push("x1"), g1.p), async () => {});
    const r2 = q.run("a", "x2", async () => void sent.push("x2"), async () => {});
    assert.equal(q.get("a"), "x2");
    g1.fail(new Error("refused"));
    await assert.rejects(r1, /refused/);
    await assert.rejects(r2, SupersededError);
    assert.equal(q.has("a"), false);
    assert.deepEqual(sent, ["x1"]);
  });

  test("a failure refetches (server is the truth)", async () => {
    const q = new EditQueue<string>(() => {});
    let refreshed = 0;
    await assert.rejects(q.run("a", "x", async () => { throw new Error("no"); }, async () => void refreshed++), /no/);
    assert.equal(refreshed, 1);
  });

  test("the overlay stays while a newer edit is pending, then clears", async () => {
    const q = new EditQueue<string>(() => {});
    const g1 = gate();
    const g2 = gate();
    const r1 = q.run("a", "x1", () => g1.p, async () => {});
    const r2 = q.run("a", "x2", () => g2.p, async () => {});
    g1.open();
    await r1;
    assert.equal(q.get("a"), "x2");
    g2.open();
    await r2;
    assert.equal(q.has("a"), false);
  });

  test("edits made after a failure are sent; other keys are independent", async () => {
    const q = new EditQueue<string>(() => {});
    await assert.rejects(q.run("a", "x", async () => { throw new Error("no"); }, async () => {}));
    const sent: string[] = [];
    await q.run("a", "y", async () => void sent.push("y"), async () => {});
    await q.run("b", "z", async () => void sent.push("z"), async () => {});
    assert.deepEqual(sent, ["y", "z"]);
  });

  test("a non-optimistic save leaves no overlay of its own and clears an older one when done", async () => {
    const changes: number[] = [];
    const q = new EditQueue<string>(() => void changes.push(1));
    const g1 = gate();
    const r1 = q.run("a", "old", () => g1.p, async () => {});
    const r2 = q.run("a", undefined, async () => {}, async () => {});
    assert.equal(q.get("a"), "old");
    g1.open();
    await Promise.all([r1, r2]);
    assert.equal(q.has("a"), false);
    assert.equal(changes.length, 2);
  });

  test("a non-optimistic save alone never notifies", async () => {
    let n = 0;
    const q = new EditQueue<string>(() => void n++);
    await q.run("a", undefined, async () => {}, async () => {});
    assert.equal(n, 0);
  });

  test("the overlay stays until the refresh resolves", async () => {
    const q = new EditQueue<string>(() => {});
    const rg = gate();
    const run = q.run("a", "x", async () => {}, () => rg.p);
    await tick();
    await tick();
    assert.equal(q.get("a"), "x");
    rg.open();
    await run;
    assert.equal(q.has("a"), false);
  });

  test("an edit submitted after a failure, while a superseded edit is still queued, is sent", async () => {
    const q = new EditQueue<string>(() => {});
    const sent: string[] = [];
    const g1 = gate();
    const r1 = q.run("a", "x1", () => (sent.push("x1"), g1.p), async () => {});
    const r2 = q.run("a", "x2", async () => void sent.push("x2"), async () => {});
    g1.fail(new Error("refused"));
    await assert.rejects(r1, /refused/);
    // r2 is still queued (not yet run) when the new edit is submitted after the failure.
    const r3 = q.run("a", "x3", async () => void sent.push("x3"), async () => {});
    await assert.rejects(r2, SupersededError);
    await r3;
    assert.deepEqual(sent, ["x1", "x3"]);
    assert.equal(q.has("a"), false);
  });

  test("pending drops to 0 after superseded edits, so a later success clears its overlay", async () => {
    const changes: number[] = [];
    const q = new EditQueue<string>(() => void changes.push(1));
    const g1 = gate();
    const r1 = q.run("a", "x1", () => g1.p, async () => {});
    const r2 = q.run("a", "x2", async () => {}, async () => {});
    const r3 = q.run("a", "x3", async () => {}, async () => {});
    g1.fail(new Error("refused"));
    await assert.rejects(r1);
    await assert.rejects(r2, SupersededError);
    await assert.rejects(r3, SupersededError);
    assert.equal(q.has("a"), false);
    await q.run("a", "y", async () => {}, async () => {});
    assert.equal(q.has("a"), false);
  });

  test("an independent edit is still sent after an earlier refusal", async () => {
    const q = new EditQueue<string>(() => {});
    const sent: string[] = [];
    const g1 = gate();
    const g2 = gate();
    const r1 = q.run("a", "x1", () => g1.p, async () => {}, { independent: true });
    const r2 = q.run("a", "x2", () => (sent.push("x2"), g2.p), async () => {}, { independent: true });
    g1.fail(new Error("refused"));
    await assert.rejects(r1, /refused/);
    await tick();
    assert.deepEqual(sent, ["x2"]);
    g2.open();
    await r2;
    assert.equal(q.has("a"), false);
  });
});
