import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EmitterInputSchema, InvokerInputSchema, type InvokerDTO, type InvokerKind, type InvokerMode } from "@wb/types";
import { emitterInputFrom } from "./emitter-form.ts";
import { defaultDraft, draftOfInvoker, invokerInputFrom, jsonObjectFrom, KINDS, MODES_BY_KIND, needsTable, webhookUrlOf, withKind, type InvokerDraft } from "./invoker-form.ts";

/** A complete, valid draft of `kind` in `mode`, with whatever that combination needs. */
function draft(kind: InvokerKind, mode: InvokerMode, over: Partial<InvokerDraft> = {}): InvokerDraft {
  return {
    kind,
    mode,
    ...(kind === "schedule" ? { cron: "0 9 * * 1-5" } : {}),
    ...(kind === "event" ? { eventType: "vendor.onboarded" } : {}),
    ...(mode === "signal" ? { signalTransitionKey: "approve", correlationPath: "$.order_id" } : {}),
    ...over,
  };
}

const validCreateRow = { emitOn: "run_completed" as const, target: "create_row" as const, config: { table: "lines", mapping: { sku: "{{payload.sku}}" } } };

describe("[builder-ui] initiator and emitter forms", () => {
  test("every kind × mode the spec allows builds a schema-valid InvokerInput", () => {
    const listed = [
      draft("manual", "start"),
      draft("webhook", "signal"),
      draft("schedule", "start"),
      draft("event", "start"),
      draft("row_created", "start", { tableId: "t" }),
      draft("row_updated", "start", { tableId: "t", columns: ["amount"] }),
      draft("inflow_event", "create_row_and_start", { tableId: "t" }),
    ];
    for (const d of listed) {
      const r = invokerInputFrom(d);
      assert.ok(r.ok, `${d.kind}/${d.mode}: ${r.ok ? "" : JSON.stringify(r.errors)}`);
      assert.ok(InvokerInputSchema.safeParse(r.value).success, d.kind);
    }
    // and all of the matrix, given a table
    for (const kind of KINDS) for (const mode of MODES_BY_KIND[kind]) {
      const r = invokerInputFrom(draft(kind, mode, { tableId: "t" }));
      assert.ok(r.ok && InvokerInputSchema.safeParse(r.value).success, `${kind}/${mode}`);
    }
  });

  test("a mode the kind does not offer is refused", () => {
    const r = invokerInputFrom(draft("schedule", "signal"));
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.errors.mode);
    assert.equal(invokerInputFrom(draft("manual", "create_row_and_start", { tableId: "t" })).ok, false);
  });

  test("row triggers need a table; signal needs a transition key and a correlation path; schedule needs a valid cron", () => {
    assert.equal(invokerInputFrom(draft("row_created", "start")).ok, false);
    assert.equal(invokerInputFrom(draft("inflow_event", "create_row_and_start")).ok, false);
    assert.equal(invokerInputFrom(draft("webhook", "start", { tableId: "t" }) satisfies InvokerDraft).ok, true);
    assert.equal(invokerInputFrom(draft("webhook", "create_row_and_start")).ok, false);
    assert.equal(invokerInputFrom({ ...draft("webhook", "signal"), signalTransitionKey: undefined }).ok, false);
    assert.equal(invokerInputFrom({ ...draft("webhook", "signal"), signalTransitionKey: "  " }).ok, false);
    assert.equal(invokerInputFrom({ ...draft("webhook", "signal"), correlationPath: "" }).ok, false);
    assert.equal(invokerInputFrom({ ...draft("schedule", "start"), cron: "61 * * * *" }).ok, false);
    assert.equal(invokerInputFrom({ ...draft("schedule", "start"), cron: "" }).ok, false);
    assert.equal(invokerInputFrom({ ...draft("event", "start"), eventType: "" }).ok, false);
  });

  test("the config carries only what the kind uses, and the mode's own fields", () => {
    const row = invokerInputFrom(draft("row_updated", "start", { tableId: "t", columns: ["amount", "amount", "region"], cron: "junk", eventType: "junk" }));
    assert.ok(row.ok);
    assert.deepEqual(row.value.config, { columns: ["amount", "region"] });
    assert.equal(row.value.tableId, "t");
    assert.equal(row.value.signalTransitionKey, null);
    const any = invokerInputFrom(draft("row_updated", "start", { tableId: "t", columns: [] }));
    assert.ok(any.ok);
    assert.deepEqual(any.value.config, {});
    const sig = invokerInputFrom(draft("event", "signal"));
    assert.ok(sig.ok);
    assert.deepEqual(sig.value.config, { eventType: "vendor.onboarded", correlationPath: "$.order_id" });
    assert.equal(sig.value.signalTransitionKey, "approve");
    const inflow = invokerInputFrom(draft("inflow_event", "create_row_and_start", { tableId: "t", syncId: "s1", ops: ["inserted"] }));
    assert.ok(inflow.ok);
    assert.deepEqual(inflow.value.config, { syncId: "s1", ops: ["inserted"] });
  });

  test("config keys the form does not edit survive an edit, with their types", () => {
    const dto: InvokerDTO = {
      id: "i1", workflowId: "w", hasSecret: true, webhookUrl: null, createdAt: "", kind: "schedule", mode: "start", tableId: null, enabled: false,
      config: { cron: "*/5 * * * *", payload: { n: 1, flag: true, nested: { a: [1, 2] } } },
      inputMapping: { amount: "$.payload.n", count: 3 },
    };
    const d = draftOfInvoker(dto);
    assert.equal(d.cron, "*/5 * * * *");
    const r = invokerInputFrom({ ...d, cron: "0 * * * *" });
    assert.ok(r.ok);
    assert.deepEqual(r.value.config, { cron: "0 * * * *", payload: { n: 1, flag: true, nested: { a: [1, 2] } } });
    assert.deepEqual(r.value.inputMapping, { amount: "$.payload.n", count: 3 });
    assert.equal(r.value.enabled, false);
  });

  test("an unedited saved initiator round-trips to an equal input", () => {
    const dto: InvokerDTO = {
      id: "i2", workflowId: "w", hasSecret: false, webhookUrl: null, createdAt: "", kind: "row_updated", mode: "start", tableId: "t", enabled: true,
      config: { columns: ["amount"], condition: { "==": [{ var: "row.region" }, "south"] } },
    };
    const r = invokerInputFrom(draftOfInvoker(dto));
    assert.ok(r.ok);
    assert.deepEqual(r.value.config, dto.config);
    assert.equal(r.value.tableId, "t");
  });

  test("an input mapping with an unnamed field is refused; an empty one is fine", () => {
    assert.equal(invokerInputFrom(draft("webhook", "start", { inputMapping: { "": "x" } })).ok, false);
    assert.equal(invokerInputFrom(draft("webhook", "start", { inputMapping: {} })).ok, true);
  });

  test("defaults and kind switching", () => {
    assert.equal(defaultDraft("inflow_event").mode, "start");
    assert.equal(defaultDraft("webhook").mode, "start");
    assert.equal(defaultDraft("webhook", "$.order_id").correlationPath, "$.order_id");
    const sw = withKind(draft("webhook", "signal", { tableId: "t" }), "schedule");
    assert.equal(sw.mode, "start");
    assert.equal(sw.signalTransitionKey ?? null, null);
    assert.equal(sw.tableId, "t");
    assert.equal(withKind(draft("webhook", "signal"), "event").mode, "signal");
    assert.equal(needsTable("row_created", "start"), true);
    assert.equal(needsTable("manual", "start"), false);
    assert.equal(needsTable("webhook", "create_row_and_start"), true);
  });

  test("the webhook URL is the server's, else built from the platform URL", () => {
    assert.equal(webhookUrlOf({ id: "a", webhookUrl: "https://x/v1/invokers/a/webhook" }, undefined), "https://x/v1/invokers/a/webhook");
    assert.equal(webhookUrlOf({ id: "a", webhookUrl: null }, "http://h:1/"), "http://h:1/v1/invokers/a/webhook");
    assert.equal(webhookUrlOf({ id: "a", webhookUrl: null }, undefined), null);
  });

  test("JSON object text: blank is {}, arrays and scalars are refused", () => {
    assert.deepEqual(jsonObjectFrom(""), { ok: true, value: {} });
    assert.deepEqual(jsonObjectFrom('{"a": 1}'), { ok: true, value: { a: 1 } });
    for (const t of ["[1]", "3", "null", "{oops"]) assert.equal(jsonObjectFrom(t).ok, false, t);
  });

  test("tableId is sent only where the kind and mode use it", () => {
    const w = invokerInputFrom(draft("webhook", "start", { tableId: "t" }));
    assert.ok(w.ok);
    assert.equal(w.value.tableId, null);
    for (const d of [draft("manual", "start", { tableId: "t" }), draft("schedule", "start", { tableId: "t" }), draft("event", "start", { tableId: "t" }), draft("webhook", "signal", { tableId: "t" })]) {
      const r = invokerInputFrom(d);
      assert.ok(r.ok);
      assert.equal(r.value.tableId, null, `${d.kind}/${d.mode}`);
    }
    const row = invokerInputFrom(draft("row_created", "start", { tableId: "t" }));
    assert.ok(row.ok);
    assert.equal(row.value.tableId, "t");
  });

  test("create_row_and_start needs a workflow bound to a table, and only that table", () => {
    const d = draft("webhook", "create_row_and_start", { tableId: "t" });
    assert.equal(invokerInputFrom(d, { boundTableId: null }).ok, false);
    assert.equal(invokerInputFrom(d, { boundTableId: "other" }).ok, false);
    const ok = invokerInputFrom(d, { boundTableId: "t" });
    assert.ok(ok.ok);
    assert.equal(ok.value.tableId, "t");
    // row triggers may name any table
    assert.equal(invokerInputFrom(draft("row_created", "start", { tableId: "x" }), { boundTableId: null }).ok, true);
  });

  test("create_row_and_start: the mapping is the row's values and config.input is the run input; signal sends no mapping", () => {
    const r = invokerInputFrom(draft("webhook", "create_row_and_start", { tableId: "t", inputMapping: { sku: "{{payload.sku}}" }, runInput: { order: "{{payload.id}}" } }));
    assert.ok(r.ok);
    assert.deepEqual(r.value.inputMapping, { sku: "{{payload.sku}}" });
    assert.deepEqual(r.value.config, { input: { order: "{{payload.id}}" } });
    const back = draftOfInvoker({ ...r.value, tableId: "t" });
    assert.deepEqual(back.runInput, { order: "{{payload.id}}" });
    assert.deepEqual(back.extra, {});
    const start = invokerInputFrom(draft("webhook", "start", { runInput: { a: "b" }, inputMapping: { x: "y" } }));
    assert.ok(start.ok);
    assert.deepEqual(start.value.config, {}, "config.input belongs to create_row_and_start only");
    const sig = invokerInputFrom(draft("webhook", "signal", { inputMapping: { hidden: "x" } }));
    assert.ok(sig.ok);
    assert.deepEqual(sig.value.inputMapping, {});
  });

  test("inflow_event starts a run by default", () => {
    assert.equal(defaultDraft("inflow_event").mode, "start");
  });

  test("create_row and update_row emitters need a table and a mapping", () => {
    assert.equal(emitterInputFrom({ emitOn: "state_enter", target: "create_row", config: {} }).ok, false);
    const ok = emitterInputFrom(validCreateRow);
    assert.ok(ok.ok);
    assert.ok(EmitterInputSchema.safeParse(ok.value).success);
    assert.equal(emitterInputFrom({ ...validCreateRow, config: { table: "lines", mapping: {} } }).ok, false);
    assert.equal(emitterInputFrom({ ...validCreateRow, config: { mapping: { sku: "x" } } }).ok, false);
    assert.equal(emitterInputFrom({ emitOn: "run_completed", target: "update_row", config: { table: "lines", mapping: { sku: "x" } } }).ok, false, "update_row also needs a row reference");
  });
});
