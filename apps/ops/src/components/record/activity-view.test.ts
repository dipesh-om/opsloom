import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ActivityItem, ColumnDTO } from "@wb/types";
import { formatCurrency } from "@wb/core/format";
import { changeLines, headline, lineOne } from "./activity-view.ts";

const col = (o: Partial<ColumnDTO> & Pick<ColumnDTO, "key" | "label" | "type">): ColumnDTO => ({ id: `id-${o.key}`, options: {}, ...o }) as ColumnDTO;
const principal = col({ key: "principal", label: "Outstanding principal", type: "currency", options: { currency: "INR", precision: 2 } });
const columns = [principal, col({ key: "note", label: "Note", type: "text" })];
// what plainText does for these types (the real one lives in a .tsx the node runner cannot load)
const format = (c: ColumnDTO, v: unknown) => (c.type === "currency" ? formatCurrency(Number(v), c.options.currency, c.options.precision) : String(v));

const item = (kind: ActivityItem["kind"], data: Record<string, unknown> = {}, actorName: string | null = "Tara Menon"): ActivityItem => ({ id: "a1", kind, at: "2026-12-04T09:52:00.000Z", actorId: "u1", actorName, data });
const ctx = { label: (k: string) => columns.find((c) => c.key === k)?.label ?? k, nameOf: (id: string) => (id === "u2" ? "Ravi" : "Someone") };
const TIME = "4 Dec 2026, 15:22";
const line = (it: ActivityItem) => lineOne(headline(it, ctx), TIME);

describe("[ops-ui] activity entries: one simple shape", () => {
  test("an edit reads 'X updated at <time>': no field names on line 1, no (workflow)", () => {
    assert.equal(line(item("edit", { changes: [{ column: "principal", old: 1, new: 2 }] })), `Tara Menon updated at ${TIME}`);
    assert.equal(line(item("workflow_write", { changes: [{ column: "principal", old: 1, new: 2 }] })), `Tara Menon updated at ${TIME}`);
  });
  test("a transition has no raw step key", () => {
    assert.equal(line(item("transition", { from: "Draft", to: "Pending", transitionKey: "submit" })), `Tara Menon moved from Draft to Pending at ${TIME}`);
    assert.equal(line(item("transition", { to: "Draft", transitionKey: "start" })), `Tara Menon moved to Draft at ${TIME}`);
  });
  test("every kind's line 1 ends with 'at <time>'", () => {
    const all: ActivityItem[] = [
      item("created"),
      item("edit", { changes: [] }),
      item("inflow", { syncName: "Nightly", changes: [] }, null),
      item("workflow_write", { changes: [] }),
      item("transition", { from: "A", to: "B" }),
      item("assignment", { added: ["u2"], statusColumnKey: "principal" }),
      item("comment", { body: "hi", editedAt: "x" }),
      item("note", { body: "n" }),
      item("attachment", { name: "file.pdf", attachmentId: "x" }),
      item("integration", { connectorKey: "sms", operationKey: "send", ok: true }),
      item("integration", { connectorKey: "sms", operationKey: "send", ok: false, statusCode: 502 }),
    ];
    for (const it of all) assert.ok(line(it).endsWith(` at ${TIME}`), line(it));
  });
  test("the other kinds read as before, with ' at <time>' added", () => {
    assert.equal(line(item("created")), `Tara Menon created this record at ${TIME}`);
    assert.equal(line(item("inflow", { syncName: "Nightly" }, null)), `Import synced from Nightly at ${TIME}`);
    assert.equal(line(item("assignment", { added: ["u2"], statusColumnKey: "principal" })), `Tara Menon assigned Ravi on Outstanding principal at ${TIME}`);
    assert.equal(line(item("comment", { body: "hi", editedAt: "x" })), `Tara Menon commented (edited) at ${TIME}`);
    assert.equal(line(item("attachment", { name: "file.pdf" })), `Tara Menon attached file.pdf at ${TIME}`);
    assert.equal(line(item("integration", { connectorKey: "sms", operationKey: "send", ok: true }, null)), `System called sms.send successfully at ${TIME}`);
  });
});

describe("[ops-ui] activity change lines", () => {
  test("a currency column change is formatted the way the record shows it (en-IN, 2 decimals)", () => {
    const [l] = changeLines([{ column: "principal", old: 53846931.1, new: 53157777.13 }], columns, format);
    assert.deepEqual(l, { label: "Outstanding principal", from: "₹5,38,46,931.10", to: "₹5,31,57,777.13" });
  });
  test("empty values read 'empty'", () => {
    const [a, b] = changeLines([{ column: "note", new: "x" }, { column: "note", old: "x", new: null }], columns, format);
    assert.equal(a!.from, "empty");
    assert.equal(b!.to, "empty");
  });
  test("a column the reader has no definition for (hidden, deleted) falls back to the plain value and never throws", () => {
    const [l] = changeLines([{ column: "gone", old: ["a", "b"], new: { title: "T" } }], columns, format);
    assert.deepEqual(l, { label: "gone", from: "a, b", to: "T" });
    const [m] = changeLines([{ column: "principal", old: "••••", new: "••••" }], columns, () => { throw new Error("bad"); });
    assert.equal(m!.to, "••••");
  });
  test("one line per changed field, long values clipped", () => {
    const lines = changeLines([{ column: "note", new: "x".repeat(200) }, { column: "principal", new: 1 }], columns, format);
    assert.equal(lines.length, 2);
    assert.ok(lines[0]!.to.length <= 80 && lines[0]!.to.endsWith("…"));
  });
  test("a checkbox reads Yes and No like the Details panel, and false is not empty", () => {
    const done = col({ key: "done", label: "Done", type: "checkbox" });
    const [l] = changeLines([{ column: "done", old: true, new: false }], [done], () => "true-or-false");
    assert.deepEqual(l, { label: "Done", from: "Yes", to: "No" });
    const [m] = changeLines([{ column: "done", old: null, new: true }], [done], () => "x");
    assert.deepEqual(m, { label: "Done", from: "No", to: "Yes" }); // never set reads No, as in Details
  });
});
