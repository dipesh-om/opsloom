import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ColumnDTO, EffectiveAccess, ExplainResult } from "@wb/types";
import { actionRows, columnLevel, formatSubject, knownTransitions, parseSubject, previewActions, transitionAllowed, subjectParam, transitionWhy, viewAsColumns, why } from "./view-as.ts";

const eff = (o: Partial<EffectiveAccess>): EffectiveAccess => ({ tableId: "t", actions: [], columns: {}, transitions: {}, startable: [], canManage: false, ...o });
const cols = (keys: string[]) => keys.map((key, position) => ({ id: `id-${key}`, key, label: key, position, deletedAt: null }) as unknown as ColumnDTO);
const result = (reasons: ExplainResult["reasons"]): ExplainResult => ({ access: eff({}), reasons });

describe("[builder-ui] view as", () => {
  const access = eff({ actions: ["view", "edit"], columns: { cost: "hidden", amount: "read", name: "edit" } });
  test("hidden columns are removed, read columns are read-only", () =>
    assert.deepEqual(viewAsColumns(cols(["name", "amount", "cost"]), access).map((c) => [c.key, c.readOnly]), [["name", false], ["amount", true]]));
  test("a column the access does not mention is hidden (fail closed)", () =>
    assert.deepEqual(viewAsColumns(cols(["name", "other"]), access).map((c) => c.key), ["name"]));
  test("why returns the explanation for a key", () =>
    assert.equal(why(result([{ subject: "column", key: "cost", allowed: false, because: "Hidden for clerk by column permission" }]), "column", "cost"), "Hidden for clerk by column permission"));
  test("why is null when nothing explains the key, or the subject differs", () => {
    const r = result([{ subject: "column", key: "cost", allowed: false, because: "x" }]);
    assert.equal(why(r, "action", "cost"), null);
    assert.equal(why(r, "column", "amount"), null);
  });
  test("transitions granted are enabled", () =>
    assert.deepEqual(previewActions(eff({ transitions: { wf1: [{ key: "approve", condition: null }] } }), "wf1").find((a) => a.key === "approve")?.enabled, true));
  test("transitions not granted (known keys) are disabled; other workflows are not mixed in", () => {
    const a = eff({ transitions: { wf1: [{ key: "approve", condition: null }], wf2: [{ key: "ship", condition: null }] } });
    assert.deepEqual(previewActions(a, "wf1", ["approve", "reject"]), [{ key: "approve", enabled: true }, { key: "reject", enabled: false }]);
    assert.deepEqual(previewActions(a, "none"), []);
  });
  test("prototype-named column keys are hidden unless the access lists them itself", () => {
    const keys = ["constructor", "toString", "__proto__", "hasOwnProperty"];
    assert.deepEqual(viewAsColumns(cols(keys), eff({})), []);
    const own = eff({ columns: JSON.parse('{"__proto__":"read","constructor":"edit"}') });
    assert.deepEqual(viewAsColumns(cols(keys), own).map((c) => [c.key, c.readOnly]), [["constructor", false], ["__proto__", true]]);
  });
  test("only read and edit are levels; anything else is hidden, key wins over id", () => {
    const c = cols(["a"])[0]!;
    assert.equal(columnLevel(eff({ columns: { a: "bogus" as never } }), c), "hidden");
    assert.equal(columnLevel(eff({ columns: { a: "read", "id-a": "edit" } }), c), "read");
    assert.equal(columnLevel(eff({ columns: { "id-a": "edit" } }), c), "edit");
  });
  test("known transitions are attributed only when one workflow is bound (wf1 approve, wf2 ship)", () => {
    const a = eff({ transitions: { wf1: [{ key: "approve", condition: null }], wf2: [{ key: "ship", condition: null }] } });
    const r: ExplainResult = { access: a, reasons: [{ subject: "transition", key: "approve", allowed: true, because: "x" }, { subject: "transition", key: "ship", allowed: true, because: "y" }] };
    assert.deepEqual(knownTransitions(r, 2), []);
    assert.deepEqual(previewActions(a, "wf1", knownTransitions(r, 2)), [{ key: "approve", enabled: true }]);
    assert.deepEqual(previewActions(a, "wf2", knownTransitions(r, 2)), [{ key: "ship", enabled: true }]);
    assert.deepEqual(knownTransitions(r, 1), ["approve", "ship"]);
  });
  test("transition state follows the row explanation when it has one", () => {
    const r = result([{ subject: "transition", key: "approve", allowed: false, because: "condition failed" }]);
    assert.equal(transitionAllowed(r, "approve", true), false);
    assert.equal(transitionAllowed(r, "other", true), true);
  });
  test("an ungranted transition is never allowed, even if a reason says allowed; state and why agree", () => {
    const r = result([{ subject: "transition", key: "ship", allowed: true, because: "would pass" }]);
    assert.equal(transitionAllowed(r, "ship", false), false);
    assert.equal(transitionAllowed(r, "nope", false), false);
  });
  test("with two workflows bound, the grant decides and no reason is used (same key, different grants)", () => {
    const a = eff({ transitions: { wf1: [{ key: "approve", condition: null }], wf2: [] } });
    const r: ExplainResult = { access: a, reasons: [{ subject: "transition", key: "approve", allowed: false, because: "wf2 condition" }] };
    assert.equal(transitionAllowed(r, "approve", true, 2), true);
    assert.equal(transitionAllowed(r, "approve", false, 2), false);
    assert.equal(transitionWhy(r, "approve", 2), null);
    assert.equal(transitionWhy(r, "approve", 1), "wf2 condition");
  });
  test("actions include granted ones without a reason", () => {
    const r: ExplainResult = { access: eff({ actions: ["view", "edit"] }), reasons: [{ subject: "action", key: "view", allowed: true, because: "b" }, { subject: "action", key: "delete", allowed: false, because: "c" }] };
    assert.deepEqual(actionRows(r), [{ key: "view", allowed: true }, { key: "delete", allowed: false }, { key: "edit", allowed: true }]);
  });
  test("subject parsing is strict", () => {
    assert.deepEqual(parseSubject("role:clerk"), { roleKey: "clerk" });
    assert.deepEqual(parseSubject("user:0b0f6a04-6d5e-4f0e-9d0c-2f4f0d8f1c11"), { userId: "0b0f6a04-6d5e-4f0e-9d0c-2f4f0d8f1c11" });
    for (const bad of ["", "role:", "role:a b", "role:a|user:b", "user:nope", "admin:x", "role:clerk&viewAs=x", "role:A", "role:a", null, undefined, ["role:a", "role:b"]])
      assert.equal(parseSubject(bad as string), null, String(bad));
  });
  test("subjectParam round-trips and formats", () => {
    assert.equal(subjectParam({ roleKey: "clerk" }), "role:clerk");
    assert.equal(subjectParam({ userId: "u" }), "user:u");
    assert.equal(formatSubject({ roleKey: "clerk" }), "role clerk");
  });
});
