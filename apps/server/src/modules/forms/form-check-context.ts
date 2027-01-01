import type { DefinitionCheckContext } from '@wb/forms/logic';
import { isAssignable, type ColumnDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { TableCatalog } from '../tables/table-catalog';

/**
 * Everything `checkDefinition` needs from the database, in the caller's tenant transaction (Track O Task 8):
 * the bound table's live columns (null for a form with no table), every live (not archived) table of the workspace as a link target (by id and by key),
 * connector operations as `<connector>.<operation>` (read-only flag), and functions by id (`published` = it has a published version and isn't archived; `versions` = its version ids, for pinned refs). Rows are read as the tenant (RLS applies) and always filtered by workspace.
 */
export async function loadCheckContext(
  tx: Transaction<DB>,
  ws: string,
  tableId: string | null,
  catalog: TableCatalog = new TableCatalog(),
): Promise<DefinitionCheckContext> {
  const columns: ColumnDTO[] | null = tableId === null ? null : [...(await catalog.load(tx, tableId, { workspaceId: ws })).columnsByKey.values()];

  const tables = (await sql<{ id: string; key: string }>`select id, key from public.data_tables where workspace_id = ${ws}::uuid and archived_at is null`.execute(tx)).rows;
  const tableIds = new Set<string>();
  const tableKeyToId = new Map<string, string>();
  for (const t of tables) {
    tableIds.add(t.id);
    tableIds.add(t.key);
    tableKeyToId.set(t.key, t.id);
  }

  const tableColumns = new Map<string, Set<string>>();
  const cols = (
    await sql<{ table_id: string; key: string }>`
      select c.table_id, c.key from public.data_columns c
      where c.workspace_id = ${ws}::uuid and c.deleted_at is null and not c.is_system and c.table_id = any(${[...tableKeyToId.values()]}::uuid[])`.execute(tx)
  ).rows;
  for (const c of cols) (tableColumns.get(c.table_id) ?? tableColumns.set(c.table_id, new Set()).get(c.table_id)!).add(c.key);

  const ops = (
    await sql<{ connector_key: string; key: string; read_only: boolean }>`
      select c.key as connector_key, o.key, o.read_only
      from public.connector_operations o
      join public.connectors c on c.workspace_id = o.workspace_id and c.id = o.connector_id
      where o.workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;
  const operations = new Map(ops.map((o) => [`${o.connector_key}.${o.key}`, { readOnly: o.read_only }]));

  const fns = (
    await sql<{ id: string; published: boolean; versions: string[] }>`
      select f.id, (f.published_version_id is not null and f.archived_at is null) as published,
             coalesce((select array_agg(v.id) from public.function_versions v
                        where v.workspace_id = f.workspace_id and v.function_id = f.id), '{}') as versions
      from public.functions f where f.workspace_id = ${ws}::uuid`.execute(tx)
  ).rows;
  const functions = new Map(fns.map((f) => [f.id, { published: f.published, versions: new Set(f.versions) }]));

  return { columns, tableIds, tableKeyToId, tableColumns, operations, functions, isAssignable };
}
