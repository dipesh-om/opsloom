import { configColumnProblem } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';

/**
 * (CE-L2 17) The rules of a config-data table's columns, applied wherever a column is added, changed or restricted AFTER the table became config
 * (the flip itself checks the columns it has). The same reading as the flip: a personal, masked or restricted column, a file column
 * (`config_personal_column`, `config_file_column`) and a link to a table that is not config (`config_links_operational`) cannot be in a config table.
 * `roles` are the roles the tables of one unit of work end with (a config apply), so a package that flips tables and adds their links is judged by the final roles.
 * Codes and column keys only.
 */
export type ConfigRoles = ReadonlyMap<string, 'config' | 'operational'>;

export interface ConfigColumnFacts {
  key: string;
  type: string;
  masked?: boolean;
  restricted?: boolean;
  linkTableId?: string | null;
}

const refuse = (reason: string, key: string): PlatformError => new PlatformError('invalid_definition', 'This table cannot hold config data', { reason, columns: [key] });

async function roleOf(tx: Transaction<DB>, ws: string, tableId: string, roles?: ConfigRoles): Promise<string | undefined> {
  const set = roles?.get(tableId);
  if (set !== undefined) return set;
  return (await sql<{ data_role: string }>`select data_role from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid`.execute(tx)).rows[0]?.data_role;
}

/** Whether the table is config data (judged by `roles` first). */
export async function isConfigTable(tx: Transaction<DB>, ws: string, tableId: string, roles?: ConfigRoles): Promise<boolean> {
  return (await roleOf(tx, ws, tableId, roles)) === 'config';
}

/** Throws when `col` cannot be a column of the table, and only when the table is config data. */
export async function assertConfigColumn(tx: Transaction<DB>, ws: string, tableId: string, col: ConfigColumnFacts, roles?: ConfigRoles): Promise<void> {
  if (!(await isConfigTable(tx, ws, tableId, roles))) return;
  const problem = configColumnProblem({ type: col.type, masked: col.masked === true, restricted: col.restricted === true }, true);
  if (problem) throw refuse(problem, col.key);
  if (col.type === 'link' && col.linkTableId && col.linkTableId !== tableId && !(await isConfigTable(tx, ws, col.linkTableId, roles))) throw refuse('config_links_operational', col.key);
}
