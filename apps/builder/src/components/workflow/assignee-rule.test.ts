import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AssigneeRule, ColumnDTO } from "@wb/types";
import { draftOfRule, emptyRuleDraft, memberColumns, ruleOfDraft, sameRule, takesRule } from "./assignee-rule.ts";

const col = (key: string, type: string, deletedAt: string | null = null) => ({ key, type, deletedAt }) as unknown as ColumnDTO;

describe("[builder-ui] state assignee rule form", () => {
  test("no rule is the empty draft and saves as null", () => {
    assert.deepEqual(draftOfRule(null), emptyRuleDraft());
    assert.deepEqual(ruleOfDraft(emptyRuleDraft()), { ok: true, rule: null });
  });

  test("a role rule round-trips through the draft, with and without a fallback role", () => {
    const plain: AssigneeRule = { kind: "role", roleKey: "reviewer", onEmpty: { kind: "unassigned" } };
    const fallback: AssigneeRule = { kind: "role", roleKey: "reviewer", onEmpty: { kind: "role", roleKey: "admin" } };
    for (const r of [plain, fallback]) assert.deepEqual(ruleOfDraft(draftOfRule(r)), { ok: true, rule: r });
  });

  test("a column rule carries columnKey and no roleKey (the server refuses both)", () => {
    const r: AssigneeRule = { kind: "column", columnKey: "owner", onEmpty: { kind: "unassigned" } };
    const out = ruleOfDraft(draftOfRule(r));
    assert.deepEqual(out, { ok: true, rule: r });
    assert.ok(out.ok && out.rule && !("roleKey" in out.rule));
  });

  test("an unfinished draft says what is missing instead of saving", () => {
    assert.deepEqual(ruleOfDraft({ ...emptyRuleDraft(), kind: "role" }), { ok: false, missing: "Pick a role." });
    assert.deepEqual(ruleOfDraft({ ...emptyRuleDraft(), kind: "column" }), { ok: false, missing: "Pick the column that names the person." });
    assert.equal(ruleOfDraft({ ...emptyRuleDraft(), kind: "role", roleKey: "a", onEmpty: "role" }).ok, false);
  });

  test("a stored round_robin rule is kept as it is until the designer changes it", () => {
    const r: AssigneeRule = { kind: "round_robin", roleKey: "reviewer", onEmpty: { kind: "unassigned" } };
    assert.deepEqual(ruleOfDraft(draftOfRule(r)), { ok: true, rule: r });
  });

  test("only live member columns can name a person", () =>
    assert.deepEqual(memberColumns([col("owner", "member"), col("old", "member", "2026-01-01"), col("note", "text")]).map((c) => c.key), ["owner"]));

  test("final and error states take no rule", () => {
    assert.deepEqual((["initial", "normal", "final", "error"] as const).map(takesRule), [true, true, false, false]);
  });

  test("sameRule compares by value", () => {
    assert.ok(sameRule(null, null));
    assert.ok(!sameRule(null, { kind: "role", roleKey: "a", onEmpty: { kind: "unassigned" } }));
  });
});
