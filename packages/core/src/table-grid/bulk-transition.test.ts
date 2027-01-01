import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LIMITS, PlatformHttpError, type BulkTransitionRequest, type BulkTransitionResult, type RowDetailDTO } from "@wb/types";
import { bulkTransitionSender, nextBatchKey, singleFlight, bulkTransitionOptions, bulkTransitionOptionsOf, bulkTransitionSummary, failedTransitionChunk, mergeBulkTransition, retryFailedTransitions, runBulkTransition, transitionFailureLines, wholeBatchFormError } from "./bulk-transition.ts";

const t = (key: string, formVersionId: string | null = null, bulkCapable = false) => ({ key, name: key.toUpperCase(), toState: "x", formVersionId, bulkCapable, hasChecks: false, hasPreCalls: false });
const status = (workflowId: string, available: ReturnType<typeof t>[]) =>
  ({ statusColumnId: "c", workflowId, state: "s", run: { workflowName: `WF ${workflowId}` }, runs: [], available }) as unknown as RowDetailDTO["statuses"][number];

describe("[ops-ui] bulk transition options", () => {
  test("lists the first row's form-less transitions per workflow", () => {
    const o = bulkTransitionOptions({ statuses: [status("w1", [t("approve"), t("fill", "fv1")]), status("w2", [t("close")])] });
    assert.deepEqual(o.map((x) => [x.workflowId, x.key]), [["w1", "approve"], ["w2", "close"]]);
    assert.equal(o[0].workflowName, "WF w1");
  });
  test("a first row the caller cannot act on does not hide what the other rows offer; each choice is listed once", () => {
    const o = bulkTransitionOptionsOf([{ statuses: [status("w1", [])] }, { statuses: [status("w1", [t("approve")])] }, { statuses: [status("w1", [t("approve"), t("reject")])] }]);
    assert.deepEqual(o.map((x) => x.key), ["approve", "reject"]);
  });
  test("a transition with a form is offered only when it is bulk-capable, and carries its form", () => {
    const o = bulkTransitionOptions({ statuses: [status("w1", [t("fill", "fv1"), t("fill_all", "fv2", true), t("approve")])] });
    assert.deepEqual(o.map((x) => [x.key, x.formVersionId]), [["fill_all", "fv2"], ["approve", null]]);
  });
  test("no transitions, no options", () => assert.deepEqual(bulkTransitionOptions({ statuses: [] }), []));
});

describe("[ops-ui] bulk transition requests", () => {
  const ids = Array.from({ length: LIMITS.bulkMax + 3 }, (_, i) => `r${i}`);
  test("chunks at the server limit and merges the per-row answers", async () => {
    const sizes: number[] = [];
    const out = await runBulkTransition(ids, async (c) => (sizes.push(c.length), { fired: c.slice(1).map((rowId) => ({ rowId, runId: `run-${rowId}`, state: "done" })), failed: [{ rowId: c[0], runId: null, code: "row_scope", message: "no" }] }));
    assert.deepEqual(sizes, [LIMITS.bulkMax, 3]);
    assert.equal(out.fired.length, ids.length - 2);
    assert.equal(out.failed.length, 2);
  });
  test("a request that fails as a whole fails only its rows; the next chunk still goes out", async () => {
    let n = 0;
    const out = await runBulkTransition(ids, async (c) => {
      if (n++ === 0) throw new PlatformHttpError(503, "queue_backpressure", "Busy");
      return { fired: c.map((rowId) => ({ rowId, runId: "r", state: null })), failed: [] };
    });
    assert.equal(out.failed.length, LIMITS.bulkMax);
    assert.equal(out.failed[0].code, "queue_backpressure");
    assert.equal(out.fired.length, 3);
  });
  test("unknown errors are internal; summary and failure lines read plainly", () => {
    const f = failedTransitionChunk(["a"], new Error("boom"));
    assert.equal(f.failed[0].code, "internal");
    const r: BulkTransitionResult = mergeBulkTransition([f, { fired: [{ rowId: "b", runId: "r", state: null }], failed: [] }]);
    assert.equal(bulkTransitionSummary(r, "Approve"), "Approve: 1 done, 1 not done");
    assert.deepEqual(transitionFailureLines(r, (id) => (id === "a" ? "Order 1" : undefined)), [{ rowId: "a", text: "Order 1: boom" }]);
  });
});

describe("[ops-ui] retry failed rows", () => {
  const prev: BulkTransitionResult = {
    fired: [{ rowId: "a", runId: "ra", state: "done" }],
    failed: [{ rowId: "b", runId: null, code: "internal", message: "The request failed" }, { rowId: "c", runId: "rc", code: "row_scope", message: "no" }],
  };
  test("re-sends only the failed rows and keeps what fired", async () => {
    const sent: string[][] = [];
    const out = await retryFailedTransitions(prev, async (c) => (sent.push(c), { fired: c.filter((id) => id === "b").map((rowId) => ({ rowId, runId: `r${rowId}`, state: "done" })), failed: c.filter((id) => id !== "b").map((rowId) => ({ rowId, runId: "rc", code: "row_scope" as const, message: "no" })) }));
    assert.deepEqual(sent, [["b", "c"]]);
    assert.deepEqual(out.fired.map((f) => f.rowId), ["a", "b"]);
    assert.deepEqual(out.failed.map((f) => f.rowId), ["c"]);
  });
  test("a retry that fails as a whole fails only the retried rows again", async () => {
    const out = await retryFailedTransitions(prev, async () => { throw new PlatformHttpError(503, "queue_backpressure", "Busy"); });
    assert.deepEqual(out.fired.map((f) => f.rowId), ["a"]);
    assert.deepEqual(out.failed.map((f) => f.rowId), ["b", "c"]);
  });
});

