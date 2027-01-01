import type { PackageModel, TableBundle, TableFile } from '@wb/config-format';
import { isUuid, type FilterItem } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { WorkspaceSchemas } from '../../tables/workspace-schemas';
import { exportAccess } from './export-access';
import { exportRows, isNeverInRows, type RowsColumn, type RowsReader, type RowsTable } from './export-rows';
import { exportViews, type ViewColumn } from './export-views';
import type { IdKeys } from './id-keys';

type ColumnFile = TableFile['columns'][number];
type Settings = NonNullable<TableFile['settings']>;

interface TableRow {
  id: string;
  key: string;
  module_id: string;
  name: string;
  singular_name: string | null;
  icon: string | null;
  color: string | null;
  position: number;
  record_prefix: string | null;
  title_column_id: string | null;
  row_key_column_id: string | null;
  data_role: string;
  settings: Record<string, unknown> | null;
  checks: unknown;
  physical_name: string;
  schema_version: string | number;
}
interface ColumnRow {
  id: string;
  table_id: string;
  key: string;
  label: string;
  type: string;
  position: number;
  required: boolean;
  unique: boolean;
  default_value: unknown;
  options: Record<string, unknown> | null;
  rules: Record<string, unknown> | null;
  width: number | null;
  hidden: boolean;
  is_system: boolean;
  link_table_id: string | null;
  link_on_delete: string | null;
  status_workflow_id: string | null;
  calc: unknown;
  calc_hidden_override: boolean;
  mask: unknown;
  physical_name: string;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const present = (o: Record<string, unknown> | null): o is Record<string, unknown> => o !== null && Object.keys(o).length > 0;

/** A column reference of a stored config (a birthday rule, a filter) as a column key: an id (older writers) becomes its key. */
const colRef = (ik: IdKeys, v: string): string => (isUuid(v) ? ik.columnKey(v) : v);
const filterKeys = (ik: IdKeys, items: FilterItem[]): FilterItem[] =>
  items.map((i) => ('any' in i ? { any: i.any.map((c) => ({ ...c, column: colRef(ik, c.column) })) } : { ...i, column: colRef(ik, i.column) }));

function columnFile(c: ColumnRow, ik: IdKeys): ColumnFile {
  return {
    key: c.key,
    label: c.label,
    type: c.type as ColumnFile['type'],
    position: c.position,
    ...(c.required ? { required: true } : {}),
    ...(c.unique ? { unique: true } : {}),
    ...(c.default_value !== null ? { defaultValue: c.default_value as ColumnFile['defaultValue'] } : {}),
    ...(present(c.options) ? { options: c.options as ColumnFile['options'] } : {}),
    ...(present(c.rules) ? { rules: c.rules as ColumnFile['rules'] } : {}),
    ...(c.width !== null ? { width: c.width } : {}),
    ...(c.hidden ? { hidden: true } : {}),
    ...(c.type === 'link' && c.link_table_id !== null ? { link: { table: ik.table(c.link_table_id), onDelete: (c.link_on_delete ?? 'restrict') as 'restrict' | 'set_null' | 'cascade' } } : {}),
    ...(c.status_workflow_id !== null ? { statusWorkflow: ik.workflow(c.status_workflow_id) } : {}),
    ...(c.calc != null ? { calc: c.calc as ColumnFile['calc'] } : {}),
    ...(c.calc_hidden_override ? { calcHiddenOverride: true } : {}),
    ...(c.mask != null ? { mask: c.mask as ColumnFile['mask'] } : {}),
  };
}

/**
 * Related views name ids in the DTO (link column, grouping column, columns, status column); the file names keys: `linkColumn` is
 * `table.column`, the others are column keys. A view whose ids no longer resolve (a column deleted afterwards) is left out, as the
 * builder leaves it out of the listing.
 */
function relatedViewsFile(raw: unknown, ik: IdKeys, exportedColumns: ReadonlySet<string>): NonNullable<Settings['relatedViews']> {
  const out: NonNullable<Settings['relatedViews']> = [];
  for (const v of raw as Record<string, any>[]) {
    try {
      const source =
        v.source.kind === 'step'
          ? { kind: 'step' as const, statusColumn: ik.columnKey(v.source.statusColumnId) }
          : {
              kind: 'link' as const,
              linkColumn: ik.column(v.source.linkColumnId),
              ...(v.source.groupBy !== undefined ? { groupBy: ik.columnKey(v.source.groupBy) } : {}),
              ...(v.source.order !== undefined ? { order: v.source.order } : {}),
            };
      // a link column of a table that is archived (or whose link column was left out) is not in the package
      if (source.kind === 'link' && !exportedColumns.has(source.linkColumn)) continue;
      out.push({
        key: v.key,
        label: v.label,
        source,
        ...(v.columns !== undefined ? { columns: (v.columns as string[]).map((id) => ik.columnKey(id)) } : {}),
        ...(v.filters !== undefined ? { filters: filterKeys(ik, v.filters) } : {}),
        placements: v.placements,
      });
    } catch (e) {
      if (!(e instanceof PlatformError && e.code === 'internal')) throw e;
    }
  }
  return out.sort((a, b) => byText(a.key, b.key));
}

function settingsFile(raw: Record<string, unknown> | null, ik: IdKeys, exportedColumns: ReadonlySet<string>): TableFile['settings'] {
  if (!raw) return undefined;
  const s: Settings = {};
  if (typeof raw.createFormId === 'string') s.createForm = ik.form(raw.createFormId);
  if (typeof raw.editFormId === 'string') s.editForm = ik.form(raw.editFormId);
  if (raw.recordLayout !== undefined) s.recordLayout = raw.recordLayout as Settings['recordLayout'];
  if (raw.countPills !== undefined) s.countPills = raw.countPills as Settings['countPills'];
  if (Array.isArray(raw.relatedViews) && raw.relatedViews.length > 0) {
    const views = relatedViewsFile(raw.relatedViews, ik, exportedColumns);
    if (views.length > 0) s.relatedViews = views;
  }
  if (raw.birthdayRule !== undefined) {
    const b = raw.birthdayRule as Record<string, any>;
    s.birthdayRule = {
      ...b,
      dobColumn: colRef(ik, b.dobColumn),
      schemeColumn: colRef(ik, b.schemeColumn),
      contactColumn: colRef(ik, b.contactColumn),
      ...(b.nameColumn !== undefined ? { nameColumn: colRef(ik, b.nameColumn) } : {}),
      ...(b.eligible !== undefined ? { eligible: filterKeys(ik, b.eligible) } : {}),
    } as Settings['birthdayRule'];
  }
  return Object.keys(s).length > 0 ? s : undefined;
}

/** A table prefix for a table stored without one (the builder always sets one): the key's letters, upper case, at most 6. */
const prefixOf = (t: TableRow): string => {
  const p = (t.record_prefix ?? t.key.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase()).replace(/^[^A-Z]+/, '');
  return p === '' ? 'T' : p;
};

/**
 * Every live table of the workspace as a `TableBundle`: `table.yaml`, access, shared views and, for config-data tables only, rows. All
 * ids become keys. Archived tables and deleted columns are not exported. Reads inside the caller's transaction.
 */
export async function exportTables(tx: Transaction<DB>, ctx: TenantContext, ik: IdKeys, rowsReader?: RowsReader): Promise<PackageModel['tables']> {
  const ws = ctx.workspaceId;
  const tables = (
    await sql<TableRow>`
      select id, key, module_id, name, singular_name, icon, color, position, record_prefix, title_column_id, row_key_column_id, data_role,
             settings, checks, physical_name, schema_version
        from public.data_tables where workspace_id = ${ws}::uuid and archived_at is null order by key`.execute(tx)
  ).rows;
  const modules = new Map(
    (await sql<{ id: string; key: string }>`select id, key from public.modules where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((m) => [m.id, m.key]),
  );
  const columnRows = (
    await sql<ColumnRow>`
      select id, table_id, key, label, type, position, required, "unique", default_value, options, rules, width, hidden, is_system, link_table_id,
             link_on_delete, status_workflow_id, calc, calc_hidden_override, mask, physical_name
        from public.data_columns where workspace_id = ${ws}::uuid and deleted_at is null order by position, key`.execute(tx)
  ).rows;
  // a column that any role sees masked or hidden: its values never reach a file (rows) and no view filter on it does either
  const restrictedIds = new Set(
    (await sql<{ column_id: string }>`select distinct column_id from public.column_access where workspace_id = ${ws}::uuid and level in ('masked', 'hidden')`.execute(tx)).rows.map((r) => r.column_id),
  );
  const exported = new Set(tables.map((t) => t.id));
  // an archived table is absent from the package, so a link column to it has no target to name: the column is left out with it
  const toArchived = (c: ColumnRow): boolean => c.type === 'link' && c.link_table_id !== null && !exported.has(c.link_table_id);
  const kept = columnRows.filter((c) => exported.has(c.table_id) && !toArchived(c));
  const columnsOf = new Map<string, ColumnRow[]>();
  for (const c of kept) columnsOf.set(c.table_id, [...(columnsOf.get(c.table_id) ?? []), c]);
  const columnKeys = new Map(kept.map((c) => [c.id, c.key]));
  const tableKeyOf = new Map(tables.map((t) => [t.id, t.key]));
  const exportedColumns = new Set(kept.map((c) => `${tableKeyOf.get(c.table_id)}.${c.key}`));

  const access = await exportAccess(tx, ws, ik, columnKeys);
  const viewColumns = new Map<string, ReadonlyMap<string, ViewColumn>>(
    tables.map((t) => [t.id, new Map((columnsOf.get(t.id) ?? []).map((c) => [c.key, { type: c.type, neverInRows: isNeverInRows({ type: c.type, mask: c.mask, restricted: restrictedIds.has(c.id) }) }]))]),
  );
  const views = await exportViews(tx, ws, viewColumns);

  const configTables: RowsTable[] = tables
    .filter((t) => t.data_role === 'config')
    .map((t) => ({
      id: t.id,
      key: t.key,
      physicalName: t.physical_name,
      schemaVersion: Number(t.schema_version),
      rowKeyColumnId: t.row_key_column_id,
      columns: (columnsOf.get(t.id) ?? []).map(
        (c): RowsColumn => ({ id: c.id, key: c.key, type: c.type, physicalName: c.physical_name, isSystem: c.is_system, calc: c.calc, mask: c.mask, restricted: restrictedIds.has(c.id), linkTableId: c.link_table_id }),
      ),
    }));
  const rows = configTables.length > 0 ? await exportRows(tx, await WorkspaceSchemas.of(tx, ws), configTables, rowsReader) : new Map();

  const moduleKey = (t: TableRow): string => {
    const key = modules.get(t.module_id);
    if (key === undefined) throw new PlatformError('internal', `export: table ${t.key} names a module that does not exist`);
    return key;
  };
  const out: PackageModel['tables'] = {};
  for (const t of tables) {
    const checks = Array.isArray(t.checks) ? (t.checks as NonNullable<TableFile['checks']>) : [];
    const settings = settingsFile(t.settings, ik, exportedColumns);
    const file: TableFile = {
      key: t.key,
      module: moduleKey(t),
      name: t.name,
      singularName: t.singular_name ?? t.name,
      ...(t.icon !== null ? { icon: t.icon } : {}),
      ...(t.color !== null ? { color: t.color } : {}),
      position: t.position,
      recordPrefix: prefixOf(t),
      // resolved against the kept columns only: a column left out (link to an archived table) leaves no dangling reference
      ...(t.title_column_id !== null && columnKeys.has(t.title_column_id) ? { titleColumn: columnKeys.get(t.title_column_id)! } : {}),
      data: t.data_role === 'config' ? 'config' : 'operational',
      ...(t.row_key_column_id !== null && columnKeys.has(t.row_key_column_id) ? { rowKey: columnKeys.get(t.row_key_column_id)! } : {}),
      ...(settings ? { settings } : {}),
      columns: (columnsOf.get(t.id) ?? []).filter((c) => !c.is_system).map((c) => columnFile(c, ik)),
      ...(checks.length > 0 ? { checks: [...checks].sort((a, b) => byText(a.key, b.key)) } : {}),
    };
    const bundle: TableBundle = {
      table: file,
      access: access.get(t.id) ?? { grants: [], columns: [] },
      views: views.get(t.id) ?? {},
      ...(rows.has(t.id) ? { rows: rows.get(t.id) } : {}),
    };
    out[t.key] = bundle;
  }
  return out;
}
