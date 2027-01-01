// The "Assign to" form of a state (SP3-00 R9-3): a draft the form edits, and the AssigneeRule it saves once it is complete.
import type { AssigneeRule, ColumnDTO } from "@wb/types";

export type RuleKind = "none" | "role" | "column" | "round_robin";
export type OnEmptyKind = "unassigned" | "role";
export type RuleDraft = { kind: RuleKind; roleKey: string; columnKey: string; onEmpty: OnEmptyKind; onEmptyRole: string };

export const emptyRuleDraft = (): RuleDraft => ({ kind: "none", roleKey: "", columnKey: "", onEmpty: "unassigned", onEmptyRole: "" });

export function draftOfRule(rule: AssigneeRule | null): RuleDraft {
  if (!rule) return emptyRuleDraft();
  return {
    kind: rule.kind,
    roleKey: rule.roleKey ?? "",
    columnKey: rule.columnKey ?? "",
    onEmpty: rule.onEmpty.kind,
    onEmptyRole: rule.onEmpty.kind === "role" ? rule.onEmpty.roleKey : "",
  };
}

/** `ok` with the rule to save (`null` = no rule), or what is still missing. */
export function ruleOfDraft(d: RuleDraft): { ok: true; rule: AssigneeRule | null } | { ok: false; missing: string } {
  if (d.kind === "none") return { ok: true, rule: null };
  if (d.kind === "column" ? !d.columnKey : !d.roleKey) return { ok: false, missing: d.kind === "column" ? "Pick the column that names the person." : "Pick a role." };
  if (d.onEmpty === "role" && !d.onEmptyRole) return { ok: false, missing: "Pick the role that takes it when nobody is found." };
  const onEmpty = d.onEmpty === "role" ? ({ kind: "role", roleKey: d.onEmptyRole } as const) : ({ kind: "unassigned" } as const);
  return { ok: true, rule: d.kind === "column" ? { kind: "column", columnKey: d.columnKey, onEmpty } : { kind: d.kind, roleKey: d.roleKey, onEmpty } };
}

/** Columns that can name a person: the member columns of the bound table that are not deleted. */
export const memberColumns = (columns: readonly ColumnDTO[]): ColumnDTO[] => columns.filter((c) => c.type === "member" && !c.deletedAt);

/** A final or error state has nobody working on it, so the server refuses a rule there. */
export const takesRule = (kind: "initial" | "normal" | "final" | "error"): boolean => kind !== "final" && kind !== "error";

export const sameRule = (a: AssigneeRule | null, b: AssigneeRule | null): boolean => JSON.stringify(a) === JSON.stringify(b);
