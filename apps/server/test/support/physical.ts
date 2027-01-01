import { quoteIdent } from '../../src/modules/tables/ddl/physical';

// Track A Task 7f: tests read the STORED physical names (`data_tables.physical_name`, `data_columns.physical_name`)
// instead of recomputing them from ids, so the flip to readable names (Task 8) needed no edits in most specs.
// The only id-based spots are the creation seams below (a fixture that INSERTs a catalogue row must pick a name).

/** Workspace id -> `workspaces.key`, for the seeded workspaces and every workspace a factory created. */
const workspaceKeys = new Map<string, string>([
  ['acacacac-0000-0000-0000-000000000001', 'acme'],
  ['bbbbbbbb-0000-0000-0000-000000000001', 'globex_test'],
]);

/** Remembers a workspace's key (the factories call this right after creating one; `primeWorkspaceKey` reads it). */
export const rememberWorkspaceKey = (workspaceId: string, key: string): void => void workspaceKeys.set(workspaceId, key);

/** Reads `workspaces.key` with `adminSql` (a workspace the test created by hand) and remembers it for `dataSchemaOf`. */
export async function primeWorkspaceKey(sql: SqlFn, workspaceId: string): Promise<string> {
  const rows = await sql<{ key: string }>(`select key from public.workspaces where id = $1`, [workspaceId]);
  if (!rows[0]) throw new Error(`primeWorkspaceKey: unknown workspace ${workspaceId}`);
  rememberWorkspaceKey(workspaceId, rows[0].key);
  return rows[0].key;
}

/**
 * THE seam for a workspace's data schema in tests (re-exported by `factories.ts`): `data_<workspaces.key>`. Sync, from
 * a cache that the seed and every factory fill; a workspace created by hand needs `primeWorkspaceKey` first.
 */
export const dataSchemaOf = (workspaceId: string): string => {
  const key = workspaceKeys.get(workspaceId);
  if (!key) throw new Error(`dataSchemaOf: unknown workspace ${workspaceId} (call primeWorkspaceKey first)`);
  return `data_${key}`;
};

/** Any `adminSql`-shaped runner (`adminSql`, or a wrapper over a transaction client). */
export type SqlFn = <T = Record<string, unknown>>(query: string, params?: unknown[]) => Promise<T[]>;

/** `data_tables.physical_name` of a table. Throws when the table is unknown. */
export async function physicalOf(sql: SqlFn, tableId: string): Promise<string> {
  const rows = await sql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
  if (!rows[0]) throw new Error(`physicalOf: unknown table ${tableId}`);
  return rows[0].physical_name;
}

/** `data_columns.physical_name` of a column. Throws when the column is unknown. */
export async function columnPhysicalOf(sql: SqlFn, columnId: string): Promise<string> {
  const rows = await sql<{ physical_name: string }>(`select physical_name from public.data_columns where id = $1`, [columnId]);
  if (!rows[0]) throw new Error(`columnPhysicalOf: unknown column ${columnId}`);
  return rows[0].physical_name;
}

/** The quoted `"<schema>"."<physical table>"` of a table, from its stored name and its workspace's schema. */
export async function relOf(sql: SqlFn, tableId: string): Promise<string> {
  const rows = await sql<{ workspace_id: string; physical_name: string }>(
    `select workspace_id, physical_name from public.data_tables where id = $1`,
    [tableId],
  );
  if (!rows[0]) throw new Error(`relOf: unknown table ${tableId}`);
  return `${quoteIdent(dataSchemaOf(rows[0].workspace_id))}.${quoteIdent(rows[0].physical_name)}`;
}

/** Creation seam: a fixture stores the KEY as the physical name of a new table row (check: physical_name = key). */
export const newTablePhysicalName = (key: string): string => key;

/** Creation seam: a fixture stores the KEY as the physical name of a new live column row. */
export const newColumnPhysicalName = (key: string): string => key;

/** The `TableNames` the DDL builders take, from the stored names of a table (for fixtures that run builder SQL). */
export async function namesOf(sql: SqlFn, tableId: string): Promise<{ id: string; schema: string; physicalName: string }> {
  const rows = await sql<{ workspace_id: string; physical_name: string }>(`select workspace_id, physical_name from public.data_tables where id = $1`, [tableId]);
  if (!rows[0]) throw new Error(`namesOf: unknown table ${tableId}`);
  return { id: tableId, schema: dataSchemaOf(rows[0].workspace_id), physicalName: rows[0].physical_name };
}
