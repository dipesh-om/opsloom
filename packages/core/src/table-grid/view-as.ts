// "View as": who is being previewed and what the preview shows (pure; no React, no I/O).
import type { EffectiveAccess, ExplainResult, TableAction, ViewAsSubject } from "@wb/types";

/** The role or member being previewed, with the name the banner shows. */
export type ViewAsTarget = { kind: "role"; key: string; name: string } | { kind: "user"; id: string; name: string };

/** The `viewAs` value of the rows and facets requests. */
export const viewAsParam = (t: ViewAsTarget): string => (t.kind === "role" ? `role:${t.key}` : `user:${t.id}`);

/** The `as` of `POST /v1/tables/:id/explain`. */
export const viewAsSubject = (t: ViewAsTarget): ViewAsSubject => (t.kind === "role" ? { roleKey: t.key } : { userId: t.id });

const READING: readonly TableAction[] = ["view", "export"];
const ALL_ACTIONS: readonly TableAction[] = ["view", "create", "edit", "delete", "comment", "assign", "export", "manage"];

/**
 * What the screen renders in the preview: the subject's access with every write switched off (`edit` columns become
 * `read`, only reading actions stay, no transitions or starts), because view as never writes as someone else.
 */
export function previewAccess<A extends EffectiveAccess>(a: A): A {
  const columns: EffectiveAccess["columns"] = {};
  for (const [key, level] of Object.entries(a.columns)) columns[key] = level === "edit" ? "read" : level;
  return { ...a, actions: a.actions.filter((x) => READING.includes(x)), columns, transitions: {}, startable: [], canManage: false };
}

/** Keys of the columns the subject cannot see. */
export const hiddenColumnKeys = (a: Pick<EffectiveAccess, "columns">): string[] =>
  Object.entries(a.columns).filter(([, level]) => level === "hidden").map(([key]) => key);

/** The actions the subject does not have. */
export const disabledActions = (a: Pick<EffectiveAccess, "actions">): TableAction[] => ALL_ACTIONS.filter((x) => !a.actions.includes(x));

/** The explanations (`reasons[].because`) for one column, action or transition. */
export const whyBecause = (reasons: ExplainResult["reasons"], subject: ExplainResult["reasons"][number]["subject"], key: string): string[] =>
  reasons.filter((r) => r.subject === subject && r.key === key).map((r) => r.because);

/**
 * Which screen a view-as target gets. Fail closed: with a target set and no explained access (still loading, or the
 * explain failed) the caller's own access is never rendered, so `error` and `loading` show no grid or editors.
 */
export type ViewAsScreen = "own" | "loading" | "error" | "preview";
export function viewAsScreen(s: { active: boolean; pending: boolean; access: EffectiveAccess | undefined }): ViewAsScreen {
  if (!s.active) return "own";
  if (s.access) return "preview";
  return s.pending ? "loading" : "error";
}

/**
 * The explained access with `reasons[]` folded in: a column the reasons deny is hidden, and a denied `view` removes the
 * action. Only ever narrows, so a reason and an access that disagree resolve to the smaller one.
 */
export function foldReasons<A extends EffectiveAccess>(a: A, reasons: ExplainResult["reasons"]): A {
  const columns: EffectiveAccess["columns"] = { ...a.columns };
  for (const r of reasons) if (r.subject === "column" && !r.allowed && r.key in columns) columns[r.key] = "hidden";
  const viewDenied = reasons.some((r) => r.subject === "action" && r.key === "view" && !r.allowed);
  return { ...a, columns, actions: viewDenied ? a.actions.filter((x) => x !== "view") : a.actions };
}

/** The subject can open this record (`view` granted for it, per the explanation made with its `rowId`). */
export const canSeeRecord = (a: Pick<EffectiveAccess, "actions">): boolean => a.actions.includes("view");
