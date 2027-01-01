import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CommitEffectSchema, FOR_EACH_MAX, type CommitEffect } from "@wb/types";
import {
  MAX_EFFECTS,
  effectFrom,
  effectProblems,
  effectsFrom,
  fireInputFromRows,
  inputChoices,
  effectTokens,
  forEachListChoices,
  itemTokens,
  parseLiteral,
  rowsFromValues,
  pathNamesEffect,
  targetChoices,
  transitionChoices,
  valuesFromRows,
  withKind,
  type EffectDraft,
} from "./effects-form.ts";

const col = (key: string, extra: Record<string, unknown> = {}) => ({ id: `c_${key}`, key, label: key, type: "text", unique: false, isSystem: false, deletedAt: null, linkTableId: null, statusWorkflowId: null, ...extra });
const t2 = { id: "t2", columns: [col("a"), col("b"), col("c"), col("code", { unique: true }), col("sys", { unique: true, isSystem: true })] };
// The transition's own table links to t2 through `vehicle`.
const t1 = { id: "t1", columns: [col("amount"), col("vehicle", { type: "link", linkTableId: "t2" }), col("other", { type: "link", linkTableId: "t9" })] };
const ctx = { tables: [t1, t2], priorKeys: [] as string[], thisTable: "t1" };

describe("[builder-ui] effects form", () => {
  test("update_row needs a target and values", () => {
    assert.deepEqual(effectFrom({ key: "b", kind: "update_row", table: "t2", values: {} }, ctx).ok, false);
    const r = effectFrom({ key: "b", kind: "update_row", table: "t2", values: {} }, ctx);
    assert.ok(!r.ok);
    assert.equal(r.errors.target, "Choose the row to update");
    assert.equal(r.errors.values, "Set at least one value");
  });

  test("create_row needs a table and at least one value, and no target", () => {
    const none = effectFrom({ key: "c", kind: "create_row", table: "", values: {} }, ctx);
    assert.ok(!none.ok && none.errors.table === "Pick a table" && none.errors.values === "Set at least one value");
    const withTarget = effectFrom({ key: "c", kind: "create_row", table: "t2", target: { linkColumn: "vehicle" }, values: { a: "x" } }, ctx);
    assert.ok(!withTarget.ok && withTarget.errors.target === "A new row has no target");
    const ok = effectFrom({ key: "c", kind: "create_row", table: "t2", values: { a: "{{row.amount}}" } }, ctx);
    assert.ok(ok.ok);
    assert.equal(CommitEffectSchema.safeParse(ok.ok && ok.value).success, true);
  });

  test("fire_transition has no values and needs a transitionKey", () => {
    const r = effectFrom({ key: "f", kind: "fire_transition", table: "t2", target: { linkColumn: "vehicle" }, transitionKey: "assign" }, ctx);
    assert.ok(r.ok && r.value.values === undefined);
    const missing = effectFrom({ key: "f", kind: "fire_transition", table: "t2", target: { linkColumn: "vehicle" } }, ctx);
    assert.ok(!missing.ok && missing.errors.transitionKey === "Pick a system-only transition");
    const withValues = effectFrom({ key: "f", kind: "fire_transition", table: "t2", target: { linkColumn: "vehicle" }, transitionKey: "assign", values: { a: "x" } }, ctx);
    assert.ok(!withValues.ok && withValues.errors.values === "Firing a transition takes no values");
  });

  test("an effect target may only name an earlier create_row", () =>
    assert.deepEqual(effectFrom({ key: "u", kind: "update_row", table: "t2", target: { effect: "later" }, values: { a: 1 } }, { ...ctx, priorKeys: ["c1"] }), {
      ok: false,
      errors: { target: "Choose a row created by an earlier effect" },
    }));

  test("an effect target naming an earlier create_row passes", () => {
    const r = effectFrom({ key: "u", kind: "update_row", table: "t2", target: { effect: "c1" }, values: { a: 1 } }, { ...ctx, priorKeys: ["c1"] });
    assert.ok(r.ok);
    assert.deepEqual(r.value, { key: "u", kind: "update_row", table: "t2", target: { effect: "c1" }, values: { a: 1 } });
  });

  test("non-string values and a condition survive", () => {
    const cond = { "==": [{ var: "row.amount" }, 1] };
    const r = effectFrom({ key: "u", kind: "update_row", table: "t2", target: { linkColumn: "vehicle" }, values: { a: 5, b: true, c: null }, condition: cond }, ctx);
    assert.ok(r.ok);
    assert.deepEqual(r.value.values, { a: 5, b: true, c: null });
    assert.deepEqual(r.value.condition, cond);
  });

  test("the key is required, lowercase and unique", () => {
    assert.ok(!effectFrom({ key: "Bad Key", kind: "create_row", table: "t2", values: { a: "x" } }, ctx).ok);
    const dup = effectFrom({ key: "c1", kind: "create_row", table: "t2", values: { a: "x" } }, { ...ctx, takenKeys: ["c1"] });
    assert.ok(!dup.ok && dup.errors.key === "Another effect has this key");
  });

  test("a lookup target needs a unique column of the table and a value", () => {
    const good = effectFrom({ key: "l", kind: "update_row", table: "t2", target: { lookup: { column: "code", value: "{{input.code}}" } }, values: { a: "x" } }, ctx);
    assert.ok(good.ok);
    const notUnique = effectFrom({ key: "l", kind: "update_row", table: "t2", target: { lookup: { column: "a", value: "{{input.code}}" } }, values: { a: "x" } }, ctx);
    assert.ok(!notUnique.ok && notUnique.errors.target === "Choose a unique column");
    const noValue = effectFrom({ key: "l", kind: "update_row", table: "t2", target: { lookup: { column: "code", value: "" } }, values: { a: "x" } }, ctx);
    assert.ok(!noValue.ok && noValue.errors.target === "Enter what to look the row up by");
  });

  test("a link column target must link to the effect's table", () => {
    const r = effectFrom({ key: "l", kind: "update_row", table: "t2", target: { linkColumn: "other" }, values: { a: "x" } }, ctx);
    assert.ok(!r.ok && r.errors.target === "This column does not link to that table");
  });

  test("values name columns of the table", () => {
    const r = effectFrom({ key: "c", kind: "create_row", table: "t2", values: { nope: "x" } }, ctx);
    assert.ok(!r.ok && r.errors.values === 'Unknown column "nope"');
  });

  test("at most 10 in-commit effects", () => {
    const drafts: EffectDraft[] = Array.from({ length: MAX_EFFECTS + 1 }, (_, n) => ({ key: `c${n}`, kind: "create_row", table: "t2", values: { a: "x" } }));
    assert.deepEqual(effectsFrom(drafts, ctx), { ok: false, errors: {}, list: "At most 10 in-commit effects" });
    const ten = effectsFrom(drafts.slice(0, 10), ctx);
    assert.ok(ten.ok && ten.value.length === 10);
    const late = effectFrom(drafts[0], { ...ctx, index: 10 });
    assert.ok(!late.ok && late.errors.list === "At most 10 in-commit effects");
  });

  test("the list gives earlier create_row keys to each effect and flags duplicates", () => {
    const list = effectsFrom(
      [
        { key: "c1", kind: "create_row", table: "t2", values: { a: "x" } },
        { key: "u", kind: "update_row", table: "t2", target: { effect: "c1" }, values: { a: "y" } },
        { key: "u2", kind: "update_row", table: "t2", target: { effect: "c3" }, values: { a: "y" } },
        { key: "c3", kind: "create_row", table: "t2", values: { a: "x" } },
        { key: "c1", kind: "create_row", table: "t2", values: { a: "x" } },
      ],
      ctx,
    );
    assert.ok(!list.ok);
    assert.equal(list.errors[1], undefined);
    assert.equal(list.errors[2].target, "Choose a row created by an earlier effect");
    assert.equal(list.errors[0].key, "Another effect has this key");
    assert.equal(list.errors[4].key, "Another effect has this key");
  });

  test("a ledger_post effect passes through a save with its ledger config and an empty table", () => {
    const ledger = { key: "pay-{{run.id}}", reason: "payout", lines: [{ account: "cash", bucket: "available", amount: "-100", currency: "INR" }, { account: "payable", bucket: "available", amount: "100", currency: "INR" }] };
    const draft = { key: "post", kind: "ledger_post", table: "", values: {}, ledger } as unknown as EffectDraft;
    const r = effectFrom(draft, ctx);
    assert.ok(r.ok);
    const e = r.value as CommitEffect;
    assert.equal(e.kind, "ledger_post");
    assert.equal(e.table, "");
    assert.deepEqual(e.ledger, ledger);
    assert.equal(CommitEffectSchema.safeParse(e).success, true);
  });

  test("every valid list parses as CommitEffect[]", () => {
    const r = effectsFrom([{ key: "c1", kind: "create_row", table: "t2", values: { a: "x" } }], ctx);
    assert.ok(r.ok);
    for (const e of r.value as CommitEffect[]) assert.equal(CommitEffectSchema.safeParse(e).success, true);
  });
});

