// The data schema of an imported workspace, replayed with the platform's own statement builders in the order the table service runs them
// (`tables.service.ts`): the schema and the per-workspace role, then each table with its columns, indexes and checks. The triggers, the system
// indexes and the link foreign keys come last (`finishTables`), after the rows are loaded, so a row keeps its own `created_by` and
// `search_text`, no second history row is written, and a self link or two tables that link each other can load.
import type { ColumnDTO, TableMeta } from '@wb/types';
import { takesChoices } from '../../modules/tables/ddl/column-types';
import {
  addColumnSql,
  createTableSql,
  indexSql,
  optionsCheckSql,
  requiredSql,
  ruleIssuesColumnSql,
  systemIndexesSql,
  triggersSql,
  uniqueIndexSql,
  workspaceSchemaSql,
} from '../../modules/tables/ddl/ddl-builder';
import { quoteIdent, tableRefSql, type TableNames } from '../../modules/tables/ddl/physical';
import { provisionSql } from '../../modules/platform/db-roles.logic';
import { toColumnDTO, type PhysicalColumnDTO } from '../../modules/tables/table-catalog';
import { MoveError } from './errors';
import type { Query } from './export';

/** The exported `public.data_tables` and `public.data_columns` rows, as the files hold them. */
export interface DataTableRow {
  id: string;
  workspace_id: string;
  physical_name: string;
  schema_version: string | number;
  checks?: unknown[] | null;
}
export type DataColumnRow = Parameters<typeof toColumnDTO>[0];

export interface ReplayTable {
  names: TableNames;
  meta: TableMeta;
  columns: PhysicalColumnDTO[];
  /** The link foreign keys, applied after the rows: `alter table … add constraint …`. */
  linkKeys: string[];
  /** `rel` as the guarded reference the platform names a data table by. */
  rel: string;
}

const LINK_STMT = /^(alter table .+? add column "[^"]+" \S+) constraint ("[^"]+") references (.+)$/s;

/** One table's statements and the parts the import needs later. Pure: no query. */
export function planTable(ws: string, schema: string, row: DataTableRow, columnRows: DataColumnRow[], namesById: Map<string, TableNames>): ReplayTable & { before: string[] } {
  const names: TableNames = { id: row.id, schema, physicalName: row.physical_name };
  const columns = columnRows.filter((c) => !c.is_system).map(toColumnDTO).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
  const before = [...createTableSql(names, ws)];
  const linkKeys: string[] = [];
  const physical = (c: PhysicalColumnDTO): PhysicalColumnDTO => c;
  if (columns.some((c) => c.calc != null) || (row.checks ?? []).length > 0) before.push(...ruleIssuesColumnSql(names));
  for (const col of columns.map(physical)) {
    let target: TableNames | undefined;
    if (col.type === 'link') {
      target = col.linkTableId ? namesById.get(col.linkTableId) : undefined;
      if (!target) throw new MoveError('replay_failed', 'a link column points at a table that is not in the export');
    }
    const stmts = addColumnSql(names, col, target);
    for (const stmt of stmts) {
      const m = LINK_STMT.exec(stmt);
      if (m) {
        before.push(m[1]!);
        linkKeys.push(`${m[1]!.slice(0, m[1]!.indexOf(' add column '))} add constraint ${m[2]} foreign key (${quoteIdent(col.physicalName)}) references ${m[3]}`);
      } else before.push(stmt);
    }
    // a soft-deleted column keeps its physical column and its rows, with no index or check
    if (col.deletedAt != null) continue;
    before.push(...indexSql(names, col));
    if (takesChoices(col.type)) before.push(...optionsCheckSql(names, col));
    if (col.required) before.push(...requiredSql(names, col));
    if (col.unique) before.push(...uniqueIndexSql(names, col));
  }
  const meta = { table: { id: row.id, workspaceId: ws }, schema, physicalName: row.physical_name, columnsByKey: new Map(columns.map((c) => [c.key, c as ColumnDTO])) } as unknown as TableMeta;
  // table-ref-lint: guard-covered (the import is the only writer of this workspace's schema until it commits)
  const { rel } = tableRefSql({ id: row.id, schema, physicalName: row.physical_name, schemaVersion: Number(row.schema_version) }, () => 'null');
  return { names, meta, columns, linkKeys, rel, before };
}

/** Everything of the data schema that comes before the rows. The statements run as the data role (the table owner). */
export async function replaySchema(db: Query, ws: string, schema: string, tables: DataTableRow[], columns: DataColumnRow[]): Promise<ReplayTable[]> {
  const namesById = new Map<string, TableNames>(tables.map((t) => [t.id, { id: t.id, schema, physicalName: t.physical_name }]));
  const plans = tables.map((t) =>
    planTable(
      ws,
      schema,
      t,
      columns.filter((c) => c.table_id === t.id),
      namesById,
    ),
  );
  await db.query('set local role wb_ddl').catch(() => {
    throw new MoveError('data_role_unavailable', 'the login cannot SET ROLE wb_ddl, which creates the data schema: use the owner login');
  });
  for (const stmt of [...workspaceSchemaSql(schema), ...provisionSql(ws, schema)]) await db.query(stmt);
  for (const p of plans) for (const stmt of p.before) await db.query(stmt);
  return plans.map(({ before: _before, ...rest }) => rest);
}

/** After the rows: the triggers, the system indexes and the link keys (still as the data role). */
export async function finishTables(db: Query, tables: ReplayTable[]): Promise<void> {
  for (const t of tables) {
    for (const stmt of [...triggersSql(t.meta), ...systemIndexesSql(t.names), ...t.linkKeys]) await db.query(stmt);
  }
}
