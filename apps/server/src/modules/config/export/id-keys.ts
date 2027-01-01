import { sql, type RawBuilder, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';

const miss = (what: string): never => {
  // the message never carries the id: an id of the source workspace has no meaning outside it
  throw new PlatformError('internal', `export: unknown id (${what})`);
};

/**
 * The key of every id the exporters meet (config as code, spec section 5: references in files are key paths, never ids). One load per
 * export, inside the export's own transaction, so every lookup answers from the same snapshot. A lookup that misses throws: the
 * exporter must never write an id into a file.
 */
export class IdKeys {
  private constructor(
    private readonly tables: ReadonlyMap<string, string>,
    private readonly columns: ReadonlyMap<string, { table: string; key: string }>,
    private readonly forms: ReadonlyMap<string, string>,
    private readonly functions: ReadonlyMap<string, string>,
    private readonly rules: ReadonlyMap<string, string>,
    private readonly workflows: ReadonlyMap<string, string>,
    private readonly operations: ReadonlyMap<string, string>,
    private readonly roles: ReadonlySet<string>,
  ) {}

  static async load(tx: Transaction<DB>, ws: string): Promise<IdKeys> {
    const pairs = async (query: RawBuilder<{ id: string; key: string }>): Promise<Map<string, string>> =>
      new Map((await query.execute(tx)).rows.map((r) => [r.id, r.key]));
    const tables = await pairs(sql<{ id: string; key: string }>`select id, key from public.data_tables where workspace_id = ${ws}::uuid`);
    const columnRows = await sql<{ id: string; key: string; table_id: string }>`
      select id, key, table_id from public.data_columns where workspace_id = ${ws}::uuid and deleted_at is null`.execute(tx);
    const columns = new Map(columnRows.rows.map((c) => [c.id, { table: tables.get(c.table_id) ?? miss('table'), key: c.key }]));
    const operations = new Map(
      (
        await sql<{ id: string; connector: string; key: string }>`
          select o.id, c.key as connector, o.key from public.connector_operations o
            join public.connectors c on c.workspace_id = o.workspace_id and c.id = o.connector_id
           where o.workspace_id = ${ws}::uuid`.execute(tx)
      ).rows.map((o) => [o.id, `${o.connector}.${o.key}`]),
    );
    const roles = new Set((await sql<{ key: string }>`select key from public.workspace_roles where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((r) => r.key));
    return new IdKeys(
      tables,
      columns,
      await pairs(sql<{ id: string; key: string }>`select id, key from public.forms where workspace_id = ${ws}::uuid`),
      await pairs(sql<{ id: string; key: string }>`select id, key from public.functions where workspace_id = ${ws}::uuid`),
      await pairs(sql<{ id: string; key: string }>`select id, key from public.rules where workspace_id = ${ws}::uuid`),
      await pairs(sql<{ id: string; key: string }>`select id, key from public.workflows where workspace_id = ${ws}::uuid`),
      operations,
      roles,
    );
  }

  table(id: string): string {
    return this.tables.get(id) ?? miss('table');
  }
  /** `table.column` of a live column. */
  column(id: string): string {
    const c = this.columns.get(id) ?? miss('column');
    return `${c.table}.${c.key}`;
  }
  /** The column key alone (no table), for references that stay inside one table. */
  columnKey(id: string): string {
    return (this.columns.get(id) ?? miss('column')).key;
  }
  form(id: string): string {
    return this.forms.get(id) ?? miss('form');
  }
  function(id: string): string {
    return this.functions.get(id) ?? miss('function');
  }
  rule(id: string): string {
    return this.rules.get(id) ?? miss('rule');
  }
  workflow(id: string): string {
    return this.workflows.get(id) ?? miss('workflow');
  }
  /** `connector.operation` */
  op(id: string): string {
    return this.operations.get(id) ?? miss('operation');
  }
  /** The key of a function, or undefined for an id that names none (a reference the package cannot carry). */
  maybeFunction(id: string): string | undefined {
    return this.functions.get(id);
  }
  /** `owner` and `admin` (built in, never in the package but always resolvable) or a role of the workspace. */
  hasRole(key: string): boolean {
    return key === 'owner' || key === 'admin' || this.roles.has(key);
  }
  /** A role is already referenced by key; this checks that it is a role of the workspace and hands the key back. */
  role(key: string): string {
    return this.roles.has(key) ? key : miss('role');
  }
}