describe("[builder-ui] effects form: value rows", () => {
  test("blank rows are ignored and incomplete rows are reported by position", () => {
    const r = valuesFromRows({}, [
      { column: "", text: "" },
      { column: "a", text: "" },
      { column: "", text: "x" },
      { column: "b", text: "{{row.x}}" },
      { column: "b", text: "again" },
    ]);
    assert.deepEqual(r.values, { b: "{{row.x}}" });
    assert.deepEqual(r.errors, { 1: "Enter a value or a template", 2: "Pick the column", 4: "This column is set twice" });
  });

  test("a value whose text is unchanged keeps its non-string type", () => {
    const r = valuesFromRows({ n: 5, flag: true, s: "x" }, [
      { column: "n", text: "5" },
      { column: "flag", text: "true" },
      { column: "s", text: "y" },
    ]);
    assert.deepEqual(r.values, { n: 5, flag: true, s: "y" });
    assert.deepEqual(r.errors, {});
  });
});

describe("[rules] effects form: expression values", () => {
  test("an {expr} value shows as its formula and round trips unchanged", () => {
    const orig = { km: { expr: { rule: ["billable_km", { city: { var: "row.city" } }] } }, note: "x" };
    const rows = rowsFromValues(orig);
    assert.equal(rows[0].expr, true);
    assert.equal(rows[0].column, "km");
    assert.match(rows[0].text, /rule\("billable_km"/);
    assert.equal(rows[1].expr, undefined);
    const r = valuesFromRows(orig, rows);
    assert.deepEqual(r.values, orig);
    assert.deepEqual(r.errors, {});
  });

  test("a typed expression is parsed into {expr}; one that does not parse is reported", () => {
    const r = valuesFromRows({}, [
      { column: "total", text: "row.a + 1", expr: true },
      { column: "bad", text: "row.a +", expr: true },
      { column: "empty", text: " ", expr: true },
    ], { total: "number" });
    assert.deepEqual(r.values, { total: { expr: { "+": [{ var: "row.a" }, 1] } } });
    assert.match(r.errors[1], /^Line 1, column/);
    assert.equal(r.errors[2], "Write the expression");
  });
});

describe("[builder-ui] effects form: targets, transitions, tokens", () => {
  test("target choices: link columns to the table, earlier creates of it, unique columns", () => {
    const c = targetChoices({
      thisTable: t1,
      effectTable: t2,
      prior: [
        { key: "c1", kind: "create_row", table: "t2" },
        { key: "c2", kind: "create_row", table: "t9" },
        { key: "u1", kind: "update_row", table: "t2" },
      ],
    });
    assert.deepEqual(c.links.map((x) => x.column), ["vehicle"]);
    assert.deepEqual(c.effects.map((x) => x.key), ["c1"]);
    assert.deepEqual(c.uniques.map((x) => x.column), ["code"]);
  });

  test("only system-only transitions of the bound workflows are selectable, the others say why", () => {
    const out = transitionChoices([
      { workflowId: "w1", workflowName: "Vehicle flow", transitions: [{ key: "assign", name: "Assign", systemOnly: true }, { key: "release", name: "Release", systemOnly: false }] },
    ]);
    assert.deepEqual(out, [
      { id: "w1:assign", key: "assign", label: "Vehicle flow · Assign", disabled: false, hint: null },
      { id: "w1:release", key: "release", label: "Vehicle flow · Release", disabled: true, hint: "Mark it system-only first" },
    ]);
  });

  test("a transition already system-only in the draft says to publish it; a draft-only one is listed disabled", () => {
    const out = transitionChoices([
      {
        workflowId: "w1",
        workflowName: "Vehicle flow",
        transitions: [{ key: "assign", name: "Assign", systemOnly: false }],
        drafts: [{ key: "assign", name: "Assign", systemOnly: true }, { key: "fresh", name: "Fresh", systemOnly: true }, { key: "plain", name: "Plain", systemOnly: false }],
      },
    ]);
    assert.deepEqual(out.map((c) => [c.id, c.hint]), [["w1:assign", "Publish it first"], ["w1:fresh", "Publish it first"]]);
  });

  test("the same key in two workflows gets distinct ids", () => {
    const t = [{ key: "assign", name: "Assign", systemOnly: true }];
    const out = transitionChoices([{ workflowId: "w1", workflowName: "A", transitions: t }, { workflowId: "w2", workflowName: "B", transitions: t }]);
    assert.equal(new Set(out.map((c) => c.id)).size, 2);
  });

  test("tokens: row, input, run, calls, transforms and earlier created rows", () => {
    const tokens = effectTokens({
      columns: [{ key: "amount", deletedAt: null }, { key: "gone", deletedAt: "x" }],
      inputKeys: ["reason"],
      runVariables: { type: "object", properties: { note: { type: "string" } } } as never,
      calls: [{ key: "erp", outputs: ["city"] }],
      transforms: [{ key: "tot", outputs: ["total"] }],
      earlierCreates: ["c1"],
    });
    assert.deepEqual(tokens, ["{{row.amount}}", "{{input.reason}}", "{{run.context.note}}", "{{calls.erp.city}}", "{{transforms.tot.total}}", "{{effects.c1.id}}"]);
  });

  test("problems land on the effect their path names (by key or by position)", () => {
    const problems = [
      { level: "error" as const, code: "effect_not_system_only", message: "Not system-only", path: "transitions.close.commitEffects.f" },
      { level: "error" as const, code: "effect_shape", message: "Shape", path: "transitions.close.commitEffects.1.values" },
      { level: "error" as const, code: "effect_limit", message: "Too many", path: "transitions.close.commitEffects" },
      { level: "error" as const, code: "effect_target", message: "Other transition", path: "transitions.other.commitEffects.f" },
      { level: "error" as const, code: "unknown_role", message: "Role", path: "transitions.close.commitEffects.f" },
    ];
    assert.deepEqual(effectProblems(problems, "close", "f", 0).map((p) => p.message), ["Not system-only"]);
    assert.deepEqual(effectProblems(problems, "close", "g", 1).map((p) => p.message), ["Shape"]);
    assert.deepEqual(effectProblems(problems, "close", null, -1).map((p) => p.message), ["Too many"]);
  });

  test("changing the kind drops the fields that no longer fit", () => {
    const d: EffectDraft = { key: "k", kind: "update_row", table: "t2", target: { linkColumn: "vehicle" }, values: { a: "x" }, transitionKey: "assign" };
    assert.deepEqual(withKind(d, "fire_transition"), { key: "k", kind: "fire_transition", table: "t2", target: { linkColumn: "vehicle" }, transitionKey: "assign" });
    assert.deepEqual(withKind(d, "create_row"), { key: "k", kind: "create_row", table: "t2", values: { a: "x" } });
    assert.deepEqual(withKind(d, "update_row"), { key: "k", kind: "update_row", table: "t2", target: { linkColumn: "vehicle" }, values: { a: "x" } });
  });

  test("an {effect} target must be a create_row of the same table", () => {
    const c = { ...ctx, priorKeys: ["c1"], priorCreates: [{ key: "c1", table: "t9" }] };
    const r = effectFrom({ key: "u", kind: "update_row", table: "t2", target: { effect: "c1" }, values: { a: 1 } }, c);
    assert.ok(!r.ok && r.errors.target === "Choose a row created by an earlier effect");
    const ok = effectFrom({ key: "u", kind: "update_row", table: "t2", target: { effect: "c1" }, values: { a: 1 } }, { ...c, priorCreates: [{ key: "c1", table: "t2" }] });
    assert.ok(ok.ok);
    const list = effectsFrom(
      [
        { key: "c1", kind: "create_row", table: "t9", values: { a: "x" } },
        { key: "u", kind: "update_row", table: "t2", target: { effect: "c1" }, values: { a: "y" } },
      ],
      ctx,
    );
    assert.ok(!list.ok && list.errors[1].target === "Choose a row created by an earlier effect");
  });
});

describe("[builder-ui] effects form: typed literals", () => {
  test("literals are parsed by the column type; templates stay strings", () => {
    assert.deepEqual(parseLiteral("5", "number"), { ok: true, value: 5 });
    assert.deepEqual(parseLiteral(" 12.5 ", "currency"), { ok: true, value: 12.5 });
    assert.deepEqual(parseLiteral("true", "checkbox"), { ok: true, value: true });
    assert.deepEqual(parseLiteral("false", "checkbox"), { ok: true, value: false });
    assert.deepEqual(parseLiteral("null", "date"), { ok: true, value: null });
    assert.deepEqual(parseLiteral("null", "text"), { ok: true, value: "null" });
    assert.deepEqual(parseLiteral('["a","b"]', "multi_select"), { ok: true, value: ["a", "b"] });
    assert.deepEqual(parseLiteral("{{row.amount}}", "number"), { ok: true, value: "{{row.amount}}" });
    assert.deepEqual(parseLiteral("{{input.ok}}", "checkbox"), { ok: true, value: "{{input.ok}}" });
    assert.deepEqual(parseLiteral("hello", "text"), { ok: true, value: "hello" });
    assert.deepEqual(parseLiteral("hello", undefined), { ok: true, value: "hello" });
  });

  test("a literal that does not fit the type is an error", () => {
    assert.deepEqual(parseLiteral("abc", "number"), { ok: false, error: "Enter a number or a {{template}}" });
    assert.deepEqual(parseLiteral("yes", "checkbox"), { ok: false, error: "Enter true, false or a {{template}}" });
    assert.deepEqual(parseLiteral("[1", "multi_select"), { ok: false, error: "Enter a JSON list or a {{template}}" });
  });

  test("value rows parse by column type and keep original non-string values", () => {
    const r = valuesFromRows({ flag: true, note: "x" }, [{ column: "amount", text: "5" }, { column: "flag", text: "true" }, { column: "ok", text: "false" }, { column: "bad", text: "zzz" }], { amount: "number", flag: "checkbox", ok: "checkbox", bad: "number", note: "text" });
    assert.deepEqual(r.values, { amount: 5, flag: true, ok: false });
    assert.deepEqual(r.errors, { 3: "Enter a number or a {{template}}" });
  });

  test("a path names an effect only through commitEffects.<key|position> or as its first segment", () => {
    assert.equal(pathNamesEffect("transitions.close.commitEffects.f.values", "f", 3), true);
    assert.equal(pathNamesEffect("transitions.close.commitEffects.2.values", "g", 2), true);
    assert.equal(pathNamesEffect("transitions.f.commitEffects.other", "f", 0), false);
    assert.equal(pathNamesEffect("f.values.a", "f", 0), true);
    assert.equal(pathNamesEffect("values.f", "f", 0), false);
  });
});

// --- for_each (one transition writes many rows from a list a function returned) ---
const listOf = (props: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "array", "x-wb-type": "list", items: { type: "object", "x-wb-type": "object", properties: props }, ...extra });
const text = { type: "string", "x-wb-type": "text" };
const num = { type: "number", "x-wb-type": "number" };
const planOut = {
  type: "object",
  "x-wb-type": "object",
  properties: { old_rows: listOf({ id: text, note: text }, { title: "old rows" }), total: num, tags: { type: "array", "x-wb-type": "list", items: text }, flat: listOf({}, {}) },
};