describe("[ops-ui] bulk transition requests keep one key and body across a retry", () => {
  type Call = { path: string; body: BulkTransitionRequest; key: string };
  const plan = { tableId: "t1", transition: "approve", workflowId: "w1", reason: "checked", versions: new Map([["a", 3], ["b", 4], ["c", 5]]), batchKey: "bulk-k1" };
  test("the retry posts only the failed rows, to the same path, under the same Idempotency-Key, with the same fixed fields and versions", async () => {
    const calls: Call[] = [];
    let n = 0;
    const post = async (path: string, body: BulkTransitionRequest, opts: { idempotencyKey: string }): Promise<BulkTransitionResult> => {
      calls.push({ path, body, key: opts.idempotencyKey });
      // the first answer is lost for "b" (failed as a whole request would fail every row; here the server answered per row)
      return n++ === 0
        ? { fired: [{ rowId: "a", runId: "ra", state: "x" }], failed: [{ rowId: "b", runId: "rb", code: "internal", message: "m" }, { rowId: "c", runId: "rc", code: "row_scope", message: "m" }] }
        : { fired: [{ rowId: "b", runId: "rb", state: "x" }], failed: [{ rowId: "c", runId: "rc", code: "row_scope", message: "m" }] };
    };
    const send = bulkTransitionSender(post, plan);
    const first = await runBulkTransition(["a", "b", "c"], send);
    const again = await retryFailedTransitions(first, send);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body.rowIds, ["a", "b", "c"]);
    assert.deepEqual(calls[1].body.rowIds, ["b", "c"]);
    assert.equal(calls[1].key, calls[0].key);
    assert.equal(calls[0].key, "bulk-k1");
    assert.equal(calls[1].path, calls[0].path);
    assert.equal(calls[0].path, "/v1/tables/t1/transitions/approve/bulk");
    for (const c of calls) assert.deepEqual([c.body.workflowId, c.body.reason], ["w1", "checked"]);
    // versions are the ones fixed at the first Apply, for the rows each call carries
    assert.deepEqual(calls[0].body.expectedVersions, { a: 3, b: 4, c: 5 });
    assert.deepEqual(calls[1].body.expectedVersions, { b: 4, c: 5 });
    assert.deepEqual(again.fired.map((f) => f.rowId), ["a", "b"]);
    assert.deepEqual(again.failed.map((f) => f.rowId), ["c"]);
  });
  test("no reason and no versions: those fields are absent, not empty", async () => {
    const seen: BulkTransitionRequest[] = [];
    const send = bulkTransitionSender(async (_p, body) => (seen.push(body), { fired: [], failed: [] }), { ...plan, reason: "", versions: new Map() });
    await send(["a"]);
    assert.deepEqual(Object.keys(seen[0]).sort(), ["rowIds", "workflowId"]);
  });
  test("the shared form values go in every call, under the one key; no form, no input", async () => {
    const seen: BulkTransitionRequest[] = [];
    const send = bulkTransitionSender(async (_p, body) => (seen.push(body), { fired: [], failed: [] }), { ...plan, input: { note: "checked", amount: 5 } });
    await send(["a"]);
    await send(["b"]);
    assert.deepEqual(seen.map((b) => b.input), [{ note: "checked", amount: 5 }, { note: "checked", amount: 5 }]);
  });
  test("only an invalid_form answer is a whole-batch form refusal", () => {
    const e = new PlatformHttpError(422, "invalid_form", "Some fields are invalid");
    assert.equal(wholeBatchFormError(e), e);
    assert.equal(wholeBatchFormError(new PlatformHttpError(503, "queue_backpressure", "Busy")), null);
    assert.equal(wholeBatchFormError(new Error("x")), null);
  });
});

describe("[ops-ui] bulk transition: one request, one key", () => {
  test("a double press while the first is running sends exactly one request", async () => {
    const one = singleFlight();
    let sent = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const press = () => one(async () => { sent++; await gate; });
    const a = press();
    const b = press(); // the second press, during the async form check or the request
    release();
    await Promise.all([a, b]);
    assert.equal(sent, 1);
    await press(); // once the first has finished, a new press goes out
    assert.equal(sent, 2);
  });
  test("a run that throws frees the guard", async () => {
    const one = singleFlight();
    await assert.rejects(one(async () => { throw new Error("x"); }));
    assert.equal(await one(async () => 1), 1);
  });
  test("an identical Apply keeps its key; a changed value set gets a fresh one", () => {
    let n = 0;
    const mint = () => `k${++n}`;
    const first = nextBatchKey(null, { input: { a: 1 }, reason: "r" }, mint);
    const same = nextBatchKey(first, { input: { a: 1 }, reason: "r" }, mint);
    const changed = nextBatchKey(same, { input: { a: 2 }, reason: "r" }, mint);
    assert.equal(same.key, first.key);
    assert.notEqual(changed.key, first.key);
    assert.equal(n, 2);
  });
  test("Retry failed rows posts under the key the Apply used", async () => {
    const keys: string[] = [];
    const post = async (_p: string, body: BulkTransitionRequest, o: { idempotencyKey: string }) => (keys.push(o.idempotencyKey), { fired: [], failed: body.rowIds.map((rowId) => ({ rowId, runId: null, code: "row_scope" as const, message: "m" })) });
    const plan = { tableId: "t", transition: "go", workflowId: "w", reason: "", versions: new Map<string, number>(), batchKey: "bulk-1" };
    const send = bulkTransitionSender(post, plan);
    const first = await runBulkTransition(["a", "b"], send);
    await retryFailedTransitions(first, send);
    assert.deepEqual(keys, ["bulk-1", "bulk-1"]);
  });
});
