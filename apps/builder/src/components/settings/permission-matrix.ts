// The roles x permissions matrix and the attribute-definition form, as plain data (importable by `node --test`).
// The server re-checks every write (anti-escalation rule 2, roles.service.ts); this only decides which cells to offer.
import { can, isOwnerOrAdmin, PERMISSION_KEYS, type MeDTO, type PermissionKey } from "@wb/core/permissions";
import { ROLE_KEY_RE, SYSTEM_ROLE_KEYS } from "@wb/types";
import type { AttributeType, PermissionInfoDTO, RoleDTO, UpsertAttributeRequest } from "@wb/types";

type MatrixCell = { roleKey: string; checked: boolean; editable: boolean };
export type MatrixRow = { key: PermissionKey; label: string; description: string; cells: MatrixCell[] };
export type MatrixGroup = { group: string; rows: MatrixRow[] };

const FULL_ACCESS = new Set(["owner", "admin"]);
/** Whether a role holds every permission whatever its stored array says (owner, admin). */
const isFullAccessRole = (roleKey: string) => FULL_ACCESS.has(roleKey);

/**
 * One group per catalog group (in catalog order), one row per permission, one cell per role (in the order given).
 * Owner and admin are full and locked. Anyone else needs `manage_roles`; a non-admin may only touch a role whose
 * permissions they all hold (the server checks the union of the current and the requested ones) and only permissions
 * they hold themselves (rule 2).
 */
export function permissionMatrix(catalog: readonly PermissionInfoDTO[], roles: readonly RoleDTO[], me: MeDTO): MatrixGroup[] {
  const admin = isOwnerOrAdmin(me.role);
  const mayEdit = admin || can(me, "manage_roles");
  const held = new Set<string>(me.permissions);
  const reachable = new Map(roles.map((r) => [r.key, admin || r.permissions.every((p) => held.has(p))]));
  const groups = new Map<string, MatrixRow[]>();
  for (const p of catalog) {
    const cells = roles.map((r): MatrixCell => {
      const full = isFullAccessRole(r.key);
      return { roleKey: r.key, checked: (full && p.key !== 'unmask_data') || r.permissions.includes(p.key), editable: !full && mayEdit && (admin || (held.has(p.key) && reachable.get(r.key) === true)) };
    });
    const rows = groups.get(p.group) ?? [];
    rows.push({ key: p.key, label: p.label, description: p.description, cells });
    groups.set(p.group, rows);
  }
  return [...groups].map(([group, rows]) => ({ group, rows }));
}

/** `perms` with `key` switched on or off, in catalog order and without repeats (what the server stores). */
export function withPermission(perms: readonly PermissionKey[], key: PermissionKey, on: boolean): PermissionKey[] {
  const next = new Set(perms);
  if (on) next.add(key);
  else next.delete(key);
  return PERMISSION_KEYS.filter((k) => next.has(k));
}

/** The known permission keys among repeated `?permission=` values (a link from another screen), without repeats. */
export function permissionsFromQuery(values: readonly string[]): PermissionKey[] {
  const known = new Set<string>(PERMISSION_KEYS);
  return PERMISSION_KEYS.filter((k) => values.includes(k) && known.has(k));
}

export const ATTRIBUTE_KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;
export const ATTRIBUTE_TYPES: { value: AttributeType; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "number", label: "Number" },
  { value: "boolean", label: "Yes / no" },
  { value: "date", label: "Date" },
  { value: "select", label: "Single choice" },
  { value: "multi_select", label: "Multiple choice" },
];
export const hasOptions = (t: AttributeType) => t === "select" || t === "multi_select";

export type AttributeSource = { table: string; labelColumn: string };
export type AttributeDraft = { key: string; label: string; type: AttributeType; options?: { value: string; label: string }[] | null; source?: AttributeSource | null; position?: number };
export type AttributeInput = { ok: true; value: { key: string; body: UpsertAttributeRequest } } | { ok: false; errors: Partial<Record<"key" | "label" | "options" | "source", string>> };

/** Switch a select attribute between fixed options and a table source: the other mode's data is cleared. */
export function withOptionsMode<T extends { options: { value: string; label: string }[]; source?: AttributeSource | null }>(d: T, mode: "fixed" | "table"): T {
  return mode === "table" ? { ...d, options: [], source: d.source ?? { table: "", labelColumn: "" } } : { ...d, source: null };
}