describe("[builder-ui] for_each effect form", () => {
  test("switching to For each builds a for_each with defaults (as item, max FOR_EACH_MAX, abort)", () => {
    const d = withKind({ key: "e1", kind: "create_row", table: "t2", values: { a: "x" } }, "for_each");
    assert.equal(d.kind, "for_each");
    assert.equal(d.table, "");
    assert.equal(d.as, "item");
    assert.equal(d.max, FOR_EACH_MAX);
    assert.equal(d.onItemFailure, "abort");
    assert.equal(d.values, undefined);
    const r = effectFrom({ ...d, over: "transforms.plan.old_rows", inner: { key: "e1_item", kind: "create_row", table: "t2", values: { a: "{{item.note}}" } } }, ctx);
    assert.ok(r.ok);
    assert.deepEqual(r.value, {
      key: "e1",
      kind: "for_each",
      table: "",
      over: "transforms.plan.old_rows",
      as: "item",
      max: FOR_EACH_MAX,
      onItemFailure: "abort",
      effect: { key: "e1_item", kind: "create_row", table: "t2", values: { a: "{{item.note}}" } },
    });
    assert.ok(CommitEffectSchema.safeParse(r.value).success);
  });

  test("a for_each is refused with a message per field", () => {
    const base = withKind({ key: "e1", kind: "create_row", table: "" }, "for_each");
    const none = effectFrom(base, ctx);
    assert.ok(!none.ok);
    assert.equal(none.errors.over, "Pick a list");
    assert.ok(none.errors["inner.table"]);
    const bad = effectFrom({ ...base, over: "transforms.p.x", as: "row", max: FOR_EACH_MAX + 1, inner: { key: "e1_item", kind: "create_row", table: "t2", values: { a: "x" } } }, ctx);
    assert.ok(!bad.ok);
    assert.equal(bad.errors.as, "Pick another name: row is already used");
    assert.equal(bad.errors.max, `Enter a whole number from 1 to ${FOR_EACH_MAX}`);
    const ident = effectFrom({ ...base, over: "transforms.p.x", as: "1x", inner: { key: "e1_item", kind: "create_row", table: "t2", values: { a: "x" } } }, ctx);
    assert.ok(!ident.ok && ident.errors.as === "Use letters, digits and underscores, not starting with a digit");
  });

  test("a for_each key too long for its derived inner key is refused with a message on the key", () => {
    const inner = { key: "x", kind: "create_row" as const, table: "t2", values: { a: "x" } };
    const of = (key: string) => effectFrom({ ...withKind({ key, kind: "create_row", table: "" }, "for_each"), over: "transforms.p.x", inner }, ctx);
    const long = of("a".repeat(59));
    assert.ok(!long.ok);
    assert.equal(long.errors.key, "Use at most 58 characters: the step inside adds _item");
    const fits = of("a".repeat(58));
    assert.ok(fits.ok && fits.value.effect?.key === `${"a".repeat(58)}_item`);
    assert.ok(CommitEffectSchema.safeParse(fits.ok ? fits.value : null).success);
  });

  test("the inner Run a step takes an id target and keeps its input", () => {
    const d = { ...withKind({ key: "e1", kind: "create_row", table: "" }, "for_each"), over: "transforms.p.x", inner: { key: "e1_item", kind: "fire_transition" as const, table: "t2", target: { id: "{{item.id}}" }, transitionKey: "replace", input: { note: "{{item.note}}" } } };
    const r = effectFrom(d, ctx);
    assert.ok(r.ok);
    assert.deepEqual(r.value.effect, { key: "e1_item", kind: "fire_transition", table: "t2", target: { id: "{{item.id}}" }, transitionKey: "replace", input: { note: "{{item.note}}" } });
    const empty = effectFrom({ ...d, inner: { ...d.inner, target: { id: "" } } }, ctx);
    assert.ok(!empty.ok && empty.errors["inner.target"] === "Enter the id of the row");
  });

  test("the List picker lists only list-of-object fields of this transition's function transforms", () => {
    const choices = forEachListChoices([
      { key: "plan", outputSchema: planOut as never },
      { key: "calc", outputSchema: { type: "object", "x-wb-type": "object", properties: { n: num } } as never },
      { key: "rule_t", outputSchema: null },
    ]);
    assert.deepEqual(
      choices.map((c) => [c.value, c.label]),
      [
        ["transforms.plan.old_rows", "plan → old rows"],
        ["transforms.plan.flat", "plan → flat"],
      ],
    );
    assert.deepEqual(Object.keys((choices[0].itemSchema.properties ?? {})), ["id", "note"]);
  });

  test("the inner field picker offers item.<field> and itemIndex", () => {
    const [choice] = forEachListChoices([{ key: "plan", outputSchema: planOut as never }]);
    assert.deepEqual(itemTokens("item", choice.itemSchema), ["{{item.id}}", "{{item.note}}", "{{itemIndex}}"]);
    assert.deepEqual(itemTokens("line", choice.itemSchema), ["{{line.id}}", "{{line.note}}", "{{itemIndex}}"]);
    assert.deepEqual(itemTokens("item", undefined), ["{{itemIndex}}"]);
  });
});

