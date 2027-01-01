import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CommitEffect } from "@wb/types";
import { forEachLine } from "../effects-form.ts";

const ctx = {
  transforms: [{ key: "plan", label: "plan", outputSchema: { type: "object", "x-wb-type": "object", properties: { old_rows: { type: "array", "x-wb-type": "list", title: "old rows", items: { type: "object", "x-wb-type": "object", properties: {} } } } } as never }],
  tableName: (id: string) => (id === "t_lines" ? "Order lines" : undefined),
  transitionName: (tableId: string, key: string) => (tableId === "t_rows" && key === "replace_system" ? "Replace (system)" : undefined),
};
const fe = (effect: CommitEffect["effect"], max = 200): CommitEffect => ({ key: "k", kind: "for_each", table: "", over: "transforms.plan.old_rows", as: "item", max, onItemFailure: "abort", effect });

describe("[builder-ui] What changes: for_each line", () => {
  test("a fired transition per item", () => {
    const line = forEachLine(fe({ key: "k_item", kind: "fire_transition", table: "t_rows", target: { id: "{{item.id}}" }, transitionKey: "replace_system" }), ctx);
    assert.equal(line, "For each item of plan → old rows (up to 200): run Replace (system) on the item's row");
  });
  test("a created row per item", () => {
    const line = forEachLine(fe({ key: "k_item", kind: "create_row", table: "t_lines", values: { a: "x" } }), ctx);
    assert.equal(line, "For each item of plan → old rows (up to 200): create a row in Order lines");
  });
  test("falls back to the stored path, key and the default cap", () => {
    const e: CommitEffect = { key: "k", kind: "for_each", table: "", over: "transforms.zz.things.list", effect: { key: "k_item", kind: "fire_transition", table: "t_rows", transitionKey: "go" } };
    assert.equal(forEachLine(e, ctx), "For each item of zz → things.list (up to 100): run go on the item's row");
  });
});
