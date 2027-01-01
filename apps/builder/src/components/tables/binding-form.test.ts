import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CreateBindingRequestSchema, UpdateBindingRequestSchema, type ColumnDTO, type NamedCheck, type TableDTO } from "@wb/types";
import { bindingErrorField, bindingRequestFrom, bindingUpdateFrom, rowConditionPaths, startCheckPaths, startCheckProblems, stateCountLabel } from "./binding-form.ts";

const tableWith = (keys: string[]) =>
  ({ columns: keys.map((key) => ({ key, label: key.toUpperCase(), deletedAt: null }) as unknown as ColumnDTO) }) as unknown as TableDTO;

describe("[builder-ui] binding form", () => {
  test("manual binding derives keys from labels", () => {
    const r = bindingRequestFrom({ name: "Vendor approval", statusLabel: "Approval", startPolicy: "manual", startCondition: null, restartPolicy: "never" });
    assert.ok(r.ok);
    assert.deepEqual(r.value, {
      workflowKey: "vendor_approval",
      workflowName: "Vendor approval",
      statusColumn: { key: "approval", label: "Approval" },
      startPolicy: "manual",
      restartPolicy: "never",
    });
    assert.ok(CreateBindingRequestSchema.safeParse(r.value).success);
  });

  test("on_condition needs a condition", () =>
    assert.deepEqual(bindingRequestFrom({ name: "A", statusLabel: "A", startPolicy: "on_condition", startCondition: null, restartPolicy: "never" }), {
      ok: false,
      errors: { startCondition: "Choose when the workflow starts" },
    }));

  test("on_condition keeps its condition; explicit keys win", () => {
    const cond = { "==": [{ var: "row.amount" }, 1] };
    const r = bindingRequestFrom({ name: "A", key: "wf_a", statusLabel: "S", statusKey: "st", startPolicy: "on_condition", startCondition: cond, restartPolicy: "when_final" });
    assert.ok(r.ok);
    assert.deepEqual(r.value.startCondition, cond);
    assert.equal(r.value.workflowKey, "wf_a");
    assert.equal(r.value.statusColumn.key, "st");
  });

  test("blank names and bad keys are refused", () => {
    const r = bindingRequestFrom({ name: " ", key: "Bad Key", statusLabel: "", startPolicy: "manual", startCondition: null, restartPolicy: "never" });
    assert.ok(!r.ok);
    assert.deepEqual(Object.keys(r.errors).sort(), ["key", "name", "statusLabel"]);
  });

  test("row condition paths list every column key", () =>
    assert.deepEqual(rowConditionPaths(tableWith(["amount", "vendor"])).map((p) => p.path), ["row.amount", "row.vendor"]));

  test("an update carries only what changed and keeps on_condition valid", () => {
    const current = { startPolicy: "manual", startCondition: null, restartPolicy: "never" } as const;
    const r = bindingUpdateFrom(current, { startPolicy: "on_create", startCondition: null, restartPolicy: "never" });
    assert.ok(r.ok);
    assert.deepEqual(r.value, { startPolicy: "on_create" });
    assert.ok(UpdateBindingRequestSchema.safeParse(r.value).success);
    assert.deepEqual(bindingUpdateFrom(current, { startPolicy: "on_condition", startCondition: null, restartPolicy: "never" }), {
      ok: false,
      errors: { startCondition: "Choose when the workflow starts" },
    });
    const same = bindingUpdateFrom(current, { ...current });
    assert.ok(same.ok && Object.keys(same.value).length === 0);
  });

  test("on_condition back to manual clears the condition", () => {
    const cond = { "==": [{ var: "row.a" }, 1] };
    const r = bindingUpdateFrom({ startPolicy: "on_condition", startCondition: cond, restartPolicy: "never" }, { startPolicy: "manual", startCondition: cond, restartPolicy: "never" });
    assert.ok(r.ok);
    assert.deepEqual(r.value, { startPolicy: "manual", startCondition: null });
  });

  test("duplicate and invalid keys land on the field that clashed", () => {
    const sent = { key: "wf_a", statusKey: "st" };
    assert.equal(bindingErrorField("duplicate_key", { constraint: "data_columns_key_live", key: "st" }, sent), "statusKey");
    assert.equal(bindingErrorField("duplicate_key", { constraint: "workflows_workspace_id_key_key" }, sent), "key");
    assert.equal(bindingErrorField("duplicate_key", undefined, sent), "key");
    assert.equal(bindingErrorField("invalid_key", { key: "st" }, sent), "statusKey");
    assert.equal(bindingErrorField("invalid_key", { key: "wf_a" }, sent), "key");
    assert.equal(bindingErrorField("internal", undefined, sent), undefined);
  });

  test("state count comes from the status column's choices", () => {
    assert.equal(stateCountLabel(undefined), "Not published yet");
    assert.equal(stateCountLabel({ choices: [] }), "Not published yet");
    assert.equal(stateCountLabel({ choices: [{ value: "a", label: "A" }] }), "1 state");
    assert.equal(stateCountLabel({ choices: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }), "2 states");
  });

  const limit = { key: "limit", label: "Within limit", rule: { "<=": [{ var: "row.amount" }, 1000] }, message: "Amount is above 1000", severity: "block" } as NamedCheck;

  test("binding start checks pass through bindingRequestFrom", () => {
    const r = bindingRequestFrom({ name: "A", statusLabel: "S", startPolicy: "on_create", startCondition: null, restartPolicy: "never", startChecks: [limit] });
    assert.ok(r.ok);
    assert.deepEqual(r.value.startChecks, [limit]);
    assert.ok(CreateBindingRequestSchema.safeParse(r.value).success);
    // none, or an empty list: the field is left out of the request
    const none = bindingRequestFrom({ name: "A", statusLabel: "S", startPolicy: "manual", startCondition: null, restartPolicy: "never", startChecks: [] });
    assert.ok(none.ok && !("startChecks" in none.value));
  });

  test("an update sends start checks only when they changed, and an empty list clears them", () => {
    const current: Parameters<typeof bindingUpdateFrom>[0] = { startPolicy: "manual", startCondition: null, restartPolicy: "never", startChecks: [limit] };
    const same = bindingUpdateFrom(current, { ...current, startChecks: [{ ...limit }] });
    assert.ok(same.ok && Object.keys(same.value).length === 0);
    const reordered = bindingUpdateFrom(current, { ...current, startChecks: [{ severity: "block", message: limit.message, rule: { "<=": [{ var: "row.amount" }, 1000] }, label: limit.label, key: limit.key }] });
    assert.ok(reordered.ok && Object.keys(reordered.value).length === 0, "key order alone is no change");
    const withUndefined = bindingUpdateFrom(current, { ...current, startChecks: [{ ...limit, function: undefined }] });
    assert.ok(withUndefined.ok && Object.keys(withUndefined.value).length === 0, "an undefined property is absent");
    const unset = bindingUpdateFrom(current, { startPolicy: "manual", startCondition: null, restartPolicy: "never" });
    assert.ok(unset.ok && Object.keys(unset.value).length === 0, "an update that says nothing about start checks leaves them alone");
    const cleared = bindingUpdateFrom(current, { ...current, startChecks: [] });
    assert.ok(cleared.ok);
    assert.deepEqual(cleared.value, { startChecks: [] });
    const changed = bindingUpdateFrom({ ...current, startChecks: undefined }, { ...current, startChecks: [limit] });
    assert.ok(changed.ok && changed.value.startChecks?.[0].key === "limit");
    assert.ok(UpdateBindingRequestSchema.safeParse(changed.ok && changed.value).success);
  });

  test("invalid_definition problems are assigned to the start check their path names", () => {
    const problems = [
      { path: "startChecks.limit", message: "Check 'limit' needs exactly one of rule or function" },
      { path: "startChecks.1.rule", message: "Unknown operator" },
      { path: "startChecks.limit.rule", message: "Reads calls.x" },
      { path: "startChecks", message: "Something general" },
    ];
    assert.deepEqual(startCheckProblems(problems, ["limit", "second"]), {
      limit: ["Check 'limit' needs exactly one of rule or function", "Reads calls.x"],
      second: ["Unknown operator"],
      "": ["Something general"],
    });
  });

  test("start condition paths offer row.created_by only with rowCreator (after the columns); start checks never get it", () => {
    const s = { columns: [{ key: "amount", label: "Amount", deletedAt: null }], attributes: [] };
    assert.ok(!startCheckPaths(s).fields.some((x) => x.path === "row.created_by"));
    const p = startCheckPaths({ ...s, rowCreator: true });
    assert.deepEqual(p.fields.slice(0, 2).map((x) => [x.path, x.label]), [["row.amount", "Amount"], ["row.created_by", "Created by"]]);
    assert.ok(!p.refs.some((x) => x.path === "row.created_by"));
    // a table that already has a created_by column is not offered the path twice
    const dup = startCheckPaths({ ...s, columns: [...s.columns, { key: "created_by", label: "Created by", deletedAt: null }], rowCreator: true });
    assert.equal(dup.fields.filter((x) => x.path === "row.created_by").length, 1);
  });

  test("start check paths are row, input and actor, never calls", () => {
    const p = startCheckPaths({
      columns: [{ key: "amount", label: "Amount", deletedAt: null }, { key: "gone", label: "Gone", deletedAt: "x" }],
      inputSchema: { type: "object", properties: { reason: { type: "string" } } } as never,
      attributes: [{ key: "hub", label: "Hub" }],
    });
    assert.deepEqual(p.fields.map((x) => x.path), ["row.amount", "input.reason", "actor.id", "actor.roles", "actor.attributes.hub"]);
    assert.deepEqual(p.refs.map((x) => x.path), ["actor.id", "actor.roles", "actor.attributes.hub"]);
    assert.ok(![...p.fields, ...p.refs].some((x) => x.path.startsWith("calls.") || x.path.startsWith("run.")));
  });
});
