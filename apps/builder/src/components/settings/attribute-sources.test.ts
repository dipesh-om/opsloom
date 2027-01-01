import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AttributeDefinitionDTO } from "@wb/types";
import { CLEAR_ITEM_VALUE, HIDDEN_NAME, NO_NAME, UNKNOWN_NAME, UNKNOWN_LABEL, attributeLabelsFor, filterPickerRows, labelsFromQuery, nextSelection, pickerItemValue, idsOfValue, labelColumnChoices, labelOfId, rowLabelMap, sourcedIdsByTable } from "./attribute-sources.ts";
import { DEFS_LOADING, DEFS_UNAVAILABLE, attributeProblem, attributeSearchText, displayAttribute, attributesPatch, buildAttributes, formatAttribute } from "./attribute-values.ts";

const T1 = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GONE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const hub = (type: "select" | "multi_select"): AttributeDefinitionDTO => ({ key: "hubs", label: "Hubs", type, options: null, source: { table: T1, labelColumn: "name" }, position: 0 });
const labels = rowLabelMap(
  [
    { id: A, values: { name: "Bengaluru" } },
    { id: B, values: { name: "  " } },
    { id: GONE, values: { name: "Old" }, archivedAt: "2026-01-01" },
  ],
  "name",
);

describe("[builder-ui] table-sourced attributes", () => {
  test("label columns are the live text-like columns", () => {
    const col = (key: string, type: string, deletedAt: string | null = null, position = 0) => ({ key, label: key, type, deletedAt, position }) as never;
    assert.deepEqual(labelColumnChoices([col("n", "number"), col("b", "text", null, 2), col("a", "single_select", null, 1), col("x", "text", "2026-01-01"), col("m", "link")]).map((c) => c.key), ["a", "b"]);
  });

  test("rowLabelMap skips archived rows and names blank labels", () => {
    assert.equal(labels.get(A), "Bengaluru");
    assert.equal(labels.get(B), "(no name)");
    assert.equal(labels.has(GONE), false);
  });

  test("an unresolved id shows the unknown text, with the id only as the title", () => {
    assert.deepEqual(labelOfId(labels, GONE), { text: UNKNOWN_LABEL, title: GONE, known: false });
    assert.deepEqual(labelOfId(labels, A), { text: "Bengaluru", title: A, known: true });
  });

  test("idsOfValue reads a string or a list", () => {
    assert.deepEqual(idsOfValue(A), [A]);
    assert.deepEqual(idsOfValue([A, 3, B]), [A, B]);
    assert.deepEqual(idsOfValue(undefined), []);
  });

  test("formatAttribute never prints the id", () => {
    assert.equal(formatAttribute(hub("select"), A, labels), "Bengaluru");
    assert.equal(formatAttribute(hub("multi_select"), [A, GONE], labels), `Bengaluru, ${UNKNOWN_LABEL}`);
    assert.equal(formatAttribute(hub("select"), A), "...");
    assert.ok(!formatAttribute(hub("select"), GONE, labels).includes(GONE));
  });

  test("values are row ids: uuid strings only; build and patch pass them through", () => {
    assert.equal(attributeProblem(hub("select"), A), null);
    assert.match(attributeProblem(hub("select"), "blr") ?? "", /record/i);
    assert.equal(attributeProblem(hub("multi_select"), [A, B]), null);
    assert.match(attributeProblem(hub("multi_select"), [A, "x"]) ?? "", /record/i);
    assert.deepEqual(buildAttributes([hub("multi_select")], { hubs: [A] }), { hubs: [A] });
    assert.deepEqual(attributesPatch([hub("select")], {}, {}, { hubs: B }), { hubs: B });
  });

  test("sourcedIdsByTable groups ids per source table and skips fixed attributes", () => {
    const fixed: AttributeDefinitionDTO = { key: "f", label: "F", type: "select", options: [{ value: "a", label: "A" }], source: null, position: 1 };
    const m = sourcedIdsByTable([hub("multi_select"), fixed], [{ hubs: [A], f: "a" }, { hubs: [A, B] }]);
    assert.equal(m.size, 1);
    assert.deepEqual([...[...m.values()][0]!.ids].sort(), [A, B]);
  });

  test("the picker filters by label, case-insensitively, and never searches ids", () => {
    const l = new Map([[A, "Bengaluru"], [B, "Delhi"]]);
    assert.deepEqual(filterPickerRows(l, "ben").map((r) => r.id), [A]);
    assert.deepEqual(filterPickerRows(l, "").map((r) => r.label), ["Bengaluru", "Delhi"]);
    assert.deepEqual(filterPickerRows(l, "aaaa"), []);
  });

  test("a single_select name is shown through the column choices; an unmatched key is an unknown name", () => {
    const col = { type: "single_select", choices: [{ value: "blr", label: "Bengaluru" }] };
    const m = rowLabelMap([{ id: A, values: { name: "blr" } }, { id: B, values: { name: "zzz" } }], "name", col);
    assert.equal(m.get(A), "Bengaluru");
    assert.equal(m.get(B), UNKNOWN_NAME);
    assert.ok(![...m.values()].includes("zzz"));
  });

  test("a hidden name column (key absent) is not '(no name)'", () => {
    const m = rowLabelMap([{ id: A, values: {} }, { id: B, values: { name: null } }, { id: GONE, values: { name: "" } }], "name");
    assert.equal(m.get(A), HIDDEN_NAME);
    assert.equal(m.get(B), NO_NAME);
    assert.equal(m.get(GONE), NO_NAME);
  });

  test("picker: ids are the item values, the clear value cannot equal an id or label, duplicate labels select the right id", () => {
    assert.equal(pickerItemValue(B), B);
    assert.ok(CLEAR_ITEM_VALUE.includes("\u0000"));
    const dup = rowLabelMap([{ id: A, values: { name: "Hub" } }, { id: B, values: { name: "Hub" } }], "name");
    const items = filterPickerRows(dup, "");
    assert.equal(new Set(items.map((i) => pickerItemValue(i.id))).size, 2);
    assert.equal(nextSelection([], items[1]!.id, false), items[1]!.id);
    assert.equal(nextSelection([A], A, false), undefined);
    assert.deepEqual(nextSelection([A], B, true), [A, B]);
    assert.equal(nextSelection([A], A, true), undefined);
  });

  test("labelsFromQuery: loading -> undefined, error -> empty map, data -> labels", () => {
    assert.equal(labelsFromQuery({ isError: false }), undefined);
    const empty = labelsFromQuery({ isError: true });
    assert.ok(empty instanceof Map && empty.size === 0);
    assert.equal(labelsFromQuery({ isError: false, data: { labels } }), labels);
    assert.equal(labelOfId(empty, A).text, UNKNOWN_LABEL);
  });

  test("attributeLabelsFor: loading, failed, resolved, and nothing-to-resolve (empty map, not loading)", () => {
    const d = hub("select");
    const k = `${T1}\u0000name`;
    assert.equal(attributeLabelsFor([d], [{ k, result: { isError: false } }])["hubs"], undefined);
    assert.equal(attributeLabelsFor([d], [{ k, result: { isError: true } }])["hubs"]?.size, 0);
    assert.equal(attributeLabelsFor([d], [{ k, result: { isError: false, data: { labels } } }])["hubs"], labels);
    assert.equal(attributeLabelsFor([d], [])["hubs"]?.size, 0);
  });

  test("chips: never print a raw value while definitions are loading or failed", () => {
    assert.equal(displayAttribute(undefined, false, "hubs", A), DEFS_LOADING);
    assert.equal(displayAttribute(undefined, true, "hubs", [A, B]), DEFS_UNAVAILABLE);
    assert.equal(displayAttribute(undefined, false, "plain", "x"), DEFS_LOADING);
    assert.equal(displayAttribute([hub("select")], false, "hubs", A, labels), "Bengaluru");
    assert.equal(displayAttribute([hub("select")], false, "hubs", A, undefined), "...");
    assert.equal(displayAttribute([hub("select")], false, "hubs", GONE, labels), UNKNOWN_LABEL);
  });

  test("member search never matches raw values without definitions", () => {
    assert.equal(attributeSearchText(undefined, "hubs", A), "");
    assert.equal(attributeSearchText([hub("select")], "hubs", A, labels), "Hubs Bengaluru");
    assert.ok(!attributeSearchText([hub("select")], "hubs", A, labels).includes(A));
  });
});
