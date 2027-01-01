import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CheckFailure, validateForm } from "./validate.ts";
import type { ServerChecks } from "./validate.ts";
import { verificationInputs } from "./evaluate.ts";
import type { FormDefinition, FormField } from "./types.ts";

const U1 = "11111111-1111-1111-1111-111111111111";
const U2 = "22222222-2222-2222-2222-222222222222";
const C1 = "c4000000-0000-0000-0000-000000000001";
const T1 = "t1";
const FN = { function_id: "f1", version: 1 } as unknown as NonNullable<FormField["rules"]>["function"];

const def = (fields: FormField[]): FormDefinition =>
  ({ schema_version: 3, settings: {}, sections: [{ id: "s1", fields }] }) as unknown as FormDefinition;

const verificationDef = def([
  { key: "dl_number", type: "text" },
  { key: "dob", type: "date" },
  {
    key: "dl_ok",
    type: "verification",
    rules: { operation: "mock.dl_verify", inputs: { dl_number: "{{form.dl_number}}", dob: "{{form.dob}}" } },
  },
] as FormField[]);

const groupDef = def([
  { key: "lines", type: "group", fields: [{ key: "code", type: "text", unique: true }] },
] as unknown as FormField[]);

describe("[forms] server-check hooks", () => {
  test("member hook runs only for a visible field with a value (hidden and empty are skipped)", async () => {
    const seen: string[] = [];
    await validateForm(
      def([{ key: "m", type: "member" }, { key: "h", type: "member", visible_if: false }, { key: "e", type: "member" }] as FormField[]),
      { m: U1, h: U2 },
      {},
      { member: async (ids) => (seen.push(...ids), new Set(ids)) },
    );
    assert.deepEqual(seen, [U1]);
  });

  test("member hook rejection gives the spec message; roles are passed", async () => {
    let roles: string[] | undefined;
    const r = await validateForm(def([{ key: "m", type: "member", rules: { roles: ["buyer"] } }] as FormField[]), { m: U1 }, {}, {
      member: async (_ids, rl) => ((roles = rl), new Set()),
    });
    assert.deepEqual(r.errors, { m: "Not a member of this workspace" });
    assert.deepEqual(roles, ["buyer"]);
  });

  test("link hook rejection and acceptance", async () => {
    const d = def([{ key: "v", type: "link", rules: { table: T1 } }] as FormField[]);
    const bad = await validateForm(d, { v: U1 }, {}, { link: async () => new Set() });
    assert.deepEqual(bad.errors, { v: "Record not found in this workspace" });
    let tbl = "";
    const ok = await validateForm(d, { v: U1 }, {}, { link: async (t, ids) => ((tbl = t), new Set(ids)) });
    assert.deepEqual(ok.errors, {});
    assert.equal(tbl, T1);
  });

  test("file hook message becomes the field error", async () => {
    const d = def([{ key: "f", type: "file" }] as FormField[]);
    const refs = [{ path: "a/b.pdf", name: "b.pdf", size: 10, mime: "application/pdf" }];
    assert.deepEqual((await validateForm(d, { f: refs }, {}, { file: async () => "File not found" })).errors, { f: "File not found" });
    assert.deepEqual((await validateForm(d, { f: refs }, {}, { file: async () => null })).errors, {});
  });

  test("computed function value replaces input and steers required_if", async () => {
    const r = await validateForm(
      def([
        { key: "total", type: "computed", rules: { function: FN } },
        { key: "why", type: "text", required_if: { ">": [{ var: "form.total" }, 100] } },
      ] as FormField[]),
      { total: 1 },
      {},
      { computeFunction: async () => 500 },
    );
    assert.equal(r.values.total, 500);
    assert.deepEqual(r.errors, { why: "Required" });
  });

  test("computed function without the hook keeps no value; null means no value", async () => {
    const d = def([{ key: "total", type: "computed", rules: { function: FN } }] as FormField[]);
    assert.deepEqual((await validateForm(d, { total: 1 }, {})).values, {});
    assert.deepEqual((await validateForm(d, {}, {}, { computeFunction: async () => null })).values, {});
  });

  test("computed fields evaluate in order: a later expression sees an earlier function value", async () => {
    const r = await validateForm(
      def([
        { key: "a", type: "computed", rules: { function: FN } },
        { key: "b", type: "computed", rules: { expression: { "+": [{ var: "form.a" }, 1] } } },
      ] as FormField[]),
      {},
      {},
      { computeFunction: async () => 5 },
    );
    assert.deepEqual(r.values, { a: 5, b: 6 });
  });

  test("a function sees earlier computed values in its scope", async () => {
    let scope: Record<string, unknown> = {};
    await validateForm(
      def([
        { key: "x", type: "number" },
        { key: "a", type: "computed", rules: { expression: { "+": [{ var: "form.x" }, 1] } } },
        { key: "b", type: "computed", rules: { function: FN } },
      ] as FormField[]),
      { x: 2 },
      {},
      { computeFunction: async (_f, s) => ((scope = s), 0) },
    );
    assert.deepEqual((scope.form as Record<string, unknown>).a, 3);
  });

  test("a failing hook becomes a field error, never a throw", async () => {
    const boom = async () => {
      throw new Error("db down");
    };
    const r = await validateForm(def([{ key: "m", type: "member" }, { key: "c", type: "computed", rules: { function: FN } }] as FormField[]), { m: U1 }, {}, {
      member: boom,
      computeFunction: boom,
    });
    assert.deepEqual(r.errors, { m: "Couldn't check this value", c: "Couldn't check this value" });
  });

  test("verification hook receives inputs rendered from overlaid values and may replace the value", async () => {
    let got: unknown;
    const r = await validateForm(
      verificationDef,
      { dl_number: "KA0120201234567", dob: "1990-01-01", dl_ok: { call_id: C1, ok: true } },
      {},
      { verification: async (_f, _v, inputs) => ((got = inputs), { ok: true, value: { call_id: C1, ok: true, at: "T" } }) },
    );
    assert.deepEqual(got, { dl_number: "KA0120201234567", dob: "1990-01-01" });
    assert.deepEqual(r.values.dl_ok, { call_id: C1, ok: true, at: "T" });
  });

  test("verification hook rejection gives its message", async () => {
    const r = await validateForm(verificationDef, { dl_number: "x", dob: "1990-01-01", dl_ok: { call_id: C1, ok: true } }, {}, {
      verification: async () => ({ ok: false, message: "Values changed after verification. Verify again" }),
    });
    assert.deepEqual(r.errors, { dl_ok: "Values changed after verification. Verify again" });
  });

  test("verificationInputs renders rules.inputs over the given scope", () => {
    const f = verificationDef.sections[0].fields[2];
    assert.deepEqual(verificationInputs(f, { form: { dl_number: "A", dob: "2000-01-01" } }), { dl_number: "A", dob: "2000-01-01" });
  });

  test("unique hook: top-level path, message, and only for unique fields", async () => {
    const d = def([{ key: "code", type: "text", unique: true }, { key: "other", type: "text" }] as unknown as FormField[]);
    const seen: string[] = [];
    const r = await validateForm(d, { code: "a", other: "b" }, {}, {
      unique: async (_f, p) => (seen.push(p), "Already used by VEN-0001"),
    });
    assert.deepEqual(seen, ["code"]);
    assert.deepEqual(r.errors, { code: "Already used by VEN-0001" });
  });

  test("group rows: unique hook sees path lines.1.code", async () => {
    const paths: string[] = [];
    await validateForm(groupDef, { lines: [{ code: "a" }, { code: "b" }] }, {}, { unique: async (_f, p) => (paths.push(p), null) });
    assert.deepEqual(paths, ["lines.0.code", "lines.1.code"]);
  });

  test("hooks are skipped when the shape check already failed", async () => {
    let called = false;
    const checks: ServerChecks = { member: async (ids) => ((called = true), new Set(ids)) };
    const r = await validateForm(def([{ key: "m", type: "member" }] as FormField[]), { m: "not-a-uuid" }, {}, checks);
    assert.equal(called, false);
    assert.deepEqual(r.errors, { m: "Not a member of this workspace" });
  });

  test("read_only and read_only_if fields skip the hooks", async () => {
    const seen: string[] = [];
    await validateForm(
      def([
        { key: "a", type: "member", read_only: true, default: U2 },
        { key: "b", type: "member", read_only_if: true, default: U2 },
        { key: "c", type: "member" },
      ] as unknown as FormField[]),
      { a: U1, b: U1, c: U1 },
      {},
      { member: async (ids) => (seen.push(...ids), new Set(ids)) },
    );
    assert.deepEqual(seen, [U1]);
  });

  test("computed functions in an invisible section are not run", async () => {
    let calls = 0;
    const d = {
      schema_version: 3,
      settings: {},
      sections: [
        { id: "s1", visible_if: false, fields: [{ key: "t", type: "computed", rules: { function: FN } }] },
        { id: "s2", fields: [{ key: "u", type: "computed", rules: { function: FN } }] },
      ],
    } as unknown as FormDefinition;
    const r = await validateForm(d, {}, {}, { computeFunction: async () => (calls++, 1) });
    assert.equal(calls, 1);
    assert.deepEqual(r.values, { u: 1 });
  });

  test("group-row computed function: item scope and error path", async () => {
    const d = def([
      { key: "lines", type: "group", fields: [{ key: "q", type: "number" }, { key: "c", type: "computed", rules: { function: FN } }] },
    ] as unknown as FormField[]);
    const items: unknown[] = [];
    const ok = await validateForm(d, { lines: [{ q: 2 }] }, {}, { computeFunction: async (_f, s) => (items.push(s.item), 9) });
    assert.deepEqual(items, [{ q: 2 }]);
    assert.deepEqual(ok.values, { lines: [{ q: 2, c: 9 }] });
    const bad = await validateForm(d, { lines: [{ q: 2 }] }, {}, { computeFunction: async () => { throw new Error("x"); } });
    assert.deepEqual(bad.errors, { "lines.0.c": "Couldn't check this value" });
  });

  test("rows past max_rows run no hooks and no function overlays", async () => {
    let calls = 0;
    const d = def([
      { key: "lines", type: "group", rules: { max_rows: 1 }, fields: [{ key: "code", type: "text", unique: true }, { key: "c", type: "computed", rules: { function: FN } }] },
    ] as unknown as FormField[]);
    const r = await validateForm(d, { lines: [{ code: "a" }, { code: "b" }, { code: "c" }] }, {}, {
      unique: async () => (calls++, null),
      computeFunction: async () => (calls++, 1),
    });
    assert.equal(calls, 0);
    assert.deepEqual(r.errors, { lines: "At most 1 rows" });
  });

  test("hook work is capped at 500 rows when max_rows is unset (fails closed)", async () => {
    let calls = 0;
    const d = def([{ key: "lines", type: "group", fields: [{ key: "code", type: "text", unique: true }] }] as unknown as FormField[]);
    const rows = Array.from({ length: 501 }, (_, i) => ({ code: `c${i}` }));
    const r = await validateForm(d, { lines: rows }, {}, { unique: async () => (calls++, null) });
    assert.equal(calls, 0);
    assert.deepEqual(r.errors, { lines: "At most 500 rows" });
  });

  test("a row with a shape error runs no hooks for that row", async () => {
    const seen: string[] = [];
    const d = def([
      { key: "lines", type: "group", fields: [{ key: "code", type: "text", unique: true }, { key: "n", type: "number" }] },
    ] as unknown as FormField[]);
    const r = await validateForm(d, { lines: [{ code: "a", n: "x" }, { code: "b", n: 1 }] }, {}, {
      unique: async (_f, p) => (seen.push(p), null),
    });
    assert.deepEqual(seen, ["lines.1.code"]);
    assert.deepEqual(r.errors, { "lines.0.n": "Must be a number" });
  });

  test("link with a link hook but no resolvable table fails closed", async () => {
    let called = false;
    const r = await validateForm(def([{ key: "v", type: "link" }] as FormField[]), { v: U1 }, {}, {
      link: async (_t, ids) => ((called = true), new Set(ids)),
    });
    assert.equal(called, false);
    assert.deepEqual(r.errors, { v: "Record not found in this workspace" });
  });

  test("malformed hook results become the check error, never a throw", async () => {
    const bad = (async () => 5) as never;
    const r = await validateForm(
      def([
        { key: "m", type: "member" },
        { key: "l", type: "link", rules: { table: T1 } },
        { key: "f", type: "file" },
        { key: "u", type: "text", unique: true },
      ] as unknown as FormField[]),
      { m: U1, l: U1, f: [{ path: "a", name: "a", size: 1, mime: "x/y" }], u: "z" },
      {},
      { member: bad, link: bad, file: bad, unique: bad },
    );
    assert.deepEqual(r.errors, {
      m: "Couldn't check this value",
      l: "Couldn't check this value",
      f: "Couldn't check this value",
      u: "Couldn't check this value",
    });
    const v = await validateForm(verificationDef, { dl_number: "x", dob: "1990-01-01", dl_ok: { call_id: C1, ok: true } }, {}, {
      verification: (async () => ({ nope: 1 })) as never,
    });
    assert.deepEqual(v.errors, { dl_ok: "Couldn't check this value" });
  });

  test("a CheckFailure from computeFunction carries its own message; any other error keeps the generic one", async () => {
    const d = def([{ key: "a", type: "computed", rules: { function: FN } }, { key: "b", type: "computed", rules: { function: FN } }] as FormField[]);
    const r = await validateForm(d, {}, {}, {
      computeFunction: async (f) => {
        if (f.key === "a") throw new CheckFailure("Couldn't compute this value");
        throw new Error("boom");
      },
    });
    assert.deepEqual(r.errors, { a: "Couldn't compute this value", b: "Couldn't check this value" });
  });

  test("the file hook is told which field the refs belong to", async () => {
    let key = "";
    await validateForm(def([{ key: "f", type: "file" }] as FormField[]), { f: [{ path: "a", name: "a", size: 1, mime: "x/y" }] }, {}, {
      file: async (_refs, field) => ((key = field.key), null),
    });
    assert.equal(key, "f");
  });

  test("a file hook may return the refs to keep (size and type as stored)", async () => {
    const stored = [{ path: "a", name: "a", size: 99, mime: "text/plain" }];
    const r = await validateForm(def([{ key: "f", type: "file" }] as FormField[]), { f: [{ path: "a", name: "a", size: 1, mime: "text/plain" }] }, {}, {
      file: async () => stored,
    });
    assert.deepEqual(r.values, { f: stored });
  });
});

