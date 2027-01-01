import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clientErrors, flattenFieldErrors, formResolver, toFieldErrors } from "./resolver.ts";
import { ruleSourceFromVersions } from "../logic/rule-eval.ts";
import { def, groupDef } from "./test-fixtures.ts";

const OPTS = { fields: {}, shouldUseNativeValidation: false } as never;

describe("[forms] form resolver", () => {
  test("toFieldErrors nests paths and keeps container messages under root", () => {
    const nested = toFieldErrors({ lines: "Add at least 2 rows", "lines.0.qty": "Required", amount: "Too big" }) as Record<string, any>;
    assert.equal(nested.amount.message, "Too big");
    assert.equal(nested.lines.root.message, "Add at least 2 rows");
    assert.equal(nested.lines["0"].qty.message, "Required");
  });

  test("flattenFieldErrors is the inverse", () => {
    const flat = { lines: "Add at least 2 rows", "lines.0.qty": "Required", "lines.2.name": "Too short", amount: "Too big" };
    assert.deepEqual(flattenFieldErrors(toFieldErrors(flat)), flat);
  });

  test("formResolver runs the shared validator on a v3 definition", async () => {
    const resolver = formResolver(def([{ key: "amount", type: "number", required: true, rules: { min: 1 } }]), {});
    const bad = await resolver({ amount: 0 }, undefined, OPTS);
    assert.deepEqual(flattenFieldErrors(bad.errors), { amount: "Must be at least 1" });
    const good = await resolver({ amount: 5 }, undefined, OPTS);
    assert.deepEqual(good.errors, {});
    assert.deepEqual(good.values, { amount: 5 });
  });
});

describe("[forms] renderer runtime (node)", () => {
  test("resolver runs validateForm without server hooks and maps group paths", async () => {
    const r = await formResolver(groupDef, {}, { timeZone: "UTC" })({ lines: [{ qty: 0 }] }, undefined, {} as never);
    assert.equal((r.errors as Record<string, any>).lines?.[0]?.qty?.message, "Must be at least 1");
  });

  test("resolver takes today in the workspace time zone, like the server", async () => {
    // 2026-09-27T20:00Z is already 2026-09-28 in Asia/Kolkata (Review Focus #2).
    const d = def([{ key: "due", type: "date", rules: { min: "today" } }]);
    const now = () => new Date("2026-09-27T20:00:00Z");
    const kolkata = formResolver(d, {}, { timeZone: "Asia/Kolkata", now });
    assert.deepEqual(flattenFieldErrors((await kolkata({ due: "2026-09-27" }, undefined, OPTS)).errors), { due: "Must be at least 2026-09-28" });
    assert.deepEqual((await kolkata({ due: "2026-09-28" }, undefined, OPTS)).errors, {});
    const utc = formResolver(d, {}, { timeZone: "UTC", now });
    assert.deepEqual((await utc({ due: "2026-09-27" }, undefined, OPTS)).errors, {});
  });

  test("[rules] carried rules make a rule-calling expression evaluate in the browser; without them it stays unknown", async () => {
    const rule = (limit: number) => ({
      kind: "expression",
      inputs: { grade: { type: "text", required: true } },
      params: {},
      output: { type: "number" },
      tests: [],
      body: { if: [{ "==": [{ var: "grade" }, "A"] }, limit, 200] },
    });
    const d = def([
      { key: "grade", type: "text" },
      { key: "amount", type: "number" },
      { key: "why", type: "text", required_if: { ">": [{ var: "form.amount" }, { rule: ["cap", { grade: { var: "form.grade" } }] }] } },
    ]);
    const values = { grade: "A", amount: 500 };
    assert.deepEqual(await clientErrors(d, values, {}), {}, "no rules: unknown, so not required");
    const carried = [
      { key: "cap", versionNo: 1, effectiveFrom: "2020-01-01", definition: rule(450) },
      { key: "cap", versionNo: 2, effectiveFrom: "2999-01-01", definition: rule(900) },
    ];
    assert.deepEqual(await clientErrors(d, values, {}, { rules: carried }), { why: "Required" }, "v1 is in force today");
    const withAsOf = { ...d, settings: { ...d.settings, as_of_field: "when" } } as typeof d;
    assert.deepEqual(await clientErrors(withAsOf, values, {}, { rules: carried }), {}, "as_of_field set: the browser can't pick the version, stays lenient");
    assert.equal(ruleSourceFromVersions(carried).resolve("cap", { asOf: "2999-02-01" })?.versionNo, 2);
    assert.equal(ruleSourceFromVersions(carried).resolve("cap", { asOf: "2019-01-01" }), null);
  });
});
