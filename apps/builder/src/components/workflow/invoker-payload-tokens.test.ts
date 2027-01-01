import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TypeSchema } from "@wb/types";
import { payloadTokens } from "./invoker-payload-tokens.ts";

const text: TypeSchema = { type: "string", "x-wb-type": "text" };
const obj = (properties: Record<string, TypeSchema>): TypeSchema => ({ type: "object", "x-wb-type": "object", properties });
const col = (key: string, over: { deletedAt?: string | null } = {}) => ({ key, deletedAt: over.deletedAt ?? null });

// What the invoke job renders over is `{payload}` (invoke.handler.ts renderMapping(inputMapping, { payload })); the payload of
// a row trigger is { row, rowId, tableId, changedColumns, origin } (row-events.consumer.ts RowInvokePayload).
describe("[builder-ui] payloadTokens (what an initiator's mapping can read)", () => {
  it("a row trigger offers each live column of the table under payload.row, then the id fields", () => {
    for (const kind of ["row_created", "row_updated", "inflow_event"] as const) {
      assert.deepEqual(payloadTokens({ kind, columns: [col("amount"), col("gone", { deletedAt: "2026-01-01" }), col("note")] }), [
        "{{payload.row.amount}}",
        "{{payload.row.note}}",
        "{{payload.rowId}}",
        "{{payload.tableId}}",
        "{{payload.changedColumns}}",
        "{{payload.origin}}",
      ]);
    }
  });
  it("a webhook offers the paths of its declared input schema, objects before their fields, to three levels", () => {
    const inputSchema = obj({ order: obj({ id: text, buyer: obj({ name: text, deep: obj({ x: text }) }) }), total: text });
    assert.deepEqual(payloadTokens({ kind: "webhook", schema: inputSchema }), [
      "{{payload.order}}",
      "{{payload.order.id}}",
      "{{payload.order.buyer}}",
      "{{payload.order.buyer.name}}",
      "{{payload.order.buyer.deep}}",
      "{{payload.total}}",
    ]);
  });
  it("an event initiator offers the paths of its event type's payload schema; none when it declares none", () => {
    assert.deepEqual(payloadTokens({ kind: "event", schema: obj({ ref: text }) }), ["{{payload.ref}}"]);
    assert.deepEqual(payloadTokens({ kind: "event", schema: null }), []);
    assert.deepEqual(payloadTokens({ kind: "webhook", schema: null }), []);
  });
  it("a schedule offers the keys of the payload it sends (the tick's payload is config.payload)", () => {
    assert.deepEqual(payloadTokens({ kind: "schedule", schedulePayload: { region: "eu", limits: { max: 3 }, list: [1, 2] } }), [
      "{{payload.region}}",
      "{{payload.limits}}",
      "{{payload.limits.max}}",
      "{{payload.list}}",
    ]);
    assert.deepEqual(payloadTokens({ kind: "schedule", schedulePayload: undefined }), []);
    assert.deepEqual(payloadTokens({ kind: "schedule", schedulePayload: "text" }), []);
  });
  it("a manual initiator offers nothing (its start does not render a mapping)", () => {
    assert.deepEqual(payloadTokens({ kind: "manual", schema: obj({ a: text }), columns: [col("a")], schedulePayload: { a: 1 } }), []);
  });
  it("skips keys the dotted path reader cannot address (a dot, hyphen, space or empty key)", () => {
    assert.deepEqual(payloadTokens({ kind: "webhook", schema: obj({ "a.b": text, "": text, "a b": text, "a-b": text, ok_1: text }) }), ["{{payload.ok_1}}"]);
    assert.deepEqual(payloadTokens({ kind: "row_created", columns: [col("a.b"), col("fine")] }).slice(0, 1), ["{{payload.row.fine}}"]);
  });
});
