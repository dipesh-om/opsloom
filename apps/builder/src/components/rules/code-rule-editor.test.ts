import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ruleDeclarations } from "@wb/logic";
import type { RuleDefinition } from "@wb/types";
import { codeRuleModel, codeSourceOf, safeRuleDeclarations } from "./code-rule-model.ts";
import { functionDeclarations } from "../functions/monaco.ts";

const mk = () => ({ kind: "code", inputs: { age: { type: "number", required: true } }, params: {}, body: { language: "js", source: "(input) => 1" }, output: { type: "number" }, tests: [] } as unknown as RuleDefinition);
const def = mk();

describe("[rules] codeRuleModel", () => {
  test("passes the rule's own declarations as globals, like the functions editor", () => {
    assert.deepEqual(codeRuleModel("a1", ruleDeclarations(def)).declarations, functionDeclarations(ruleDeclarations(def)));
  });
  test("no declarations when the text is empty", () => {
    assert.deepEqual(codeRuleModel("a1", "").declarations, []);
  });
  test("gives each rule its own model path", () => {
    assert.notEqual(codeRuleModel("b2", "x").path, codeRuleModel("a1", "x").path);
  });
});

describe("[rules] safeRuleDeclarations", () => {
  test("structurally equal defs give the same text", () => {
    assert.notEqual(mk(), mk());
    assert.equal(safeRuleDeclarations(mk()), safeRuleDeclarations(mk()));
  });
  test("a malformed def falls back to the last good text, else empty", () => {
    const bad = { ...mk(), inputs: { x: {} } } as unknown as RuleDefinition;
    const good = safeRuleDeclarations(def);
    assert.equal(safeRuleDeclarations(bad, good), good);
    assert.equal(safeRuleDeclarations(bad), "");
  });
});

describe("[rules] codeSourceOf", () => {
  test("reads the source of a code body, else empty", () => {
    assert.equal(codeSourceOf({ language: "js", source: "x" }), "x");
    assert.equal(codeSourceOf(null), "");
  });
});