/** The PUT payload for an attribute definition, or the field errors (the server's own rules: attributes.service.ts). */
export function attributeInputFrom(d: AttributeDraft): AttributeInput {
  const errors: Partial<Record<"key" | "label" | "options" | "source", string>> = {};
  const key = d.key.trim();
  const label = d.label.trim();
  if (!ATTRIBUTE_KEY_RE.test(key)) errors.key = "1 to 41 lowercase letters, digits or underscores, starting with a letter";
  if (!label) errors.label = "Required";
  const options = (d.options ?? []).map((o) => ({ value: o.value.trim(), label: o.label.trim() }));
  const source = hasOptions(d.type) && d.source ? { table: d.source.table.trim(), labelColumn: d.source.labelColumn.trim() } : null;
  if (source) {
    if (!source.table) errors.source = "Choose a table";
    else if (!source.labelColumn) errors.source = "Choose the column that names each row";
  } else if (d.source) {
    errors.source = "Only single and multiple choice attributes take a table source";
  }
  if (source) {
    // options are ignored (and sent as null) in table mode
  } else if (hasOptions(d.type)) {
    if (options.length === 0) errors.options = "Add at least one option";
    else if (options.some((o) => !o.value || !o.label)) errors.options = "Every option needs a value and a label";
    else if (new Set(options.map((o) => o.value)).size !== options.length) errors.options = "Option values must not repeat";
  } else if (options.length > 0) {
    errors.options = "Only single and multiple choice attributes take options";
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { key, body: { label, type: d.type, options: hasOptions(d.type) && !source ? options : null, source, position: d.position ?? 0 } } };
}

/** Whether this caller may change this role's permissions at all (same lock as the matrix column). */
export function canTouchRole(role: RoleDTO, me: MeDTO): boolean {
  if (isFullAccessRole(role.key)) return false;
  if (isOwnerOrAdmin(me.role)) return true;
  if (!can(me, "manage_roles")) return false;
  const held = new Set<string>(me.permissions);
  return role.permissions.every((p) => held.has(p));
}

/** The error for a new role's key against the fresh list of taken keys (system keys are always reserved), or undefined. */
export function newKeyError(key: string, taken: readonly string[]): string | undefined {
  if (!ROLE_KEY_RE.test(key)) return "2 to 41 lowercase letters, digits or underscores, starting with a letter";
  if (taken.includes(key) || (SYSTEM_ROLE_KEYS as readonly string[]).includes(key)) return "That key is already used";
  return undefined;
}

/** Whether removing `perm` from `roleKey` leaves a non-admin caller without it (they hold it only through that role). */
export function locksOutCaller(me: MeDTO, roles: readonly RoleDTO[], roleKey: string, perm: PermissionKey): boolean {
  // owner and admin hold every permission except unmask_data (SP-CB-09), which only a role gives them
  const explicitOnly = perm === 'unmask_data';
  if ((isOwnerOrAdmin(me.role) && !explicitOnly) || !me.roles.includes(roleKey) || !me.permissions.includes(perm)) return false;
  return !roles.some((r) => r.key !== roleKey && me.roles.includes(r.key) && ((isFullAccessRole(r.key) && !explicitOnly) || r.permissions.includes(perm)));
}

/** `d` with each field the user has not touched (equal to `oldBase`) taken from `newBase`: server changes win for untouched fields. */
export function rebaseFields<T extends Record<string, unknown>>(oldBase: T, d: T, newBase: T): T {
  const out = { ...newBase };
  for (const k of Object.keys(d) as (keyof T)[]) if (JSON.stringify(oldBase[k]) !== JSON.stringify(d[k])) out[k] = d[k];
  return out;
}

/** Whether saving `next` over `prev` can invalidate values members already hold (type changed, an option value removed or renamed). */
export function attributeChangeRisk(
  prev: { type: AttributeType; options?: { value: string }[] | null; source?: AttributeSource | null },
  next: { type: AttributeType; options?: { value: string }[] | null; source?: AttributeSource | null },
): boolean {
  if (prev.type !== next.type) return true;
  if (prev.source || next.source) return prev.source?.table !== next.source?.table || prev.source?.labelColumn !== next.source?.labelColumn;
  if (!hasOptions(prev.type)) return false;
  const kept = new Set((next.options ?? []).map((o) => o.value.trim()));
  return (prev.options ?? []).some((o) => !kept.has(o.value));
}
