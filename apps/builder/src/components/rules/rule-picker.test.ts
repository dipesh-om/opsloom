import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { callInputKind, callsRule, choiceProblem, constInput, pinText, ruleCallExpr, ruleCallOf, ruleCallSnippet, ruleChoices, type RuleChoice } from "./rule-call.ts";

const rules: (RuleChoice & { name: string })[] = [
  { key: "billable_km", name: "Billable km", kind: "expression", archivedAt: null },
  { key: "invoice_due", name: "INVOICE_DUE", kind: "term_list", archivedAt: null },
  { key: "band", name: "Band", kind: "decision_table", archivedAt: null },
  { key: "score", name: "Score", kind: "code", archivedAt: null },
  { key: "old_fuel", name: "Old fuel", kind: "expression", archivedAt: "2026-01-01T00:00:00Z" },
];
const keys = (list: readonly RuleChoice[]) => list.map((r) => r.key);

describe("[rules] rule picker", () => {
  test("refs to code rules are not offered inside expressions; a calculated column may run one", () => {
    assert.deepEqual(keys(ruleChoices(rules, "", { codeRules: false })), ["billable_km", "invoice_due", "band"]);
    assert.deepEqual(keys(ruleChoices(rules, "", { codeRules: true })), ["billable_km", "invoice_due", "band", "score"]);
  });

  test("a stored reference stays listed (archived, or a code rule) and a code rule says why it can't be used", () => {
    assert.deepEqual(keys(ruleChoices(rules, "old_fuel", { codeRules: false })), ["billable_km", "invoice_due", "band", "old_fuel"]);
    assert.deepEqual(keys(ruleChoices(rules, "score", { codeRules: false })), ["billable_km", "invoice_due", "band", "score"]);
    assert.match(choiceProblem(rules[3], { codeRules: false }) ?? "", /code rule/);
    assert.equal(choiceProblem(rules[3], { codeRules: true }), null);
    assert.equal(choiceProblem(rules[0], { codeRules: false }), null);
  });

  test('a pinned version shows "v3 (pinned)"; a follower names the version in force', () => {
    assert.equal(pinText(3), "v3 (pinned)");
    assert.equal(pinText(3, 5), "v3 (pinned)");
    assert.equal(pinText(null, 2), "the version in force (now v2)");
    assert.equal(pinText(null), "the version in force");
  });
});

describe("[rules] rule calls in expressions", () => {
  test("a call round trips, with and without a pin", () => {
    const pinned = { rule: ["billable_km", { visit_km: { var: "row.km" }, city: "pune" }, { version: 3 }] };
    assert.deepEqual(ruleCallOf(pinned), { key: "billable_km", inputs: { visit_km: { var: "row.km" }, city: "pune" }, pin: 3 });
    assert.deepEqual(ruleCallExpr(ruleCallOf(pinned)!), pinned);
    const follows = { rule: ["billable_km", {}] };
    assert.deepEqual(ruleCallOf(follows), { key: "billable_km", inputs: {}, pin: null });
    assert.deepEqual(ruleCallExpr({ key: "billable_km", inputs: {}, pin: null }), follows);
    assert.deepEqual(ruleCallOf({ rule: ["x"] }), { key: "x", inputs: {}, pin: null });
  });

  test("anything but exactly one call is not edited as a call; no rule picked is no expression", () => {
    assert.equal(ruleCallOf({ and: [{ rule: ["x", {}] }, true] }), null);
    assert.equal(ruleCallOf({ "==": [{ var: "a" }, 1] }), null);
    assert.equal(ruleCallOf({ rule: [5, {}] }), null);
    assert.equal(ruleCallOf({ rule: ["x", {}, { version: 0 }] }), null);
    assert.equal(ruleCallOf(null), null);
    assert.equal(ruleCallExpr({ key: "", inputs: {}, pin: 2 }), null);
  });

  test("finds a call however deep (an access condition may not have one)", () => {
    assert.equal(callsRule({ and: [{ "==": [{ var: "a" }, 1] }, { "!": [{ rule: ["x", {}] }] }] }), true);
    assert.equal(callsRule({ and: [{ "==": [{ var: "rule" }, 1] }] }), false);
  });

  test("an input is a path, a fixed value or an expression kept as it is", () => {
    assert.deepEqual(callInputKind({ var: "form.km" }), { kind: "path", path: "form.km" });
    assert.deepEqual(callInputKind(15), { kind: "const", value: 15 });
    assert.deepEqual(callInputKind(null), { kind: "const", value: null });
    assert.deepEqual(callInputKind({ "+": [{ var: "a" }, 1] }), { kind: "expr" });
    assert.deepEqual(callInputKind(undefined), { kind: "unset" });
    assert.equal(constInput("15"), 15);
    assert.equal(constInput("true"), true);
    assert.equal(constInput("pune"), "pune");
    // an object or a list would be read as an operator: it stays text
    assert.equal(constInput('{"a":1}'), '{"a":1}');
    assert.equal(constInput("[1,2]"), "[1,2]");
  });

  test("the snippet a formula inserts reads each input from the same name", () => {
    assert.equal(ruleCallSnippet("billable_km", ["visit_km", "city"]), "rule(\"billable_km\", {visit_km: visit_km, city: city})");
    assert.equal(ruleCallSnippet("billable_km", [], 2), "rule(\"billable_km\", {}, {version: 2})");
  });
});
