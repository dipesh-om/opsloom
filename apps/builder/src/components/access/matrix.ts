// Pure model of the access grids: the roles x actions matrix, column levels and the optimistic change helpers.
import type { AccessLevel, RoleDTO, TableAccessDTO, TableAccessGrant, TableAccessGrantInput, TableAction } from "@wb/types";

export const TABLE_ACTIONS: TableAction[] = ["view", "create", "edit", "delete", "comment", "assign", "export", "manage"];

export const ACTION_LABELS: Record<TableAction, string> = {
  view: "View",
  create: "Create",
  edit: "Edit",
  delete: "Delete",
  comment: "Comment",
  assign: "Assign",
  export: "Export",
  manage: "Manage",
};

export type MatrixRow = {
  roleKey: string;
  actions: TableAction[];
  scopes: TableAccessGrant["scopes"];
  /** `module`: no table grant; the row shows the module's default. */
  inheritedFrom: "module" | null;
  /** owner and admin hold every action on every row: shown as "all", not editable. */
  locked: boolean;
  /** A table grant exists while the module also has a default for the role (so "Reset to module default" applies). */
  overridesModule: boolean;
};

const ALL_ROLES = new Set(["owner", "admin"]);

/** One row per role: its table grant, else the module's default (marked), else nothing. */
export function grantsMatrix(dto: TableAccessDTO, roles: RoleDTO[]): MatrixRow[] {
  return roles.map((r) => {
    if (ALL_ROLES.has(r.key)) return { roleKey: r.key, actions: [...TABLE_ACTIONS], scopes: {}, inheritedFrom: null, locked: true, overridesModule: false };
    const own = dto.grants.find((g) => g.roleKey === r.key);
    const inherited = dto.inherited.find((g) => g.roleKey === r.key);
    if (own) return { roleKey: r.key, actions: own.actions, scopes: own.scopes, inheritedFrom: null, locked: false, overridesModule: !!inherited };
    if (inherited) return { roleKey: r.key, actions: inherited.actions, scopes: inherited.scopes, inheritedFrom: "module", locked: false, overridesModule: false };
    return { roleKey: r.key, actions: [], scopes: {}, inheritedFrom: null, locked: false, overridesModule: false };
  });
}

/** A copy of `m` without `key`. */
function omitKey<T extends object>(m: T, key: string): T {
  const copy = { ...m } as Record<string, unknown>;
  delete copy[key];
  return copy as T;
}

/**
 * The server refuses a grant that holds delete, scopes create or edit and has no `delete` key (an absent scope means every row, which would let
 * the role delete rows its edit scope keeps it from changing). So next to a scoped create or edit a held Delete always carries its key
 * (`null` = all rows: kept for a grant that already had it, never chosen for a newly ticked Delete); otherwise a `null` Delete key is left out, as every other action's "all rows".
 */
function withDeleteScope(actions: TableAction[], scopes: TableAccessGrant["scopes"]): TableAccessGrant["scopes"] {
  const scoped = scopes.create != null || scopes.edit != null;
  if (actions.includes("delete") && scoped) return "delete" in scopes ? scopes : { ...scopes, delete: null };
  return scopes.delete === null ? omitKey(scopes, "delete") : scopes;
}

/** The grant with `action` switched: removing an action removes its scope; adding keeps the canonical order. */
export function toggleAction(row: Pick<MatrixRow, "actions" | "scopes">, action: TableAction): TableAccessGrantInput {
  if (row.actions.includes(action)) {
    const actions = row.actions.filter((a) => a !== action);
    return { actions, scopes: withDeleteScope(actions, omitKey(row.scopes, action)) };
  }
  const actions = TABLE_ACTIONS.filter((a) => a === action || row.actions.includes(a));
  const scopes = { ...row.scopes };
  // a newly ticked Delete takes the narrower scope (Edit's, else Create's): "All rows" is for the user to choose
  if (action === "delete" && !("delete" in scopes)) {
    const narrow = scopes.edit ?? scopes.create;
    if (narrow != null) scopes.delete = narrow;
  }
  return { actions, scopes: withDeleteScope(actions, scopes) };
}

/** The grant with `action`'s row scope replaced (`null`: all rows, stored as no scope, except a Delete next to a scoped create or edit: see `withDeleteScope`). */
export function withScope(row: Pick<MatrixRow, "actions" | "scopes">, action: TableAction, scope: TableAccessGrant["scopes"][TableAction]): TableAccessGrantInput {
  const rest = omitKey(row.scopes, action);
  const next = scope === null || scope === undefined ? rest : { ...rest, [action]: scope };
  return { actions: [...row.actions], scopes: withDeleteScope(row.actions, next) };
}

/** The live row a scope edit applies to: it must still exist, be editable, and still grant `action`; else null. */
export function scopeTarget(rows: MatrixRow[], roleKey: string, action: TableAction): MatrixRow | null {
  const row = rows.find((r) => r.roleKey === roleKey);
  return row && !row.locked && row.actions.includes(action) ? row : null;
}

/** A column's level for a role: the explicit level, else inherited from the role's actions (edit: edit, view: read, none: hidden). */
export function columnLevel(dto: Pick<TableAccessDTO, "columns">, row: { actions: TableAction[] }, columnId: string, roleKey: string): { level: AccessLevel; inherited: boolean } {
  const own = dto.columns.find((c) => c.columnId === columnId && c.roleKey === roleKey);
  // a stored `masked` (CE-A3) has no builder control until A3.4: it shows as hidden, which is what it resolves to for reads
  if (own) return { level: own.level === "masked" ? "hidden" : own.level, inherited: false };
  return { level: row.actions.includes("edit") ? "edit" : row.actions.includes("view") ? "read" : "hidden", inherited: true };
}

/** One cell change of an optimistic grid: the value at `path` goes from `before` to `after` (`undefined` = absent). */
export type GridChange = { path: (string | number)[]; before: unknown; after: unknown };

function setAt(state: unknown, path: (string | number)[], value: unknown): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  const isArr = Array.isArray(state);
  const copy: Record<string | number, unknown> | unknown[] = isArr ? [...state] : { ...((state ?? {}) as Record<string, unknown>) };
  const cur = (copy as Record<string | number, unknown>)[head];
  if (rest.length === 0 && value === undefined && !isArr) delete (copy as Record<string | number, unknown>)[head];
  else (copy as Record<string | number, unknown>)[head] = setAt(cur, rest, value);
  return copy;
}

/** The state with the change undone: exact when nothing else touched the cell (an absent `before` removes the key). */
export function rollback<S>(state: S, change: GridChange): S {
  return setAt(state, change.path, change.before) as S;
}

/**
 * Unchecking a role's last action would send `actions: []`, which the server treats as removing the table grant, so a
 * module default (or the inherited actions) would show through: there is no table-level "none" (OPEN INTERFACE
 * QUESTION in the access tab). True when `action` is the row's last one and the row has a module default behind it.
 */
export function cannotEmpty(row: Pick<MatrixRow, "actions" | "inheritedFrom" | "overridesModule" | "locked">, action: TableAction): boolean {
  return !row.locked && (row.inheritedFrom === "module" || row.overridesModule) && row.actions.length === 1 && row.actions[0] === action;
}
