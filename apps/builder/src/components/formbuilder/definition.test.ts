import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { addSection, boundColumnKeys, emptyDefinition, insertField, moveField, newField, otherSections, parseDefinitionJson, locateField, placeField, restoreRefusal, removeField, updateSection } from "./definition.ts";

const allKeys = (d: ReturnType<typeof emptyDefinition>) => d.sections.flatMap((x) => x.fields.map((f) => f.key));

describe("[builder-ui] form definition edits", () => {
  test("inserting a field with a taken key suffixes it", () => {
    let d = emptyDefinition();
    d = insertField(d, "s1", { key: "amount", type: "number" }).def;
    const r = insertField(d, "s1", { key: "amount", type: "number" });
    assert.equal(r.key, "amount_2");
    assert.deepEqual(r.def.sections[0]!.fields.map((f) => f.key), ["amount", "amount_2"]);
  });
  test("edits do not mutate their input", () => {
    const d = insertField(emptyDefinition(), "s1", { key: "a", type: "text" }).def;
    const before = JSON.stringify(d);
    moveField(d, "a", 1);
    removeField(d, "a");
    assert.equal(JSON.stringify(d), before);
  });
  test("place moves a field across sections", () => {
    let d = insertField(emptyDefinition(), "s1", { key: "a", type: "text" }).def;
    d = addSection(d).def;
    d = placeField(d, "a", "s2", 0);
    assert.deepEqual(d.sections.map((s) => s.fields.length), [0, 1]);
  });
  test("bound column keys and new field keys", () => {
    const d = insertField(emptyDefinition(), "s1", { key: "amount", column: "amount", type: "number" }).def;
    assert.deepEqual([...boundColumnKeys(d)], ["amount"]);
    assert.equal(newField("text", "Text", ["text_1"]).key, "text_2");
  });
  test("raw JSON: syntax and shape errors are reported, a valid definition parses", () => {
    assert.equal(parseDefinitionJson("{").ok, false);
    assert.equal(parseDefinitionJson('{"schema_version":2}').ok, false);
    assert.equal(parseDefinitionJson(JSON.stringify(emptyDefinition())).ok, true);
    const empty = parseDefinitionJson(JSON.stringify({ ...emptyDefinition(), sections: [] }));
    assert.equal(empty.ok, false);
    const base = emptyDefinition();
    const sec = base.sections[0]!;
    const dupSec = parseDefinitionJson(JSON.stringify({ ...base, sections: [sec, sec] }));
    assert.ok(!dupSec.ok && /duplicate section id/.test(dupSec.message));
    const f = { key: "a", type: "text" };
    const dupKey = parseDefinitionJson(JSON.stringify({ ...base, sections: [{ ...sec, fields: [f, f] }] }));
    assert.ok(!dupKey.ok && /duplicate field key "a"/.test(dupKey.message));
  });
  test("dropping a field onto its own slot changes nothing", () => {
    let d = insertField(emptyDefinition(), "s1", { key: "a", type: "text" }).def;
    d = insertField(d, "s1", { key: "b", type: "text" }).def;
    assert.equal(placeField(d, "b", "s1", 1), d);
  });
  test("otherSections lists every section but the field's own, and moving to one lands at its end", () => {
    let d = insertField(emptyDefinition(), "s1", { key: "a", type: "text" }).def;
    d = addSection(d).def;
    const second = d.sections[1]!;
    d = insertField(d, second.id, { key: "b", type: "text" }).def;
    assert.deepEqual(otherSections(d, "a").map((s) => s.id), [second.id]);
    const moved = placeField(d, "a", second.id, second.fields.length + 1);
    assert.deepEqual(moved.sections[0]!.fields, []);
    assert.deepEqual(moved.sections[1]!.fields.map((f) => f.key), ["b", "a"]);
  });

  test("a removed field is put back in its section at its place; a gone section or a taken key is handled", () => {
    let d = emptyDefinition();
    const sec = d.sections[0]!.id;
    for (const label of ["A", "B", "C"]) d = insertField(d, sec, newField("text", label, allKeys(d))).def;
    const keys = d.sections[0]!.fields.map((f) => f.key);
    const at = locateField(d, keys[1]!)!;
    assert.deepEqual([at.sectionId, at.index, at.field.label], [sec, 1, "B"]);
    const removed = removeField(d, keys[1]!);
    assert.equal(locateField(removed, keys[1]!), null);
    const back = insertField(removed, at.sectionId, at.field, at.index).def;
    assert.deepEqual(back, d, "undo restores the definition exactly");
    const noSection = { ...removed, sections: [] };
    assert.deepEqual(insertField(noSection, at.sectionId, at.field, at.index).def, noSection, "a section that is gone refuses, changing nothing");
    assert.equal(restoreRefusal(removed, at), null);
    assert.equal(restoreRefusal(noSection, at), "section");
    // the key was free after the removal, so a new field took it: restoring would rename the old one and break references to it
    const taken = insertField(removed, sec, { ...at.field, label: "New" }).def;
    assert.equal(restoreRefusal(taken, at), "key");
  });
});

describe("[builder-ui] section settings", () => {
  test("updateSection changes one section's title and collapsed flag", () => {
    const base = addSection(emptyDefinition()).def; // sections s1, s2
    const a = updateSection(base, "s2", { title: "More options", collapsed: true });
    assert.equal(a.sections[1]!.title, "More options");
    assert.equal(a.sections[1]!.collapsed, true);
    assert.deepEqual(a.sections[0], base.sections[0]);
    assert.notEqual(a, base);
  });
  test("turning collapsed off removes the key", () => {
    const on = updateSection(addSection(emptyDefinition()).def, "s2", { collapsed: true });
    assert.equal("collapsed" in updateSection(on, "s2", { collapsed: false }).sections[1]!, false);
  });
  test("an unknown section id changes nothing", () => {
    const base = emptyDefinition();
    assert.deepEqual(updateSection(base, "nope", { title: "x" }), base);
  });
});
