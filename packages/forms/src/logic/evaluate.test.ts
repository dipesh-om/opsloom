import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { passes, evalLogic } from "./logic.ts";
import { browserPasses, errorIsShown, overlayFields, formatPhone, formScope, initialValues, isReadOnly, isRequired, runInitialValues, visibleFields } from "./evaluate.ts";
import type { FormDefinition, FormField, FormRoot } from "./types.ts";

// The case loop over cases.json lives in validate.test.ts (validateForm).

const def = (fields: FormField[], storeAt: string | null = null): FormDefinition => ({
  schema_version: 3,
  settings: { store_at: storeAt, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "", description: null, columns: 1, visible_if: null, fields }],
  actions: [],
});
const run = (context: Record<string, unknown>): FormRoot["run"] => ({ id: "r1", status: "running", state: null, context });

describe("[forms] logic helpers", () => {
  test("passes compares numbers", () => {
    assert.equal(passes({ "<": [{ var: "a" }, 5] }, { a: 3 }), true);
    assert.equal(passes({ "<": [{ var: "a" }, 5] }, { a: 7 }), false);
  });

  test("loose equality treats numeric string and number as equal", () => {
    assert.equal(evalLogic({ "==": ["10", 10] }, {}), true);
  });

  test("in on arrays", () => {
    assert.equal(evalLogic({ in: ["b", ["a", "b", "c"]] }, {}), true);
    assert.equal(evalLogic({ in: ["z", ["a", "b", "c"]] }, {}), false);
  });
});

describe("[forms] evaluate helpers", () => {
  test("initialValues applies prefill over default", () => {
    const d = def([
      { key: "amount", type: "number", default: 1, prefill: "run.context.amount" },
      { key: "note", type: "text", default: "hi" },
      { key: "total", type: "number", default: 2, prefill: "row.total" },
    ]);
    assert.deepEqual(initialValues(d, { run: run({ amount: 900 }), row: { total: 7 } }), { amount: 900, note: "hi", total: 7 });
  });

  test("runInitialValues: run context (under store_at) wins for run-local keys; prefill/default fill the gaps", () => {
    const d = def(
      [
        { key: "note", type: "text", default: "d" },
        { key: "ok", type: "checkbox", default: false },
        { key: "name", type: "text", column: "name", prefill: "row.name" },
        { key: "info", type: "display", rules: { text: "x" } },
      ],
      "approval",
    );
    const root: FormRoot = { row: { name: "Acme" }, run: run({ approval: { note: "from run", name: "ignored", info: "x" } }) };
    assert.deepEqual(runInitialValues(d, root), { note: "from run", ok: false, name: "Acme" });
    assert.deepEqual(runInitialValues(def([{ key: "note", type: "text" }]), { run: run({ note: "top" }) }), { note: "top" });
    assert.deepEqual(runInitialValues(def([{ key: "note", type: "text", default: "d" }]), {}), { note: "d" });
  });

  test("errorIsShown: visible top-level, hidden field, group rows with item scope", () => {
    const d = def([
      { key: "a", type: "text" },
      { key: "b", type: "text", visible_if: false },
      {
        key: "lines",
        type: "group",
        fields: [
          { key: "qty", type: "number" },
          { key: "note", type: "text", visible_if: { ">": [{ var: "item.qty" }, 1] } },
        ],
      },
    ]);
    const values = { lines: [{ qty: 1 }, { qty: 2 }] };
    assert.equal(errorIsShown(d, values, {}, "a"), true);
    assert.equal(errorIsShown(d, values, {}, "b"), false);
    assert.equal(errorIsShown(d, values, {}, "nope"), false);
    assert.equal(errorIsShown(d, values, {}, "lines.0.qty"), true);
    assert.equal(errorIsShown(d, values, {}, "lines.3.qty"), false);
    assert.equal(errorIsShown(d, values, {}, "lines.0.note"), false);
    assert.equal(errorIsShown(d, values, {}, "lines.1.note"), true);
  });

  test("formatPhone: spaces Indian mobiles, keeps others, empty for non-values", () => {
    assert.equal(formatPhone("+919000000008"), "+91 90000 00008");
    assert.equal(formatPhone("+14155550100"), "+14155550100");
    assert.equal(formatPhone(null), "");
    assert.equal(formatPhone({}), "");
  });
});

describe("[rules] browser evaluation without rules", () => {
  const CALL = { rule: ["expense_allowance", { grade: { var: "form.grade" } }] };
  const OVER = { ">": [{ var: "form.amount" }, CALL] };
  const d = def([
    { key: "grade", type: "text" },
    { key: "amount", type: "number" },
    { key: "extra", type: "text", visible_if: OVER, required_if: OVER, read_only_if: OVER },
    { key: "cap", type: "computed", rules: { expression: CALL } },
  ]);

  test("[rules] an unknown rule call is visible, not required, not read-only and has no computed value, and nothing throws", () => {
    const values = { grade: "A", amount: 5 };
    assert.equal(visibleFields(d, values, {}).has("extra"), true);
    const { scope, input, readOnly } = formScope(d, values, {});
    const extra = d.sections[0].fields[2];
    assert.equal(isRequired(extra, scope), false);
    assert.equal(isReadOnly(extra, scope), false);
    assert.equal(readOnly.has("extra"), false);
    assert.equal("cap" in input, false);
    assert.equal(browserPasses(OVER, scope), true);
    assert.equal(errorIsShown(d, values, {}, "extra"), true);
  });

  test("[rules] an expression with only old operators answers as before", () => {
    const f: FormField = { key: "b", type: "text", visible_if: { ">": [{ var: "form.a" }, 5] }, required_if: { ">": [{ var: "form.a" }, 5] } };
    const old = def([{ key: "a", type: "number" }, f]);
    assert.equal(visibleFields(old, { a: 9 }, {}).has("b"), true);
    assert.equal(visibleFields(old, { a: 1 }, {}).has("b"), false);
    assert.equal(isRequired(f, { form: { a: 9 } }), true);
    assert.equal(isRequired(f, { form: { a: 1 } }), false);
  });
});

describe("[rules] server-only computed fields", () => {
  const fields = [
    { key: "a", type: "number" },
    { key: "c", type: "computed", serverOnly: true, rules: { expression: { "+": [{ var: "form.a" }, 1] } } },
  ] as unknown as FormField[];
  test("[rules] the browser shows the saved value and no live preview", () => {
    const shown = overlayFields(fields, { a: 5, c: 99 }, {}, "form").input;
    assert.equal(shown.c, 99); // the value the server last answered with, not 6
    assert.equal(overlayFields(fields, { a: 5 }, {}, "form").input.c, undefined);
  });
  test("[rules] the server computes it and never trusts a submitted value", async () => {
    const { makeFormEval } = await import("./rule-eval.ts");
    const strict = makeFormEval({});
    assert.equal(overlayFields(fields, { a: 5, c: 99 }, {}, "form", {}, strict).input.c, 6);
  });
});
