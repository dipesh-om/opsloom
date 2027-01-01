// Column levels (spec §5.5, track-k-access-workspace.md Task 10): per role, explicit `column_access` else derived
// from the role's table actions; the effective level is the union (max) over the subject's roles.
import { calcCapped, COLUMN_LEVEL_RANK, knownLevel, MASKABLE_TYPES, type CalcCapColumn } from '../../common/access/column-levels';
import type { AccessLevel, ColumnAccess, ColumnAccessLevel, MaskSpec, TableAction, TableMeta } from '@wb/types';

/** The parts of a role's resolved grant `columnLevels` needs (the same shape `AccessService.effectiveAccess` builds per role). */
export interface ColumnLevelGrant {
  roleKey: string;
  actions: TableAction[];
}

/** `columnLevelsWithVia`'s per-column result: the effective level plus the role (if any) that produced it. */
export interface ColumnLevelInfo {
  /** What `EffectiveAccess.columns` holds: a masked column is `hidden` here, so every "is it hidden?" check stays closed. */
  level: AccessLevel;
  /** The subject's role whose contribution equals the winning level; `null` when the level is `hidden` (no role to name). */
  via: string | null;
  /** Set when the subject sees the column masked (CE-A3): the winning role and the format. `level` is `hidden`, `via` null. */
  masked?: { via: string; spec: MaskSpec };
}

/**
 * Effective column levels for a subject holding `grants` (one entry per contributing role), given the workspace's
 * explicit `column_access` rows for this table, **plus** which role produced the winning level (Task 13 `explain`:
 * "readable via role <key>" / "editable via role <key>" / "hidden for every role" are worded from this):
 * - per role: explicit `column_access` (`roleKey` + `columnId`) wins; else `edit` if the role's actions include
 *   `edit`, `read` if they include `view`, else `hidden`;
 * - status columns (`type: 'status'`) and system columns (`isSystem`) are capped at `read` (never `edit`), whatever
 *   the source;
 * - the column's effective level is the maximum over the subject's roles (`hidden < masked < read < edit`, never derived
 *   as `masked`: masking is always an explicit row; a masked row on a column that cannot be masked, or an unknown stored
 *   level, resolves `hidden`) — "highest level
 *   wins" (Review Focus 5): hiding a column for one role the subject holds never overrides a base role that still
 *   reads it; `via` is the first role (in `grants` order) whose own level equals that maximum;
 * - a subject with no `view` action at all (from any role) sees every column `hidden`, regardless of `column_access`.
 * Soft-deleted columns (`deletedAt` set) are omitted.
 */
export function columnLevelsWithVia(table: TableMeta, grants: ColumnLevelGrant[], explicit: ColumnAccess[]): Record<string, ColumnLevelInfo> {
  const hasView = grants.some((g) => g.actions.includes('view'));
  const overridesByColumn = new Map<string, Map<string, ColumnAccessLevel>>();
  for (const e of explicit) {
    let byRole = overridesByColumn.get(e.columnId);
    if (!byRole) {
      byRole = new Map();
      overridesByColumn.set(e.columnId, byRole);
    }
    byRole.set(e.roleKey, knownLevel(e.level));
  }

  const out: Record<string, ColumnLevelInfo> = {};
  for (const col of table.columnsByKey.values()) {
    if (col.deletedAt) continue;
    if (!hasView) {
      out[col.key] = { level: 'hidden', via: null };
      continue;
    }
    const capped = col.type === 'status' || col.isSystem;
    const maskable = MASKABLE_TYPES.has(col.type) && !col.isSystem && !col.calc;
    let level: ColumnAccessLevel = 'hidden';
    let via: string | null = null;
    for (const g of grants) {
      let l: ColumnAccessLevel = overridesByColumn.get(col.id)?.get(g.roleKey) ?? (g.actions.includes('edit') ? 'edit' : g.actions.includes('view') ? 'read' : 'hidden');
      if (capped && l === 'edit') l = 'read';
      if (l === 'masked' && !maskable) l = 'hidden';
      if (COLUMN_LEVEL_RANK[l] > COLUMN_LEVEL_RANK[level]) {
        level = l;
        via = g.roleKey;
      }
    }
    out[col.key] = level === 'masked' ? { level: 'hidden', via: null, masked: { via: via!, spec: col.mask ?? { kind: 'full' } } } : { level: level as AccessLevel, via };
  }
  return capCalc(table, out, maskedAnywhere(table, explicit));
}

/** The keys of the table's columns that any role sees masked (an explicit `masked` row, for any role), CE-A3. */
export function maskedAnywhere(table: TableMeta, explicit: readonly ColumnAccess[]): Set<string> {
  const ids = new Set(explicit.filter((e) => knownLevel(e.level) === 'masked').map((e) => e.columnId));
  return new Set([...table.columnsByKey.values()].filter((c) => !c.deletedAt && ids.has(c.id)).map((c) => c.key));
}

/**
 * Applied last (Track R Task 51): a calculated column is never more visible than the columns it reads (`calcCapped`).
 * `via` stays the role that gave the column's own level, and is null when the cap hides it.
 */
function capCalc(table: TableMeta, info: Record<string, ColumnLevelInfo>, masked: ReadonlySet<string>): Record<string, ColumnLevelInfo> {
  const cols = [...table.columnsByKey.values()].filter((c) => !c.deletedAt);
  if (!cols.some((c) => c.calc)) return info;
  const levels: Record<string, AccessLevel> = {};
  for (const k of Object.keys(info)) levels[k] = info[k].level;
  const capped = calcCapped(levels, calcCapColumns(table, cols), masked);
  const out: Record<string, ColumnLevelInfo> = {};
  for (const k of Object.keys(info)) out[k] = capped[k] === info[k].level ? info[k] : { level: capped[k], via: capped[k] === 'hidden' ? null : info[k].via };
  return out;
}

/** The table's live columns as `calcCapped` sees them (calc spec, override and the read sets the catalog loaded). */
export function calcCapColumns(table: TableMeta, cols: readonly TableMeta['table']['columns'][number][]): CalcCapColumn[] {
  return cols.map((c) => ({ key: c.key, calc: c.calc, calcHiddenOverride: c.calcHiddenOverride, ...(table.calcOverrideReads?.get(c.key) ? { overrideReads: table.calcOverrideReads.get(c.key)! } : {}), ...(table.calcReads?.get(c.key) ? { reads: table.calcReads.get(c.key)! } : {}) }));
}

/** The levels only (drops `via`) — the one implementation `columnLevelsWithVia` builds on; see its doc comment. */
export function columnLevels(table: TableMeta, grants: ColumnLevelGrant[], explicit: ColumnAccess[]): Record<string, AccessLevel> {
  const withVia = columnLevelsWithVia(table, grants, explicit);
  const out: Record<string, AccessLevel> = {};
  for (const key of Object.keys(withVia)) out[key] = withVia[key].level;
  return out;
}

/** The columns `info` shows masked, key to format (CE-A3). Empty when none. */
export function maskedColumnsOf(info: Record<string, ColumnLevelInfo>): Record<string, MaskSpec> {
  return Object.fromEntries(Object.entries(info).flatMap(([k, v]) => (v.masked ? [[k, v.masked.spec] as const] : [])));
}
