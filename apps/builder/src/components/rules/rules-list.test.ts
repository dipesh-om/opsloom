import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuleDTO } from "@wb/types";
import { RULE_KEY_RE } from "@wb/types";
import { draftLabel, filterRules, kindLabel, ruleRow, suggestRuleKey, versionLabel } from "./rules-list-model.ts";

const rule = (p: Partial<RuleDTO> = {}): RuleDTO => ({
  id: "r1",
  workspaceId: "w",
  key: "late_fee",
  name: "Late fee",
  kind: "expression",
  description: null,
  createdBy: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  archivedAt: null,
  inForce: null,
  latest: null,
  draft: null,
  testsCount: 0,
  usageCount: 0,
  ...p,
});

describe("[rules] rules list row formatting", () => {
  test("kind labels", () => {
    assert.equal(kindLabel("expression"), "Formula");
    assert.equal(kindLabel("decision_table"), "Decision table");
    assert.equal(kindLabel("term_list"), "Term list");
    assert.equal(kindLabel("code"), "Code");
  });

  test("version in force reads 'v2 from 2 Oct 2026'", () => {
    assert.equal(versionLabel({ versionNo: 2, effectiveFrom: "2026-10-02" }), "v2 from 2 Oct 2026");
    assert.equal(versionLabel({ versionNo: 12, effectiveFrom: "2027-01-15" }), "v12 from 15 Jan 2027");
    assert.equal(versionLabel(null), "Not published");
  });

  test("draft state", () => {
    assert.equal(draftLabel(null), "No draft");
    assert.equal(draftLabel({ id: "d", editedBy: null, editedAt: "x", problems: 0 }), "Draft");
    assert.equal(draftLabel({ id: "d", editedBy: null, editedAt: "x", problems: 1 }), "Draft, 1 problem");
    assert.equal(draftLabel({ id: "d", editedBy: null, editedAt: "x", problems: 3 }), "Draft, 3 problems");
  });

  test("row: counts and a future version in force", () => {
    const row = ruleRow(
      rule({
        inForce: { versionNo: 2, effectiveFrom: "2026-10-02" },
        latest: { versionNo: 3, effectiveFrom: "2027-01-01" },
        testsCount: 1,
        usageCount: 4,
        draft: { id: "d", editedBy: null, editedAt: "x", problems: 0 },
      }),
    );
    assert.deepEqual(row, {
      kind: "Formula",
      inForce: "v2 from 2 Oct 2026",
      next: "v3 from 1 Jan 2027",
      draft: "Draft",
      tests: "1 test",
      usage: "4 usages",
    });
  });

  test("row: plurals and an unused, untested rule", () => {
    const row = ruleRow(rule());
    assert.equal(row.tests, "No tests");
    assert.equal(row.usage, "Unused");
    assert.equal(row.next, null);
    assert.equal(ruleRow(rule({ usageCount: 1, testsCount: 2 })).usage, "1 usage");
    assert.equal(ruleRow(rule({ testsCount: 2 })).tests, "2 tests");
  });

  test("filter: archived hidden by default; key, name and kind match", () => {
    const list = [rule(), rule({ id: "r2", key: "tax", name: "Tax bands", kind: "term_list" }), rule({ id: "r3", key: "old", archivedAt: "2026-09-02T00:00:00.000Z" })];
    assert.deepEqual(filterRules(list, "", false).map((r) => r.id), ["r1", "r2"]);
    assert.deepEqual(filterRules(list, "", true).map((r) => r.id), ["r1", "r2", "r3"]);
    assert.deepEqual(filterRules(list, "TAX", false).map((r) => r.id), ["r2"]);
    assert.deepEqual(filterRules(list, "late", false).map((r) => r.id), ["r1"]);
  });

  test("filter: a kind narrows the list the count compares against (the server is not asked), and an empty kind is a no-match", () => {
    const list = [rule(), rule({ id: "r2", key: "tax", name: "Tax bands", kind: "term_list" })];
    assert.deepEqual(filterRules(list, "", false, "term_list").map((r) => r.id), ["r2"]);
    assert.deepEqual(filterRules(list, "", false, "").map((r) => r.id), ["r1", "r2"]);
    assert.deepEqual(filterRules(list, "", false, "formula" as never), []);
  });
});

describe("[rules] rule key suggestion", () => {
  test("matches RULE_KEY_RE for awkward names", () => {
    for (const n of ["a", "A", "", "!!!", "x".repeat(90), `${"a".repeat(40)} b`, "9", "Late fee"]) {
      assert.match(suggestRuleKey(n), RULE_KEY_RE, n);
    }
  });
  test("truncates to 41 and pads a single letter", () => {
    assert.equal(suggestRuleKey("x".repeat(90)).length, 41);
    assert.equal(suggestRuleKey("a"), "a_1");
    assert.equal(suggestRuleKey("Late fee"), "late_fee");
  });
});
