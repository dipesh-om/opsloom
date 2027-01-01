import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emptyDefinition, insertField } from "./definition.ts";
import { localPanelProblems, problemFieldKey, problemsSummary } from "./problems.ts";

describe("[builder-ui] form problems", () => {
  const def = insertField(emptyDefinition(), "s1", { key: "amount", column: "gone", type: "number" }).def;
  test("a problem path finds its field", () => {
    assert.equal(problemFieldKey(def, "sections.0.fields.0.column"), "amount");
    assert.equal(problemFieldKey(def, "sections[0].fields[0]"), "amount");
    assert.equal(problemFieldKey(def, "fields.amount.column"), "amount");
    assert.equal(problemFieldKey(def, "sections.3.fields.0"), null);
    assert.equal(problemFieldKey(def, "settings.layout"), null);
  });
  test("summary", () => {
    assert.equal(problemsSummary([]), "No problems");
    assert.equal(problemsSummary([{ path: "a", message: "b" }]), "1 problem");
  });
  test("problems lists a panel with a missing source", () => {
    const withPanel = insertField(emptyDefinition(), "s1", { key: "info", type: "panel", rules: { source: { kind: "link", column: "gone" } } }).def;
    const ctx = { linkColumns: ["asset"], views: ["history"], actions: ["lookup"] };
    const found = localPanelProblems(withPanel, ctx);
    assert.equal(found.length, 1);
    assert.equal(found[0]?.path, "sections.0.fields.0.rules.source");
    assert.equal(problemFieldKey(withPanel, found[0]!.path), "info");
    const ok = insertField(emptyDefinition(), "s1", { key: "info", type: "panel", rules: { source: { kind: "view", view: "history" } } }).def;
    assert.deepEqual(localPanelProblems(ok, ctx), []);
    const none = insertField(emptyDefinition(), "s1", { key: "info", type: "panel" }).def;
    assert.equal(localPanelProblems(none, ctx).length, 1);
  });
});
