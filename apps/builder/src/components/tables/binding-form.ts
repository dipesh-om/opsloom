// The add-workflow form and the binding editor as pure functions: draft -> request with client-side checks (UX
// only; the server validates again), and the row paths the start-condition editor offers.
import {
  COLUMN_KEY_RE,
  type CreateBindingRequest,
  type NamedCheck,
  type RestartPolicy,
  type StartPolicy,
  type TableDTO,
  type UpdateBindingRequest,
} from "@wb/types";
import type { ConditionPath } from "@wb/ui/blocks/condition-editor";
import type { AttributeDefinitionDTO, TypeSchema } from "@wb/types";
import { suggestKey } from "../../lib/keys.ts";
import { actorPaths } from "../workflow/condition-paths.ts";

/** JSONLogic as the DTOs carry it (`JsonLogic` in `@wb/types`). */
type Logic = NonNullable<CreateBindingRequest["startCondition"]>;

export interface BindingDraft {
  name: string;
  key?: string;
  statusLabel: string;
  statusKey?: string;
  startPolicy: StartPolicy;
  startCondition: Logic | null;
  restartPolicy: RestartPolicy;
  /** Named checks run before every start of this binding (rev 5); an empty list is left out of the request. */
  startChecks?: NamedCheck[];
}

const NEEDS_CONDITION = "Choose when the workflow starts";

/** The draft as a create request (keys derived from the labels unless given), or a message per field. */
export function bindingRequestFrom(d: BindingDraft): { ok: true; value: CreateBindingRequest } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const name = d.name.trim();
  const statusLabel = d.statusLabel.trim();
  const key = d.key ?? (name ? suggestKey(name) : "");
  const statusKey = d.statusKey ?? (statusLabel ? suggestKey(statusLabel) : "");
  if (!name) errors.name = "Enter a name";
  if (!statusLabel) errors.statusLabel = "Enter a label for the status column";
  if ((name || d.key !== undefined) && !COLUMN_KEY_RE.test(key)) errors.key = "Use lowercase letters, digits and underscores, starting with a letter";
  if ((statusLabel || d.statusKey !== undefined) && !COLUMN_KEY_RE.test(statusKey)) errors.statusKey = "Use lowercase letters, digits and underscores, starting with a letter";
  if (d.startPolicy === "on_condition" && d.startCondition === null) errors.startCondition = NEEDS_CONDITION;
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      workflowKey: key,
      workflowName: name,
      statusColumn: { key: statusKey, label: statusLabel },
      startPolicy: d.startPolicy,
      ...(d.startPolicy === "on_condition" ? { startCondition: d.startCondition } : {}),
      restartPolicy: d.restartPolicy,
      ...(d.startChecks && d.startChecks.length > 0 ? { startChecks: d.startChecks } : {}),
    },
  };
}

/** JSON with object keys sorted, so two structures that differ only in key order (JSONB reorders keys) compare equal. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

type Policies = { startPolicy: StartPolicy; startCondition: Logic | null; restartPolicy: RestartPolicy; startChecks?: NamedCheck[] };

/** An update with only the fields that differ from `current` (an empty object when nothing changed). */
export function bindingUpdateFrom(current: Policies, next: Policies): { ok: true; value: UpdateBindingRequest } | { ok: false; errors: Record<string, string> } {
  if (next.startPolicy === "on_condition" && next.startCondition === null) return { ok: false, errors: { startCondition: NEEDS_CONDITION } };
  // The condition only means something under on_condition; any other policy clears it.
  const condition = next.startPolicy === "on_condition" ? next.startCondition : null;
  const value: UpdateBindingRequest = {};
  if (next.startPolicy !== current.startPolicy) value.startPolicy = next.startPolicy;
  if (JSON.stringify(condition) !== JSON.stringify(current.startCondition)) value.startCondition = condition;
  if (next.restartPolicy !== current.restartPolicy) value.restartPolicy = next.restartPolicy;
  // `next.startChecks` left out means "not edited here"; an empty list clears them.
  if (next.startChecks !== undefined && canonical(next.startChecks) !== canonical(current.startChecks ?? [])) value.startChecks = next.startChecks;
  return { ok: true, value };
}

/**
 * `invalid_definition` problems for a binding's start checks, by check key: a path naming `startChecks.<key>` or
 * `startChecks.<position>` (also `startChecks[<n>]`) goes to that check; the rest is under `""`.
 */
export function startCheckProblems(problems: { path: string; message: string }[], keys: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const p of problems) {
    const seg = p.path.replace(/\[(\d+)\]/g, ".$1").split(".");
    const at = seg.indexOf("startChecks");
    const named = at >= 0 ? seg[at + 1] : undefined;
    const key = named === undefined ? "" : keys.includes(named) ? named : /^\d+$/.test(named) && keys[Number(named)] !== undefined ? keys[Number(named)] : "";
    (out[key] ??= []).push(p.message);
  }
  return out;
}

/** `row.<key>` for every live column of the table: the left-hand paths of row conditions (also used by the transition and access editors). */
export function rowConditionPaths(table: TableDTO): ConditionPath[] {
  return table.columns.filter((c) => !c.deletedAt).map((c) => ({ path: `row.${c.key}`, label: c.label }));
}

/**
 * Which add-workflow field a refused create belongs to (`undefined`: show it under the form). A key taken by a live
 * column is the status column's; any other taken key is the workflow's.
 */
export function bindingErrorField(code: string | undefined, details: unknown, sent: { key: string; statusKey: string }): "key" | "statusKey" | undefined {
  const d = typeof details === "object" && details !== null ? (details as { constraint?: unknown; key?: unknown }) : {};
  if (code === "duplicate_key") return d.constraint === "data_columns_key_live" ? "statusKey" : "key";
  if (code === "invalid_key") return d.key === sent.statusKey && d.key !== sent.key ? "statusKey" : "key";
  return undefined;
}

/** "3 states" from the status column's options (its states), or "Not published yet" while it has none. */
export function stateCountLabel(options: { choices?: unknown[] } | undefined): string {
  const n = options?.choices?.length ?? 0;
  return n === 0 ? "Not published yet" : `${n} ${n === 1 ? "state" : "states"}`;
}

/**
 * The paths a start check's rule can read: `row.*` (the record the run starts on, or is about to create), `input.*`
 * (the start input, from the version's input schema when known) and `actor.*`. Never `calls.*`: nothing has been
 * called yet at a start (the server refuses `start_check_calls`). `rowCreator` also offers `row.created_by`, only for the
 * access evaluator's start conditions (the engine's row root, which runs start checks, carries column values only).
 */
export function startCheckPaths(s: { columns: Pick<TableDTO["columns"][number], "key" | "label" | "deletedAt">[]; inputSchema?: TypeSchema | null; attributes: Pick<AttributeDefinitionDTO, "key" | "label">[]; rowCreator?: boolean }): { fields: ConditionPath[]; refs: ConditionPath[] } {
  const row = s.columns.filter((c) => !c.deletedAt).map((c) => ({ path: `row.${c.key}`, label: c.label }));
  if (s.rowCreator && !row.some((r) => r.path === "row.created_by")) row.push({ path: "row.created_by", label: "Created by" });
  const input = Object.keys(s.inputSchema?.properties ?? {}).map((k) => ({ path: `input.${k}`, label: `Input ${k}` }));
  const actor = actorPaths(s.attributes);
  return { fields: [...row, ...input, ...actor], refs: actor };
}