describe("[builder-ui] the input of a fired step (#970)", () => {
  const schema = { type: "object", "x-wb-type": "object", required: ["emi"], properties: { emi: { type: "string", "x-wb-type": "link", format: "uuid" }, reason: { type: "string", "x-wb-type": "text" }, count: { type: "number", "x-wb-type": "number" }, force: { type: "boolean", "x-wb-type": "checkbox" } } } as never;

  test("inputChoices names each input of the fired step's schema, with its type and whether it is required; no schema, no inputs", () => {
    assert.deepEqual(inputChoices(schema), [
      { key: "emi", type: "link", required: true },
      { key: "reason", type: "text", required: false },
      { key: "count", type: "number", required: false },
      { key: "force", type: "checkbox", required: false },
    ]);
    assert.deepEqual(inputChoices(null), []);
  });

  test("fireInputFromRows types a literal by the input's type, keeps a template and an expression, and keeps what is unchanged", () => {
    const out = fireInputFromRows({}, [{ column: "emi", text: "{{row.id}}" }, { column: "count", text: "3" }, { column: "force", text: "true" }, { column: "reason", text: "x", expr: false }], schema);
    assert.deepEqual(out.errors, {});
    assert.deepEqual(out.input, { emi: "{{row.id}}", count: 3, force: true, reason: "x" });
    const kept = fireInputFromRows({ count: { expr: { var: "item.n" } } }, [{ column: "count", text: "item.n", expr: true }], schema);
    assert.deepEqual(kept.input, { count: { expr: { var: "item.n" } } });
  });

  test("a name the step does not take, a repeat and a literal that does not fit are told per row", () => {
    const out = fireInputFromRows({}, [{ column: "nope", text: "x" }, { column: "count", text: "many" }, { column: "reason", text: "a" }, { column: "reason", text: "b" }], schema);
    assert.deepEqual(Object.keys(out.errors).map(Number), [0, 1, 3]);
    assert.match(out.errors[0]!, /not an input of this step/i);
    assert.match(out.errors[1]!, /number/i);
  });

  test("a fire_input problem of the server shows on the effect it names", () => {
    const problems = [{ code: "fire_input", severity: "error", path: "transitions.close.commitEffects.f.input.emi", message: "needs the input 'emi'" }] as never;
    assert.deepEqual(effectProblems(problems, "close", "f", 0).map((p) => p.message), ["needs the input 'emi'"]);
    assert.deepEqual(effectProblems(problems, "close", "g", 1), []);
  });

  test("effectFrom carries the input through", () => {
    const r = effectFrom({ key: "f", kind: "fire_transition", table: "t2", target: { id: "{{row.id}}" }, transitionKey: "go", input: { emi: "{{row.id}}" } }, ctx);
    assert.equal(r.ok, true);
    assert.deepEqual(r.ok && r.value.input, { emi: "{{row.id}}" });
  });
});
