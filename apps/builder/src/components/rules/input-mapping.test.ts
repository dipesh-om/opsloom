import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuleInputDecl } from "@wb/types";
import { asOfColumns, bindingDraftOf, bindingRows, checkDraftOf, checkIndexOf, emptyCheck, rowChecksFrom, bindingFrom, emptyBinding, formulaVars, mappingBlocks, mappingRows, mappingToStore, typeText, type MappingColumn } from "./input-mapping.ts";

const columns: MappingColumn[] = [
  { key: "km", label: "Km", type: "number" },
  { key: "tip", label: "Tip", type: "text" },
  { key: "day", label: "Day", type: "date" },
  { key: "amount", label: "Amount", type: "currency" },
  { key: "created_at", label: "Created", type: "created_at" },
];
const inputs: Record<string, RuleInputDecl> = {
  km: { type: "number", required: true },
  tip: { type: "number", required: false },
  base_km: { type: "number", required: true },
  bonus: { type: "number", required: false, default: 0 },
};

describe("[rules] input mapping", () => {
  test("auto-maps same-name columns and flags a type mismatch", () => {
    const rows = mappingRows(inputs, columns, {});
    const by = Object.fromEntries(rows.map((r) => [r.input, r]));
    assert.deepEqual(by.km.source, { column: "km" });
    assert.equal(by.km.auto, true);
    assert.equal(by.km.status, "ok");
    assert.deepEqual(by.tip.source, { column: "tip" });
    assert.equal(by.tip.status, "mismatch");
    assert.match(by.tip.hint ?? "", /takes number/);
    assert.match(by.tip.hint ?? "", /text/);
    assert.equal(by.base_km.source, null);
    assert.equal(by.base_km.status, "missing");
    assert.equal(by.bonus.status, "unmapped");
  });

  test("an explicit mapping wins over the same-name column; a column not shown is not visible, not unknown", () => {
    const rows = mappingRows(inputs, columns, { km: { column: "amount" }, tip: { const: 5 }, base_km: { column: "gone" } });
    const by = Object.fromEntries(rows.map((r) => [r.input, r]));
    assert.equal(by.km.auto, false);
    assert.equal(by.km.status, "mismatch"); // currency is not number
    assert.equal(by.tip.status, "ok");
    assert.equal(by.base_km.status, "not_visible");
    assert.match(by.base_km.hint ?? "", /can't see/);
  });

  test("a mapping to a column the editor can't see is kept and does not block the save", () => {
    // `salary` is hidden from this editor: the table it was given leaves it out
    const decls: Record<string, RuleInputDecl> = { km: inputs.km, pay: { type: "number", required: true } };
    const rule = { ...emptyBinding(), rule: "fuel", mapping: { pay: { column: "salary" } } };
    const rows = bindingRows(rule, decls, columns);
    assert.equal(rows.find((r) => r.input === "pay")?.status, "not_visible");
    assert.equal(mappingBlocks(rows), false);
    assert.deepEqual(bindingFrom(rule, decls, columns), { ok: true, value: { rule: "fuel", pin: null, inputs: { pay: { column: "salary" } } } });
    const formula = bindingDraftOf({ expression: { "*": [{ var: "salary" }, 2] }, pin: null, inputs: { salary: { column: "salary" } } });
    const f = bindingFrom(formula, null, columns);
    assert.ok(f.ok);
    assert.deepEqual(f.value.inputs, { salary: { column: "salary" } });
  });

  test("a rule's required input with no column of its name shown may read a hidden one: not visible, not missing", () => {
    const rows = bindingRows({ ...emptyBinding(), rule: "fuel" }, { salary: { type: "number", required: true } }, columns);
    assert.equal(rows[0].status, "not_visible");
    assert.equal(rows[0].source, null);
    assert.equal(mappingBlocks(rows), false);
    // a formula stores every source, so a name it reads with no column is still missing
    assert.equal(bindingRows({ ...emptyBinding(), mode: "formula", formula: "salary * 2" }, null, columns)[0].status, "missing");
  });

  test("what is stored: a rule keeps only explicit entries, a formula keeps every mapped one", () => {
    const rows = mappingRows(inputs, columns, { tip: { const: 5 } });
    assert.deepEqual(mappingToStore(rows, "rule"), { tip: { const: 5 } });
    assert.deepEqual(mappingToStore(rows, "formula"), { km: { column: "km" }, tip: { const: 5 } });
  });

  test("formula vars skip list bodies and as_of", () => {
    const expr = { "+": [{ var: "km" }, { var: "trip.tip" }, { var: "as_of" }, { map: [{ var: "items" }, { var: "price" }] }] };
    assert.deepEqual(formulaVars(expr), ["km", "trip", "items"]);
  });

  test("asOf columns are dates and datetimes; type text", () => {
    assert.deepEqual(asOfColumns(columns).map((c) => c.key), ["day", "created_at"]);
    assert.equal(typeText({ list: "text" }), "list of text");
    assert.equal(typeText("any"), "any");
  });

  test("a binding: a rule needs a key and a clean mapping, a formula parses and maps what it reads", () => {
    assert.deepEqual(bindingFrom(emptyBinding(), null, columns), { ok: false, errors: { rule: "Pick a rule" } });
    const rule = { ...emptyBinding(), rule: "fuel", pin: 2, mapping: { base_km: { const: 15 } } };
    assert.deepEqual(bindingFrom(rule, { km: inputs.km, base_km: inputs.base_km }, columns), { ok: true, value: { rule: "fuel", pin: 2, inputs: { base_km: { const: 15 } } } });
    const bad = bindingFrom({ ...rule, mapping: {} }, inputs, columns);
    assert.equal(bad.ok, false);
    const formula = { ...emptyBinding(), mode: "formula" as const, formula: "(km + 15) * 5" };
    const r = bindingFrom(formula, null, columns);
    assert.ok(r.ok);
    assert.deepEqual(r.value.inputs, { km: { column: "km" } });
    assert.equal(r.value.rule, undefined);
    assert.equal(bindingFrom({ ...formula, formula: "(km +" }, null, columns).ok, false);
    assert.equal(bindingFrom({ ...formula, formula: "nope_col + 1" }, null, columns).ok, false); // a name with no column
  });

  test("a stored formula comes back unchanged when its text is not edited", () => {
    const expr = { "*": [{ "+": [{ var: "km" }, 15] }, 5] };
    const d = bindingDraftOf({ expression: expr, pin: null, inputs: { km: { column: "km" } } });
    assert.equal(d.mode, "formula");
    const r = bindingFrom(d, null, columns);
    assert.ok(r.ok);
    assert.equal(r.value.expression, expr);
  });

  test("row checks: drafts round-trip, keys are checked and unique, problems map to a check", () => {
    const stored = { key: "km_positive", label: "Km positive", expression: { ">": [{ var: "km" }, 0] }, inputs: { km: { column: "km" } }, severity: "block" as const, message: "Km must be positive", columns: ["km"] };
    const r = rowChecksFrom([checkDraftOf(stored)], columns);
    assert.deepEqual(r, { ok: true, value: [stored] });
    const ruled = rowChecksFrom([{ ...emptyCheck(), key: "ok_rule", label: "L", message: "M", columns: ["gone"], binding: { ...emptyCheck().binding, rule: "fuel" } }], columns);
    // `gone` is not among the columns shown: a hidden column the editor can't see, kept as it is
    assert.deepEqual(ruled, { ok: true, value: [{ key: "ok_rule", label: "L", rule: "fuel", pin: null, severity: "block", message: "M", columns: ["gone"] }] });
    const bad = rowChecksFrom([checkDraftOf(stored), { ...checkDraftOf(stored), message: " " }, { ...emptyCheck(), key: "X" }], columns);
    assert.ok(!bad.ok);
    assert.deepEqual(Object.keys(bad.errors[1]).sort(), ["key", "message"]);
    assert.ok(bad.errors[2].key && bad.errors[2].label && bad.errors[2].rule);
    assert.equal(checkIndexOf("/checks/2/inputs/km"), 2);
    assert.equal(checkIndexOf("/checks/0"), 0);
    assert.equal(checkIndexOf("/calc"), null);
  });
});
