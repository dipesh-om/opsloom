import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

// (Task 28, spec §Dependencies D1) Which reports of a workspace read a table or a column. Two sources, both needed:
//  * `private.report_column_refs` (what a built report's live definition names), and
//  * `pg_depend`/`pg_rewrite` on the physical table: the report's matview `r_<key>` and, while a build is in flight, its
//    build-time copy `r_<key>__n`, which is created without the table lock and before `live_definition` is set. The
//    catalog is the truth about what the database would refuse to drop or retype; `reports.source_table_ids` is not (a
//    draft edit overwrites it).
// Callers run these as `wb_app` (reports and `report_column_refs` are its tables), inside the table's lock.

export interface DependentReport {
  id: string;
  key: string;
  name: string;
}

/** Matviews (`r_<key>`, `r_<key>__n`) of the workspace schema that depend on the table, or on one of its columns, mapped back to live reports by key. */
async function dependingOnCatalog(tx: Transaction<DB>, ws: string, schema: string, rel: string, physicalColumn: string | null): Promise<DependentReport[]> {
  return (
    await sql<DependentReport>`
      select r.id, r.key, r.name
        from public.reports r
       where r.workspace_id = ${ws}::uuid and r.deleted_at is null
         and exists (
           select 1
             from pg_depend d
             join pg_rewrite rw on rw.oid = d.objid and d.classid = 'pg_rewrite'::regclass
             join pg_class c on c.oid = rw.ev_class and c.relkind = 'm'
             join pg_namespace n on n.oid = c.relnamespace and n.nspname = ${schema}
             left join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
            where d.refclassid = 'pg_class'::regclass and d.refobjid = ${rel}::regclass
              and c.relname in ('r_' || r.key, 'r_' || r.key || '__n')
              and (${physicalColumn}::text is null or a.attname = ${physicalColumn}::text))
       order by r.key`.execute(tx)
  ).rows;
}

/** Reports (not deleted, not broken) that read the column: built ones (by definition) and in-flight builds (by catalog). At most `limit`. */
export async function reportsUsingColumn(
  tx: Transaction<DB>,
  ws: string,
  col: { id: string; physicalName: string },
  table: { schema: string; rel: string },
  limit: number,
): Promise<DependentReport[]> {
  const built = (
    await sql<DependentReport>`
      select distinct report_id as id, report_key as key, report_name as name from private.report_column_refs
       where workspace_id = ${ws}::uuid and column_id = ${col.id}::uuid and report_status <> 'broken'`.execute(tx)
  ).rows;
  const inCatalog = await dependingOnCatalog(tx, ws, table.schema, table.rel, col.physicalName);
  const byId = new Map<string, DependentReport>();
  for (const r of [...built, ...inCatalog]) if (!byId.has(r.id)) byId.set(r.id, r);
  return [...byId.values()].sort((x, y) => x.key.localeCompare(y.key)).slice(0, limit);
}

/** Every report of the workspace whose objects depend on the table (any column, in-flight copies included), plus those whose draft still names it. */
export async function reportsOnTable(tx: Transaction<DB>, ws: string, tableId: string, table: { schema: string; rel: string }): Promise<{ id: string; key: string }[]> {
  const catalog = await dependingOnCatalog(tx, ws, table.schema, table.rel, null);
  const drafts = (
    await sql<{ id: string; key: string }>`
      select id, key from public.reports
       where workspace_id = ${ws}::uuid and deleted_at is null and ${tableId}::uuid = any(source_table_ids)`.execute(tx)
  ).rows;
  const byId = new Map<string, { id: string; key: string }>();
  for (const r of [...catalog, ...drafts]) if (!byId.has(r.id)) byId.set(r.id, { id: r.id, key: r.key });
  return [...byId.values()].sort((x, y) => x.id.localeCompare(y.id));
}
