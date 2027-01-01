import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FormDefinition, TypeSchema } from "@wb/types";
import { CREATOR_NULL_HINT, conditionPaths } from "./condition-paths.ts";

describe("[builder-ui] condition paths", () => {
  test("offers row, run, input and actor paths; attributes come from the workspace", () => {
    const form = { sections: [{ fields: [{ key: "reason", type: "text" }] }] } as unknown as FormDefinition;
    const runVariables = { type: "object", properties: { ticket: { type: "string" } } } as unknown as TypeSchema;
    const { fields, refs } = conditionPaths({
      columns: [
        { key: "amount", label: "Amount", deletedAt: null },
        { key: "gone", label: "Gone", deletedAt: "2026-01-01" },
      ],
      runVariables,
      form,
      attributes: [{ key: "region", label: "Region" }],
    });
    const paths = fields.map((f) => f.path);
    assert.deepEqual(paths, ["row.amount", "run.state", "run.status", "run.startedBy", "run.context.ticket", "input.reason", "actor.id", "actor.roles", "actor.attributes.region"]);
    assert.deepEqual(refs.map((f) => f.path), ["actor.id", "actor.roles", "actor.attributes.region", "run.state", "run.status", "run.startedBy", "run.context.ticket"]);
  });

  test("a standalone workflow with no form has only run and actor paths", () =>
    assert.deepEqual(conditionPaths({ columns: [], runVariables: null, form: null, attributes: [] }).fields.map((f) => f.path), ["run.state", "run.status", "run.startedBy", "actor.id", "actor.roles"]));

  test("row.created_by is offered only when rowCreator is set (the access evaluator's contexts), right after the columns", () => {
    const base = { columns: [{ key: "amount", label: "Amount", deletedAt: null }], runVariables: null, form: null, attributes: [] };
    assert.ok(!conditionPaths(base).fields.some((f) => f.path === "row.created_by"));
    const { fields } = conditionPaths({ ...base, rowCreator: true });
    assert.deepEqual(fields.slice(0, 2).map((f) => f.path), ["row.amount", "row.created_by"]);
    assert.equal(fields[1]?.label, "Created by");
  });

  test("the creator hint names both fields and the guard", () => {
    assert.match(CREATOR_NULL_HINT, /Created by/);
    assert.match(CREATOR_NULL_HINT, /Run started by/);
    assert.match(CREATOR_NULL_HINT, /is filled/);
  });
});
