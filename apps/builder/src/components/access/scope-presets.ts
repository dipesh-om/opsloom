// Row-scope presets and the paths a scope condition may read.
import type { AttributeDefinitionDTO, ColumnDTO, JsonLogic, TableDTO } from "@wb/types";
import type { ConditionPath } from "@wb/ui/blocks/condition-editor";
import { actorPaths } from "../workflow/condition-paths.ts";

export type ScopePresetKey = "all" | "created_by_me" | "assigned_to_me" | "my_region";

export const SCOPE_PRESETS: { key: ScopePresetKey; label: string }[] = [
  { key: "all", label: "All records" },
  { key: "created_by_me", label: "Created by me" },
  { key: "assigned_to_me", label: "Assigned to me" },
  { key: "my_region", label: "My region" },
];

const live = (t: Pick<TableDTO, "columns">): ColumnDTO[] => t.columns.filter((c) => !c.deletedAt);

/** The presets that make sense here: "My region" needs a `region` column and a plain (not table-sourced: the server refuses comparing a text column to a row id) `region` attribute. */
export function availablePresets(table: Pick<TableDTO, "columns">, attributes: Pick<AttributeDefinitionDTO, "key" | "source">[]): { key: ScopePresetKey; label: string; scope: JsonLogic | null }[] {
  const scopes: Record<ScopePresetKey, JsonLogic | null> = {
    all: null,
    created_by_me: { "==": [{ var: "row.created_by" }, { var: "actor.id" }] },
    assigned_to_me: { in: [{ var: "actor.id" }, { var: "row.assignees" }] },
    my_region: { "==": [{ var: "row.region" }, { var: "actor.attributes.region" }] },
  };
  const hasRegion = live(table).some((c) => c.key === "region") && attributes.some((a) => a.key === "region" && !a.source);
  return SCOPE_PRESETS.filter((p) => p.key !== "my_region" || hasRegion).map((p) => ({ ...p, scope: scopes[p.key] }));
}

function rowPaths(prefix: string, table: Pick<TableDTO, "columns">, oneLevel: boolean, targets: Record<string, Pick<TableDTO, "columns">>): ConditionPath[] {
  const out: ConditionPath[] = [];
  for (const c of live(table)) {
    if (c.statusWorkflowId || c.type === "status") out.push({ path: `${prefix}._status.${c.key}`, label: `${c.label} (state)` });
    else out.push({ path: `${prefix}.${c.key}`, label: c.label });
    // One level of link traversal: `row.<link>.<target key>`. The target's own links are not followed.
    const target = c.linkTableId ? targets[c.linkTableId] : undefined;
    if (oneLevel && c.type === "link" && target) for (const p of rowPaths(`${prefix}.${c.key}`, target, false, targets)) out.push({ path: p.path, label: `${c.label} › ${p.label}` });
  }
  return out;
}

/**
 * The paths a row scope can read: `row.*` (columns, `created_by`, `assignees`, `_status.<status key>`), one level of
 * link traversal (`row.<link>.<target key>`, needs the linked tables in `linkTargets`), and `actor.*`.
 */
export function scopePaths(table: Pick<TableDTO, "columns">, attributes: Pick<AttributeDefinitionDTO, "key" | "label">[], linkTargets: Record<string, Pick<TableDTO, "columns">> = {}): ConditionPath[] {
  const row = rowPaths("row", table, true, linkTargets);
  for (const extra of [{ path: "row.created_by", label: "Created by" }, { path: "row.assignees", label: "Assignees" }]) if (!row.some((p) => p.path === extra.path)) row.push(extra);
  return [...row, ...actorPaths(attributes)];
}