describe("[forms] verification is never read-only", () => {
  const ro = (extra: Record<string, unknown>) =>
    def([
      { key: "skip", type: "checkbox" },
      { key: "x", type: "text" },
      { key: "dl_ok", type: "verification", rules: { operation: "mock.dl_verify" }, ...extra },
    ] as unknown as FormField[]);
  const hook = (calls: unknown[]): ServerChecks => ({
    verification: async (_f, v) => (calls.push(v), { ok: false, message: "Verification failed. Verify again" }),
  });
  const forged = { call_id: C1, ok: true };
  for (const [name, extra] of [
    ["read_only_if driven by form.skip", { read_only_if: { "==": [{ var: "form.skip" }, true] } }],
    ["read_only with a default", { read_only: true, default: forged }],
    ["prefill from form.x", { prefill: "form.x" }],
  ] as const) {
    test(`${name}: the hook still runs on the submitted value`, async () => {
      const calls: unknown[] = [];
      const r = await validateForm(ro(extra), { skip: true, x: "forged", dl_ok: { call_id: U1, ok: true } }, {}, hook(calls));
      assert.deepEqual(calls, [{ call_id: U1, ok: true }]);
      assert.deepEqual(r.errors, { dl_ok: "Verification failed. Verify again" });
    });
    test(`${name}: a malformed submitted value fails the shape check`, async () => {
      const r = await validateForm(ro(extra), { skip: true, x: "forged", dl_ok: { ok: true } }, {}, hook([]));
      assert.ok(r.errors.dl_ok);
    });
  }
});
