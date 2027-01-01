import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mergeOptionLabels, optionLabelEntries, scrubOptionLabel, sourcedInputs, sourcedOptions } from "./options-source.ts";
import { renderText } from "./logic.ts";
import { CheckFailure, validateForm } from "./validate.ts";
import type { FormDefinition, FormField } from "./types.ts";

const src = { operation: "c.vendors", items_path: "$.items", value_path: "$.id", label_path: "$.name" };
const def = (fields: FormField[]): FormDefinition => ({ schema_version: 3, settings: {}, sections: [{ id: "s1", fields }] }) as unknown as FormDefinition;
const pick = def([{ key: "v", type: "select", rules: { options_source: src } }, { key: "m", type: "multiselect", rules: { options_source: src } }] as FormField[]);

describe("[forms] option label scrubbing", () => {
  test("trims, drops control and bidi-direction characters, caps at 200", () => {
    assert.equal(scrubOptionLabel("  Namma\u0007 Fleet\u202a\u2028\n "), "Namma Fleet");
    assert.equal(scrubOptionLabel("a\u0000b\u009fc\u007fd"), "abcd");
    assert.equal(scrubOptionLabel("x".repeat(300)).length, 200);
    assert.equal(scrubOptionLabel(" \u0007 "), "");
  });
});

describe("[forms] sourced options are read by the one shared mapper", () => {
  test("inputs bind the search text as data into the one named input", () => {
    const text = 'x"\n&city=Pune,"q":"2';
    assert.deepEqual(sourcedInputs({ city: "Pune" }, {}, "q", text), { city: "Pune", q: text });
    assert.deepEqual(sourcedInputs({ city: "Pune" }, {}, undefined, text), { city: "Pune" });
  });
  test("items map to value/label", () => {
    assert.deepEqual(sourcedOptions(src, { items: [{ id: "a", name: "A" }, { id: 2, name: null }, { id: "a", name: "dup" }] }), [
      { value: "a", label: "A" },
      { value: 2, label: "2" },
    ]);
  });
});

describe("[forms] validateForm option hook", () => {
  test("accepted values yield labels by path, in value order; an errored field has none", async () => {
    const calls: string[] = [];
    const r = await validateForm(pick, { v: "a", m: ["b", "c"] }, {}, {
      option: async (_f, value) => {
        calls.push(String(value));
        return { ok: true, label: `L-${value}` };
      },
    });
    assert.deepEqual(r.errors, {});
    assert.deepEqual(r.optionLabels, { v: "L-a", m: ["L-b", "L-c"] });
    assert.deepEqual(calls, ["a", "b", "c"]);
    const bad = await validateForm(pick, { v: "a", m: ["b", "zz"] }, {}, {
      option: async (_f, value) => (value === "zz" ? { ok: false, message: "Not one of the available options" } : { ok: true, label: "L" }),
    });
    assert.deepEqual(bad.errors, { m: "Not one of the available options" });
    assert.deepEqual(bad.optionLabels, { v: "L" });
  });
  test("a thrown error, a CheckFailure and a malformed answer fail closed", async () => {
    const one = def([{ key: "v", type: "select", rules: { options_source: src } }] as FormField[]);
    for (const [option, message] of [
      [async () => { throw new Error("boom"); }, "Couldn't check this value"],
      [async () => { throw new CheckFailure("Couldn't check this value"); }, "Couldn't check this value"],
      [async () => ({ ok: true }), "Couldn't check this value"],
      [async () => null, "Couldn't check this value"],
    ] as const) {
      const r = await validateForm(one, { v: "a" }, {}, { option: option as never });
      assert.deepEqual(r.errors, { v: message });
      assert.equal(r.optionLabels, undefined);
    }
  });
  test("without the hook (the browser) the value shape is still all that is checked", async () => {
    const r = await validateForm(pick, { v: "a" }, {}, {});
    assert.deepEqual(r.errors, {});
    assert.equal(r.optionLabels, undefined);
  });
  test("a hidden field or a static-options field never calls the hook", async () => {
    let n = 0;
    const d = def([{ key: "h", type: "select", visible_if: { "==": [1, 2] }, rules: { options_source: src } }, { key: "s", type: "select", rules: { options: [{ value: "a", label: "A" }] } }] as FormField[]);
    await validateForm(d, { h: "a", s: "a" }, {}, { option: async () => { n++; return { ok: true, label: "x" }; } });
    assert.equal(n, 0);
  });
});

describe("[forms] label snapshot entries", () => {
  test("pairs follow the validated values, group rows by path; a missing value has no entry", () => {
    const values = { v: "a", m: ["b", "c"], g: [{ f: "x" }, { f: 7 }] };
    assert.deepEqual(optionLabelEntries(values, { v: "A", m: ["B", "C"], "g.0.f": "X", "g.1.f": "S", gone: "G" }), {
      v: [{ v: "a", l: "A" }],
      m: [{ v: "b", l: "B" }, { v: "c", l: "C" }],
      "g.0.f": [{ v: "x", l: "X" }],
      "g.1.f": [{ v: "7", l: "S" }],
    });
    assert.deepEqual(optionLabelEntries({ m: ["b"] }, { m: ["B", "C"] }), {});
  });
  test("merge keeps other fields' entries, drops a submitted field's old one, ignores malformed old data", () => {
    const old = { a: [{ v: "1", l: "One" }], b: [{ v: "2", l: "Two" }], bad: "x", worse: [{ v: 1 }] };
    assert.deepEqual(mergeOptionLabels(old, { c: [{ v: "3", l: "Three" }] }, new Set(["b", "c"])), { a: [{ v: "1", l: "One" }], c: [{ v: "3", l: "Three" }] });
    assert.deepEqual(mergeOptionLabels("junk", {}, new Set()), {});
  });
});

describe("[forms] templates never render the label snapshot", () => {
  test("{{run.context.__labels…}} renders empty", () => {
    const root = { run: { context: { __labels: { v: [{ v: "a", l: "<b>Evil {{x}}</b>" }] }, name: "N" } } };
    assert.equal(renderText("Hi {{run.context.name}} {{run.context.__labels.v.0.l}} {{run.context.__labels}}", root), "Hi N  ");
  });
});

describe("[forms] retired static choices (CE-O7 G2, server hook)", () => {
  const f = { key: "k", type: "select", label: "K", rules: { options: [{ value: "a", label: "A", archived: true }, { value: "b", label: "B" }] } } as unknown as FormField;
  const def = { schema_version: 3, settings: {}, sections: [{ id: "s", fields: [f] }] } as unknown as FormDefinition;
  const checks = (held: string | null) => ({ retired: (_f: FormField, v: string | number) => String(v) === "a" && held !== "a" });
  test("a retired choice not held is refused; held or live is accepted; a throwing hook fails closed", async () => {
    assert.deepEqual((await validateForm(def, { k: "a" }, {}, checks(null))).errors, { k: "Not one of the available options" });
    assert.deepEqual((await validateForm(def, { k: "a" }, {}, checks("a"))).errors, {});
    assert.deepEqual((await validateForm(def, { k: "b" }, {}, checks(null))).errors, {});
    const bad = await validateForm(def, { k: "b" }, {}, { retired: () => { throw new Error("x"); } });
    assert.deepEqual(bad.errors, { k: "Couldn't check this value" });
  });
});
