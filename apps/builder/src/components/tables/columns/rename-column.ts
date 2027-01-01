// What the rename-key dialog shows for a column. Pure, unit-tested.
import { COLUMN_KEY_RE } from "@wb/types";
import { asPlatformError } from "../../../lib/errors.ts";
import { qk } from "../../../lib/query-keys.ts";

/** The field problem of a typed key (null while unchanged or fine); `taken` are the other live column keys of the table. */
export function columnKeyProblem(key: string, current: string, taken: readonly string[]): string | null {
  if (key === current) return null;
  if (!COLUMN_KEY_RE.test(key)) return "Use lowercase letters, digits and underscores, starting with a letter (up to 63).";
  return taken.includes(key) ? "That key is already taken." : null;
}

const KIND_LABELS: Record<string, string> = {
  calc: "Calculated columns",
  row_check: "Row checks",
  form: "Forms",
  view: "Views",
  related_view: "Related views",
  report: "Reports",
  workflow: "Workflows",
  inflow: "Inflow syncs",
  access_scope: "Access scopes",
  setting: "Table settings",
  row_key: "Row key of a config table",
  binding: "Status bindings",
  module_access: "Module access scopes",
  invoker: "Workflow invokers",
  workflow_access: "Workflow start access",
};

const SETTING_LABELS: Record<string, string> = { recordLayout: "Record layout", countPills: "Count pills", birthdayRule: "Birthday rule" };

/** What stops the real rename (a dry run's `blockers`), by kind. */
const BLOCKER_LABELS: Record<string, string> = {
  workflow: "Workflows with a draft or open runs",
  calc: "Calculated columns still recomputing",
  calc_recompute: "Recompute queued",
  calc_backfill: "Backfill queued",
  module_access: "Module access scopes shared with other tables",
};

/** `<kind>:<key>` dependents as one line per kind, in first-seen order. Keys only, never values. */
export function dependentLines(dependents: readonly string[]): string[] {
  const byKind = new Map<string, string[]>();
  for (const d of dependents) {
    const i = d.indexOf(":");
    const kind = i < 0 ? d : d.slice(0, i);
    const list = byKind.get(kind) ?? [];
    list.push(i < 0 ? "" : d.slice(i + 1));
    byKind.set(kind, list);
  }
  // a personal view is somebody's own: only how many there are
  return [...byKind].map(([kind, keys]) =>
    kind === "personal_view" ? `Personal views: ${keys.length}` : `${KIND_LABELS[kind] ?? kind}: ${(kind === "setting" ? keys.map((k) => SETTING_LABELS[k] ?? k) : keys).join(", ")}`,
  );
}

/** The dry run's blockers as one line per kind (keys only); empty when nothing blocks. */
export function blockerLines(blockers: readonly string[] | undefined): string[] {
  const byKind = new Map<string, string[]>();
  for (const b of blockers ?? []) {
    const i = b.indexOf(":");
    const kind = i < 0 ? b : b.slice(0, i);
    byKind.set(kind, [...(byKind.get(kind) ?? []), i < 0 ? "" : b.slice(i + 1)]);
  }
  return [...byKind].map(([kind, keys]) => `${BLOCKER_LABELS[kind] ?? kind}: ${keys.join(", ")}`);
}

/**
 * The query keys a column rename makes stale: the table and its rows, views and related tables (every cached table, since another
 * table's related views name this one's columns), row details, forms, workflows and their graphs, reports, the rules the table uses, syncs and access.
 */
export function renameInvalidations(workspaceId: string, tableId: string): (readonly unknown[])[] {
  return [
    qk.table(tableId),
    ["table"],
    ["row"],
    qk.tableRules(tableId),
    qk.tableAccess(tableId),
    qk.forms(workspaceId),
    ["form"],
    ["formVersion"],
    qk.workflows(workspaceId),
    ["workflow"],
    ["graph"],
    qk.reportsAll(workspaceId),
    ["report"],
    qk.syncs(tableId),
  ];
}

/** The text for the key field when the server refused the key itself, else null (the caller shows the generic title). */
export function renameRefusal(e: unknown): string | null {
  return asPlatformError(e)?.code === "duplicate_key" ? "That key is already taken." : null;
}
