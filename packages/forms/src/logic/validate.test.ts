import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO } from "@wb/types";
import cases from "./cases.json" with { type: "json" };
import { resolveDefinition } from "./columns.ts";
import { formDefinitionSchema, unknownLogicOps } from "./schema.ts";
import { usesNewOps } from "./rule-eval.ts";
import type { RuleSource } from "./rule-eval.ts";
import type { FormDefinition, FormErrors, FormField, FormRoot } from "./types.ts";
import { MAX_PATTERN_INPUT_LENGTH, validateForm } from "./validate.ts";

type Case = {
  name: string;
  definition: FormDefinition;
  /** Columns of the form's table: the runner resolves the definition against them (the service does the same). */
  columns?: ColumnDTO[];
  input: Record<string, unknown>;
  root: FormRoot;
  /** The clock (ISO instant) and workspace time zone for today/now; default the real clock and UTC. */
  now?: string;
  time_zone?: string;
  expect_values: Record<string, unknown> | null;
  /** `{{today}}` is the date of `now` in `time_zone`. */
  expect_errors: FormErrors;
  /** Needs server checks: run by the service suite (Tasks 9–10) with `server_fixtures`. */
  server_only?: boolean;
  /** Rows inserted for the case: integration_calls, workspace_members updates, table rows, workflow_runs. */
  server_fixtures?: { calls: unknown[]; members: unknown[]; rows: unknown[]; runs: unknown[] };
};

const ALL = cases as unknown as Case[];

