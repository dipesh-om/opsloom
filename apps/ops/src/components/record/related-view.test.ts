import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO, RelatedGroup, RelatedItem, RowDTO } from "@wb/types";
import { changeSummary, historyOf, rowSummary, visibleGroups } from "./related-view.ts";

const col = (key: string, position: number, extra: Partial<ColumnDTO> = {}) => ({ id: `id-${key}`, key, label: key.toUpperCase(), type: "text", position, deletedAt: null, hidden: false, isSystem: false, ...extra }) as unknown as ColumnDTO;
const row = (values: Record<string, unknown>, masked?: string[]) => ({ id: "r1", displayId: "AL-7", values, masked }) as unknown as RowDTO;
const fmt = (_c: ColumnDTO, v: unknown) => String(v);
const g = (key: string, latest: RelatedItem | null): RelatedGroup => ({ group: { kind: "link", key, label: key }, latest });
const item: RelatedItem = { type: "row", tableId: "t", row: row({}) };

describe("[ops-ui] related views (CE-O6)", () => {
  test("visibleGroups drops the outgoing duplicates (LinksPanel owns them) and empty groups", () => {
    const r = { groups: [g("c1", item), g("c1:out", item), g("c2", null)] };
    assert.deepEqual(visibleGroups(r).map((x) => x.group.key), ["c1"]);
    assert.deepEqual(visibleGroups(undefined), []);
  });

  test("visibleGroups keeps a step group with no run (the card says so), but not an empty link group", () => {
    const step: RelatedGroup = { group: { kind: "step", key: "s1", label: "Status" }, latest: null };
    assert.deepEqual(visibleGroups({ groups: [step, g("c2", null)] }).map((x) => x.group.key), ["s1"]);
  });

  test("hideEmpty (narrow screens) also drops a step group with no run yet", () => {
    const step: RelatedGroup = { group: { kind: "step", key: "s1", label: "Status" }, latest: null };
    assert.deepEqual(visibleGroups({ groups: [step, g("c1", item)] }, { hideEmpty: true }).map((x) => x.group.key), ["c1"]);
    assert.deepEqual(visibleGroups({ groups: [step, g("c1", item)] }).map((x) => x.group.key), ["s1", "c1"]);
  });

  test("rowSummary shows the first filled, visible, non-system columns in position order, up to the limit", () => {
    const cols = [col("c", 3), col("a", 1), col("hid", 2, { hidden: true }), col("sys", 0, { isSystem: true }), col("e", 4), col("b", 5), col("z", 6), col("y", 7)];
    const s = rowSummary(row({ a: "1", c: "3", hid: "x", sys: "s", e: "", b: "5", z: "6", y: "7" }), cols, fmt, 3);
    assert.equal(s.title, "AL-7");
    assert.deepEqual(s.fields.map((f) => [f.label, f.text]), [["A", "1"], ["C", "3"], ["B", "5"]]);
  });

  test("a masked value is flagged and keeps the server's rendering; a column absent from values is skipped", () => {
    const s = rowSummary(row({ a: "••••" }, ["a"]), [col("a", 1), col("b", 2)], fmt);
    assert.deepEqual(s.fields, [{ label: "A", text: "••••", masked: true }]);
  });

  test("changeSummary names the column, formats both sides and survives a stored form the formatter cannot read", () => {
    const c = col("hub", 1);
    const ok = changeSummary({ type: "change", at: "2026-10-01T10:00:00Z", origin: "ui", actorId: "u1", from: "A", to: "B" }, c, fmt);
    assert.deepEqual([ok.from, ok.to], ["A", "B"]);
    const boom = changeSummary({ type: "change", at: "x", origin: "ui", actorId: null, from: null, to: "id-1" }, c, () => { throw new Error("bad"); });
    assert.deepEqual([boom.from, boom.to], ["(empty)", "id-1"]);
    const obj = changeSummary({ type: "change", at: "x", origin: "ui", actorId: null, from: { id: "r1" }, to: "B" }, undefined, fmt);
    assert.equal(obj.from, '{"id":"r1"}'); // never "[object Object]"
  });

  test("historyOf concatenates pages in order, skipping empty ones", () => {
    const a: RelatedItem = { type: "row", tableId: "t", row: row({ a: 1 }) };
    const b: RelatedItem = { type: "row", tableId: "t", row: row({ a: 2 }) };
    const pages = [{ groups: [{ ...g("c1", null), history: [a] }] }, { groups: [{ ...g("c1", null), history: [b] }] }, { groups: [] }];
    assert.deepEqual(historyOf(pages, "c1"), [a, b]);
  });
});
