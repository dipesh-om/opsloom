// The paths the transition inspector's condition editors offer: `row.*`, `run.*`, `input.*` and `actor.*` (the
// engine's evaluation root, track D `EngineRoot`).
import type { AttributeDefinitionDTO, ColumnDTO, FormDefinition, TypeSchema } from "@wb/types";
import type { ConditionPath } from "@wb/ui/blocks/condition-editor";
import { inputConditionPaths } from "./form-fields.ts";

export type ConditionSources = {
  columns: Pick<ColumnDTO, "key" | "label" | "deletedAt">[];
  runVariables: TypeSchema | null;
  form: FormDefinition | null;
  attributes: Pick<AttributeDefinitionDTO, "key" | "label">[];
  /** Offer `row.created_by`: only the access evaluator fills it in (the engine's row root carries column values only). */
  rowCreator?: boolean;
};

export function actorPaths(attributes: ConditionSources["attributes"]): ConditionPath[] {
  return [
    { path: "actor.id", label: "Actor id" },
    { path: "actor.roles", label: "Actor roles" },
    ...attributes.map((a) => ({ path: `actor.attributes.${a.key}`, label: `Actor ${a.label}` })),
  ];
}

function runPaths(runVariables: TypeSchema | null): ConditionPath[] {
  return [
    { path: "run.state", label: "Run state" },
    { path: "run.status", label: "Run status" },
    { path: "run.startedBy", label: "Run started by" },
    ...Object.keys(runVariables?.properties ?? {}).map((k) => ({ path: `run.context.${k}`, label: `Run ${k}` })),
  ];
}

/** Left-hand `fields` and right-hand `refs` for a `ConditionEditor`. */
export function conditionPaths(s: ConditionSources): { fields: ConditionPath[]; refs: ConditionPath[] } {
  const row = s.columns.filter((c) => !c.deletedAt).map((c) => ({ path: `row.${c.key}`, label: c.label }));
  if (s.rowCreator && !row.some((r) => r.path === "row.created_by")) row.push({ path: "row.created_by", label: "Created by" });
  const actor = actorPaths(s.attributes);
  const run = runPaths(s.runVariables);
  return { fields: [...row, ...run, ...inputConditionPaths(s.form), ...actor], refs: [...actor, ...run] };
}

/**
 * Why a bare "not equal" on a creator or starter is unsafe: a row (or run) nobody created has no creator, and `!=` on it is
 * true, so "not created by me" would let anyone through. The guarded form refuses it (`workflow-access.service.ts`).
 */
export const CREATOR_NULL_HINT = "On Created by or Run started by, a bare \u201cis not\u201d is true when nobody is recorded. To also refuse that, add a second condition: the same field \u201cis filled\u201d.";