function todayIn(now: Date, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}`;
}

function expandToday(errors: FormErrors, now: Date, timeZone: string): FormErrors {
  const today = todayIn(now, timeZone);
  return Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, v.replaceAll("{{today}}", today)]));
}

describe("[forms] validator cases (browser-safe)", () => {
  for (const c of ALL.filter((x) => !x.server_only)) {
    test(c.name, async () => {
      const now = c.now ? new Date(c.now) : new Date();
      const def = c.columns ? resolveDefinition(c.definition, c.columns) : c.definition;
      const r = await validateForm(def, c.input, c.root, { now: c.now ? now : undefined, timeZone: c.time_zone });
      assert.deepEqual(r.errors, expandToday(c.expect_errors, now, c.time_zone ?? "UTC"));
      if (c.expect_values) assert.deepEqual(r.values, c.expect_values);
    });
  }
});

describe("[forms] validator cases file", () => {
  // The validator must stay safe on definitions publish would refuse; these cases pin that on purpose.
  const INVALID_ON_PURPOSE = new Set(["invalid pattern is treated as no pattern"]);
  test("every case is schema_version 3 and parses (except the deliberately invalid ones)", () => {
    for (const c of ALL) {
      assert.equal((c.definition as { schema_version: unknown }).schema_version, 3, c.name);
      if (INVALID_ON_PURPOSE.has(c.name)) continue;
      const r = formDefinitionSchema.safeParse(c.definition);
      assert.ok(r.success, `${c.name}: ${r.success ? "" : JSON.stringify(r.error.issues)}`);
    }
  });
  test("server_only cases carry server_fixtures and no SQL", () => {
    for (const c of ALL.filter((x) => x.server_only)) {
      assert.deepEqual(Object.keys(c.server_fixtures ?? {}).sort(), ["calls", "members", "rows", "runs"], c.name);
      assert.equal(JSON.stringify(c).includes("_sql"), false, c.name);
    }
  });
  test("no v2 names left: record_link, root context, row scope in groups", () => {
    const text = JSON.stringify(ALL);
    assert.equal(text.includes("record_link"), false);
    assert.equal(/"var":"row\./.test(text), false);
    for (const c of ALL) assert.equal("context" in (c.root ?? {}), false, c.name);
  });
});

const def = (fields: FormField[]): FormDefinition => ({
  schema_version: 3,
  settings: { store_at: null, submit_label: "Submit", layout: "single" },
  sections: [{ id: "s1", title: "", description: null, columns: 1, visible_if: null, fields }],
  actions: [],
});
const U1 = "11111111-1111-1111-1111-111111111111";
const U2 = "22222222-2222-2222-2222-222222222222";

describe("[forms] validateForm today/now across time zones", () => {
  const dateMin = def([{ key: "d", type: "date", rules: { min: "today" } }]);
  const dateMax = def([{ key: "d", type: "date", rules: { max: "today" } }]);
  const at = new Date("2026-09-27T20:00:00Z");

  test("[Review Focus 2] Asia/Kolkata at 20:00Z: today is the next calendar day", async () => {
    assert.deepEqual((await validateForm(dateMin, { d: "2026-09-27" }, {}, { now: at, timeZone: "Asia/Kolkata" })).errors, { d: "Must be at least 2026-09-28" });
    assert.deepEqual((await validateForm(dateMin, { d: "2026-09-28" }, {}, { now: at, timeZone: "Asia/Kolkata" })).errors, {});
  });
  test("default time zone is UTC", async () => {
    assert.deepEqual((await validateForm(dateMin, { d: "2026-09-27" }, {}, { now: at })).errors, {});
    assert.deepEqual((await validateForm(dateMin, { d: "2026-09-26" }, {}, { now: at })).errors, { d: "Must be at least 2026-09-27" });
  });
  test("a zone behind UTC: max today in America/Los_Angeles", async () => {
    const early = new Date("2026-09-28T03:00:00Z");
    assert.deepEqual((await validateForm(dateMax, { d: "2026-09-28" }, {}, { now: early, timeZone: "America/Los_Angeles" })).errors, { d: "Must be at most 2026-09-27" });
    assert.deepEqual((await validateForm(dateMax, { d: "2026-09-28" }, {}, { now: early })).errors, {});
  });
  test("an unknown time zone falls back to UTC", async () => {
    assert.deepEqual((await validateForm(dateMin, { d: "2026-09-27" }, {}, { now: at, timeZone: "Mars/Olympus" })).errors, {});
  });
  test("an invalid clock counts as the real clock (never throws)", async () => {
    const r = await validateForm(dateMin, { d: "2000-01-01" }, {}, { now: new Date(NaN), timeZone: "Asia/Kolkata" });
    assert.match(r.errors.d ?? "", /^Must be at least \d{4}-\d{2}-\d{2}$/);
  });
  test("datetime min/max now use serverChecks.now; no zone means UTC", async () => {
    const min = def([{ key: "t", type: "datetime", rules: { min: "now" } }]);
    const max = def([{ key: "t", type: "datetime", rules: { max: "now" } }]);
    const run = async (d: FormDefinition, t: string) => (await validateForm(d, { t }, {}, { now: at, timeZone: "Asia/Kolkata" })).errors;
    assert.deepEqual(await run(min, "2026-09-27T19:59:59Z"), { t: "Can't be in the past" });
    assert.deepEqual(await run(min, "2026-09-28T01:29:00+05:30"), { t: "Can't be in the past" });
    assert.deepEqual(await run(min, "2026-09-27T20:00:00"), {});
    assert.deepEqual(await run(max, "2026-09-27T20:00:01"), { t: "Can't be in the future" });
    assert.deepEqual(await run(max, "2026-09-28T01:30:00+05:30"), {});
  });
});

describe("[forms] validateForm shape checks without server hooks", () => {
  test("member and link ids are uuids; accepted without hooks", async () => {
    const d = def([{ key: "m", type: "member" }, { key: "l", type: "link", rules: { table: "vendors" } }]);
    assert.deepEqual(await validateForm(d, { m: U1, l: U2 }, {}), { values: { m: U1, l: U2 }, errors: {} });
    assert.deepEqual((await validateForm(d, { m: "x", l: "y" }, {})).errors, { m: "Not a member of this workspace", l: "Record not found in this workspace" });
  });
  test("run-local link with multiple takes an array; a single link refuses several ids", async () => {
    const many = def([{ key: "l", type: "link", rules: { table: "vendors", multiple: true } }]);
    assert.deepEqual((await validateForm(many, { l: U1 }, {})).values, { l: [U1] });
    const one = def([{ key: "l", type: "link", rules: { table: "vendors" } }]);
    assert.deepEqual((await validateForm(one, { l: [U1, U2] }, {})).errors, { l: "Pick one record" });
    assert.deepEqual((await validateForm(one, { l: [U1] }, {})).values, { l: U1 });
  });
  test("verification value is {call_id: uuid, ok: true}", async () => {
    const d = def([{ key: "v", type: "verification", rules: { operation: "mock.dl_verify" } }]);
    assert.deepEqual((await validateForm(d, { v: { call_id: U1, ok: true, extra: 1 } }, {})).values, { v: { call_id: U1, ok: true } });
    for (const v of [{ call_id: "nope", ok: true }, { call_id: U1, ok: false }, { ok: true }, "x", [U1]]) {
      assert.deepEqual((await validateForm(d, { v }, {})).errors, { v: "Verification failed. Verify again" }, JSON.stringify(v));
    }
  });
  test("files are [{path, name, size, mime}] within max_files, accept and max_size_mb", async () => {
    const ref = { path: "aaaaaaaa-0000-0000-0000-000000000001/a.pdf", name: "a.pdf", size: 1000, mime: "application/pdf" };
    const d = def([{ key: "f", type: "file", rules: { max_files: 2, accept: ["application/", "image/"], max_size_mb: 1 } }]);
    assert.deepEqual((await validateForm(d, { f: [{ ...ref, junk: true }] }, {})).values, { f: [ref] });
    assert.deepEqual((await validateForm(d, { f: [ref, ref, ref] }, {})).errors, { f: "At most 2 files" });
    assert.deepEqual((await validateForm(d, { f: [{ ...ref, mime: "text/plain" }] }, {})).errors, { f: "File type not allowed" });
    assert.deepEqual((await validateForm(d, { f: [{ ...ref, size: 2 * 1048576 }] }, {})).errors, { f: "File is too large" });
    for (const f of ["not-an-array", [{ path: ref.path }], [{ ...ref, size: "1" }], [null]]) {
      assert.deepEqual((await validateForm(d, { f }, {})).errors, { f: "File not found" }, JSON.stringify(f));
    }
  });
  test("checkbox is strictly boolean", async () => {
    const d = def([{ key: "c", type: "checkbox" }]);
    assert.deepEqual((await validateForm(d, { c: false }, {})).values, { c: false });
    assert.deepEqual((await validateForm(d, { c: "yes" }, {})).errors, { c: "Must be true or false" });
  });
  test("numbers: ASCII numeric strings are coerced, others refused", async () => {
    const d = def([{ key: "n", type: "number" }]);
    assert.deepEqual((await validateForm(d, { n: " -12.50 " }, {})).values, { n: -12.5 });
    for (const n of ["1e3", "١٢", "0x10", true, {}]) assert.deepEqual((await validateForm(d, { n }, {})).errors, { n: "Must be a number" }, String(n));
  });
  test("a function-computed field has no value without the hook", async () => {
    const d = def([{ key: "total", type: "computed", rules: { function: { functionId: U1, versionId: U2, bindings: [] } } }]);
    assert.deepEqual(await validateForm(d, { total: 5 }, {}), { values: {}, errors: {} });
  });
});

describe("[forms] validateForm never throws for JSON input", () => {
  test("any input shape, root and value gives errors, not exceptions", async () => {
    const types = ["text", "phone", "url", "number", "date", "datetime", "select", "multiselect", "checkbox", "file", "member", "link", "location", "group", "computed", "verification"] as const;
    const values: unknown[] = [null, "", " ", "x", 0, 1.5, true, [], [null], [[1]], {}, { a: 1 }, [{}], JSON.parse('{"__proto__":{"x":1}}')];
    for (const type of types) {
      const d = def([{ key: "f", type, required_if: { var: "form.f" }, rules: { pattern: "([", options: [{ value: "a" }] }, fields: [{ key: "s", type: "text" }] }]);
      for (const v of values) for (const input of [{ f: v }, v]) for (const root of [null, {}, "x", { run: null, row: null }]) {
        const r = await validateForm(d, input as Record<string, unknown>, root as FormRoot);
        assert.equal(typeof r.errors, "object", `${type} ${JSON.stringify(v)}`);
      }
    }
  });
});

describe("[forms] validateForm values for planFormWrites", () => {
  test("an empty visible editable field is null; hidden, read-only, invisible and unknown keys are left out", async () => {
    const d = def([
      { key: "a", type: "text" },
      { key: "b", type: "text", visible_if: { "==": [{ var: "form.a" }, "x"] } },
      { key: "h", type: "text", hidden: true },
      { key: "r", type: "text", read_only: true },
      { key: "gone", type: "text", visible_if: false },
    ]);
    assert.deepEqual((await validateForm(d, { a: "", gone: "x", junk: 1 }, {})).values, { a: null });
    assert.deepEqual((await validateForm(d, { a: "x", b: "", r: "forged" }, {})).values, { a: "x", b: null });
  });
  test("a hidden section is neither validated nor saved", async () => {
    const d: FormDefinition = { ...def([{ key: "a", type: "text", required: true }]) };
    d.sections[0].visible_if = { "==": [{ var: "actor.role" }, "admin"] };
    assert.deepEqual(await validateForm(d, { a: "x" }, { actor: { id: U1, role: "member", roles: ["member"], attributes: {} } }), { values: {}, errors: {} });
  });
  test("group rows keep only their fields and use item scope", async () => {
    const d = def([{ key: "lines", type: "group", fields: [{ key: "qty", type: "number" }, { key: "note", type: "text", visible_if: { ">": [{ var: "item.qty" }, 1] } }] }]);
    const r = await validateForm(d, { lines: [{ qty: "2", note: "n", x: 1 }, { qty: 1, note: "hidden" }] }, {});
    assert.deepEqual(r, { values: { lines: [{ qty: 2, note: "n" }, { qty: 1 }] }, errors: {} });
  });
  test("prefill from run.context and row", async () => {
    const d = def([
      { key: "note", type: "text", read_only: true, prefill: "run.context.approval.note" },
      { key: "amount", type: "number", read_only: true, prefill: "row.amount", default: 1 },
    ]);
    const root: FormRoot = { row: {}, run: { id: U1, status: "running", state: null, context: { approval: { note: "ok" } } } };
    assert.deepEqual((await validateForm(d, {}, root)).values, { note: "ok", amount: 1 });
  });
});

describe("[forms] validateForm review fixes", () => {
  test("a link value in the row read shape (LinkRef) counts as its id", async () => {
    const one = def([{ key: "l", type: "link", column: "l", rules: { table: "vendors" } }]);
    assert.deepEqual(await validateForm(one, { l: { id: U1, title: "VEN-0001" } }, {}), { values: { l: U1 }, errors: {} });
    const many = def([{ key: "l", type: "link", rules: { table: "vendors", multiple: true } }]);
    assert.deepEqual((await validateForm(many, { l: [{ id: U1, title: null }, U2] }, {})).values, { l: [U1, U2] });
    assert.deepEqual((await validateForm(one, { l: { id: "x" } }, {})).errors, { l: "Record not found in this workspace" });
    // member values are user ids only
    assert.deepEqual((await validateForm(def([{ key: "m", type: "member" }]), { m: { id: U1 } }, {})).errors, { m: "Not a member of this workspace" });
  });
  test("select and multiselect keep the option's own value", async () => {
    const d = def([
      { key: "s", type: "select", rules: { options: [{ value: "1" }, { value: 2 }] } },
      { key: "m", type: "multiselect", rules: { options: [{ value: "1" }, { value: 2 }] } },
    ]);
    assert.deepEqual((await validateForm(d, { s: 1, m: [1, "2"] }, {})).values, { s: "1", m: ["1", 2] });
  });
  test("a field without a known type (its column vanished) is dropped, never passed through", async () => {
    const d = def([{ key: "gone", required: true } as unknown as FormField, { key: "a", type: "text" }]);
    assert.deepEqual(await validateForm(d, { gone: { anything: 1 }, a: "x" }, {}), { values: { a: "x" }, errors: {} });
  });
});

describe("[forms] pattern safety at validation time", () => {
  const textDef = (pattern: string): FormDefinition =>
    ({ schema_version: 3, settings: {}, sections: [{ id: "s1", fields: [{ key: "t", type: "text", rules: { pattern } }] }] }) as unknown as FormDefinition;

  test("input longer than the cap is refused before the pattern runs (a nasty pattern cannot hang the request)", async () => {
    const started = Date.now();
    const r = await validateForm(textDef("^(a+)+$"), { t: `${"a".repeat(MAX_PATTERN_INPUT_LENGTH + 1)}b` }, {});
    assert.deepEqual(r.errors, { t: "Too long" });
    assert.ok(Date.now() - started < 1000);
  });
  test("a pattern the publish guard calls unsafe never runs on a short input either", async () => {
    const started = Date.now();
    const r = await validateForm(textDef("^(a+)+$"), { t: `${"a".repeat(40)}b` }, {});
    assert.deepEqual(r.errors, {});
    assert.ok(Date.now() - started < 1000);
  });
  test("a safe pattern still applies within the cap", async () => {
    assert.deepEqual((await validateForm(textDef("^[a-z]+$"), { t: "abc1" }, {})).errors, { t: "Invalid format" });
    assert.deepEqual((await validateForm(textDef("^[a-z]+$"), { t: "abc" }, {})).errors, {});
  });
  test("text without a pattern is not capped by it", async () => {
    const d = { schema_version: 3, settings: {}, sections: [{ id: "s1", fields: [{ key: "t", type: "textarea" }] }] } as unknown as FormDefinition;
    assert.deepEqual((await validateForm(d, { t: "x".repeat(MAX_PATTERN_INPUT_LENGTH * 3) }, {})).errors, {});
  });
});

// ---- Track R Task 57: rule calls in form logic ----------------------------------------------------------------------------------
const allowance = (limit: number) => ({
  kind: "expression" as const,
  inputs: { grade: { type: "text", required: true } },
  params: {},
  output: { type: "number" },
  tests: [],
  body: { if: [{ "==": [{ var: "grade" }, "A"] }, limit, 200] },
});
/** `expense_allowance` v1 (450 from 2026-01-01) and v2 (900 from 2026-06-01). */
const RULES: RuleSource = {
  resolve(key, opts) {
    if (key !== "expense_allowance") return null;
    const pick = opts.version ?? ((opts.asOf ?? "") >= "2026-06-01" ? 2 : 1);
    if (pick === 2 && (opts.version !== undefined || (opts.asOf ?? "") >= "2026-06-01")) return { key, versionNo: 2, definition: allowance(900) } as never;
    return { key, versionNo: 1, definition: allowance(450) } as never;
  },
  exists: (key) => key === "expense_allowance",
};
const CALL = { rule: ["expense_allowance", { grade: { var: "form.grade" } }] };
const expenseForm = (settings: Record<string, unknown> = {}): FormDefinition => ({
  ...def([
    { key: "grade", type: "text" },
    { key: "amount", type: "number" },
    { key: "claim_date", type: "date" },
    { key: "justification", type: "text", required_if: { ">": [{ var: "form.amount" }, CALL] } },
  ]),
  settings: { store_at: null, submit_label: "Submit", layout: "single", ...settings },
});

describe("[rules] validateForm with rule calls", () => {
  test("[rules] required_if over the allowance makes justification required over 450", async () => {
    const d = expenseForm();
    const over = await validateForm(d, { grade: "A", amount: 500 }, {}, {}, { rules: RULES, asOf: "2026-03-01" });
    assert.deepEqual(over.errors, { justification: "Required" });
    const under = await validateForm(d, { grade: "A", amount: 400 }, {}, {}, { rules: RULES, asOf: "2026-03-01" });
    assert.deepEqual(under.errors, {});
  });
  test("[rules] asOf picks the version of the rule", async () => {
    const d = expenseForm();
    const later = await validateForm(d, { grade: "A", amount: 500 }, {}, {}, { rules: RULES, asOf: "2026-07-01" });
    assert.deepEqual(later.errors, {});
  });
  test("[rules] fails closed: a rule that cannot run is a form error and quotes nothing", async () => {
    const d = expenseForm();
    for (const opts of [{}, { rules: { resolve: () => null, exists: () => false } as RuleSource, asOf: "2026-03-01" }]) {
      const r = await validateForm(d, { grade: "secret-123", amount: 500 }, {}, {}, opts);
      assert.equal(typeof r.errors._form, "string");
      assert.equal(JSON.stringify(r.errors).includes("secret-123"), false);
      assert.equal(JSON.stringify(r.errors).includes("expense_allowance"), false);
    }
  });
  test("[rules] lenient (browser) mode treats a rule call as unknown instead of failing the form", async () => {
    const d = expenseForm();
    const r = await validateForm(d, { grade: "A", amount: 5000 }, {}, {}, { lenient: true });
    assert.deepEqual(r.errors, {}); // not required (the server decides), and no _form error
    assert.equal(r.values.amount, 5000);
    // with rules supplied, lenient changes nothing
    const withRules = await validateForm(d, { grade: "A", amount: 500 }, {}, {}, { rules: RULES, asOf: "2026-03-01", lenient: true });
    assert.deepEqual(withRules.errors, { justification: "Required" });
  });
  test("[rules] a computed field can call a rule, and a submitted value for it is ignored", async () => {
    const d = def([
      { key: "grade", type: "text" },
      { key: "limit", type: "computed", rules: { expression: CALL } },
    ]);
    const r = await validateForm(d, { grade: "A", limit: 1 }, {}, {}, { rules: RULES, asOf: "2026-03-01" });
    assert.deepEqual(r.errors, {});
    assert.equal(r.values.limit, 450);
  });
  test("[rules] a visible_if rule call hides the field and drops its value", async () => {
    const d = def([
      { key: "grade", type: "text" },
      { key: "amount", type: "number", visible_if: { "<": [CALL, 100] } },
    ]);
    const r = await validateForm(d, { grade: "A", amount: 5 }, {}, {}, { rules: RULES, asOf: "2026-03-01" });
    assert.equal("amount" in r.values, false);
  });
  test("[rules] expressions without new operators answer the same with or without the option", async () => {
    const d = def([
      { key: "a", type: "number" },
      { key: "b", type: "text", required_if: { ">": [{ var: "form.a" }, 5] } },
    ]);
    const plain = await validateForm(d, { a: 9 }, {});
    const withOpt = await validateForm(d, { a: 9 }, {}, {}, { rules: RULES, asOf: "2026-03-01" });
    assert.deepEqual(withOpt, plain);
    assert.deepEqual(plain.errors, { b: "Required" });
  });
  test("[rules] the schema accepts rule calls, as_of_field and save, and still rejects unknown operators", () => {
    const ok = formDefinitionSchema.safeParse(expenseForm({ as_of_field: "claim_date", save: "change" }));
    assert.equal(ok.success, true);
    assert.equal(formDefinitionSchema.safeParse(expenseForm({ save: "sometimes" })).success, false);
    const bad = formDefinitionSchema.safeParse(def([{ key: "a", type: "text", visible_if: { nope: [1] } }]));
    assert.equal(bad.success, false);
    // an input name that looks like an operator is an input name, not an operator
    const named = { rule: ["expense_allowance", { regexx: { var: "form.grade" } }] };
    assert.equal(formDefinitionSchema.safeParse(def([{ key: "a", type: "text", visible_if: named }])).success, true);
    assert.deepEqual(unknownLogicOps({ and: [{ "==": [1, 1] }, { foo: [] }] }), ["foo"]);
    assert.deepEqual(unknownLogicOps({ foo: [] }, new Set(["foo"])), []);
  });
  test("[rules] usesNewOps", () => {
    assert.equal(usesNewOps(CALL), true);
    assert.equal(usesNewOps({ ">": [{ var: "a" }, 1] }), false);
  });
});
