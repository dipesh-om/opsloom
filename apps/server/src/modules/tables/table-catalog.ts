import { Injectable } from '@nestjs/common';
import {
  type CellValue,
  type ColumnDTO,
  type ColumnOptions,
  type ColumnRules,
  type ColumnType,
  isUuid,
  type LinkOnDelete,
  type RowCheck,
  type TableDTO,
  type TableMeta,
  type TableSettings,
  type TableWorkflowDTO,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { parseMaskSpec } from '../../common/access/column-levels';
import { notFound, PlatformError } from '../../common/errors';
import { cacheWorkspace, metadataCache, metadataVersion } from '../../db/metadata-cache';
import { isPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { withRole } from './ddl/ddl-executor';
import { quoteIdent, sequenceName } from './ddl/physical';
import { WorkspaceSchemas } from './workspace-schemas';

export type PhysicalColumnDTO = ColumnDTO & { physicalName: string };

interface TableRow {
  id: string;
  workspace_id: string;
  module_id: string;
  key: string;
  name: string;
  singular_name: string | null;
  icon: string | null;
  color: string | null;
  position: number;
  record_prefix: string | null;
  title_column_id: string | null;
  physical_name: string;
  settings: TableSettings | null;
  archived_at: Date | string | null;
  ddl_in_progress: boolean;
  checks: RowCheck[] | null;
  schema_version: string | number;
  data_role: string;
  row_key_column_id: string | null;
}

interface ColumnRow {
  id: string;
  table_id: string;
  key: string;
  label: string;
  type: string;
  physical_name: string;
  position: number;
  required: boolean;
  unique: boolean;
  default_value: CellValue | null;
  options: ColumnOptions | null;
  rules: ColumnRules | null;
  width: number | null;
  hidden: boolean;
  is_system: boolean;
  link_table_id: string | null;
  link_on_delete: LinkOnDelete | null;
  status_workflow_id: string | null;
  deleted_at: Date | string | null;
  index_status: ColumnDTO['indexStatus'];
  calc: ColumnDTO['calc'];
  calc_status: ColumnDTO['calcStatus'];
  calc_hidden_override: boolean;
  calc_override_reads?: string[] | null;
  mask?: ColumnDTO['mask'];
}

interface WorkflowRow {
  id: string;
  table_id: string;
  workflow_id: string;
  status_column_id: string;
  start_policy: TableWorkflowDTO['startPolicy'];
  start_condition: TableWorkflowDTO['startCondition'];
  start_checks: TableWorkflowDTO['startChecks'] | null;
  restart_policy: TableWorkflowDTO['restartPolicy'];
}

const iso = (v: Date | string | null): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());

export function toColumnDTO(r: ColumnRow): PhysicalColumnDTO {
  return {
    id: r.id,
    tableId: r.table_id,
    key: r.key,
    label: r.label,
    type: r.type as ColumnType,
    position: r.position,
    required: r.required,
    unique: r.unique,
    defaultValue: r.default_value ?? null,
    options: r.options ?? {},
    rules: r.rules ?? {},
    width: r.width,
    hidden: r.hidden,
    isSystem: r.is_system,
    linkTableId: r.link_table_id,
    linkOnDelete: r.link_on_delete,
    statusWorkflowId: r.status_workflow_id,
    deletedAt: iso(r.deleted_at),
    indexStatus: r.index_status,
    calc: r.calc ?? null,
    calcStatus: r.calc_status ?? null,
    calcHiddenOverride: r.calc_hidden_override ?? false,
    mask: r.mask == null ? null : parseMaskSpec(r.mask),
    physicalName: r.physical_name,
  };
}

function toWorkflowDTO(r: WorkflowRow): TableWorkflowDTO {
  return {
    id: r.id,
    tableId: r.table_id,
    workflowId: r.workflow_id,
    statusColumnId: r.status_column_id,
    startPolicy: r.start_policy,
    startCondition: r.start_condition ?? null,
    restartPolicy: r.restart_policy,
    startChecks: r.start_checks ?? [],
  };
}

/** Optional scoping of a catalog load (additive to 02 §3). */
export interface CatalogScope {
  /**
   * The workspace the caller acts in (`ctx.workspaceId`). The tenant wall alone admits every workspace the user is an
   * active member of, so an id that did not come through TenantGuard (a request body, a link target, a job payload)
   * could name a table of the user's OTHER workspace; with this set such a table is `not_found`. Pass it whenever a
   * `TenantContext` is at hand.
   */
  workspaceId?: string;
  /** Never read or fill the metadata cache for this call (e.g. the retry after a stale-version failure). */
  noCache?: boolean;
}

/** The error says the names the statement used are no longer current: the guard's WB001, or a `schema_changed` PlatformError (RowWriter, `mapPgError`). */
const isSchemaChangedError = (e: unknown): boolean =>
  (isPgError(e) && e.code === 'WB001') || (e instanceof PlatformError && e.code === 'schema_changed');

/**
 * Loads a table's metadata (`TableMeta`) in the caller's transaction. Callable from any service transaction, also
 * `withDdl`: the reads run as `wb_app`, so the tenant wall applies (a table the transaction's actor cannot see is
 * `not_found`); `scope.workspaceId` additionally pins the workspace. Deleted columns are left out of `columnsByKey`
 * and `table.columns`.
 */
@Injectable()
export class TableCatalog {
  async load(tx: Transaction<DB>, tableId: string, scope: CatalogScope = {}): Promise<TableMeta> {
    if (!isUuid(tableId)) throw notFound();
    // The cache's workspace is the one the TRANSACTION was opened for; a scope naming another workspace is never cached.
    const ws = scope.noCache || (scope.workspaceId !== undefined && scope.workspaceId !== cacheWorkspace(tx)) ? null : cacheWorkspace(tx);
    // The committed metadata version, read BEFORE the data: an entry is valid only at exactly this version (db/metadata-cache.ts).
    const version = await metadataVersion(tx, ws);
    if (ws === null || version === null) return withRole(tx, 'wb_app', () => this.#load(tx, tableId, scope));
    const hit = metadataCache.get<TableMeta>(ws, 'table', tableId, version, (m) => m.table.id === tableId && m.table.workspaceId === ws);
    if (hit) return hit;
    return metadataCache.single(ws, 'table', tableId, version, async () => {
      const meta = await withRole(tx, 'wb_app', () => this.#load(tx, tableId, scope));
      if (meta.table.workspaceId === ws) metadataCache.put(ws, 'table', tableId, version, meta);
      return meta;
    });
  }

  /**
   * Loads the metadata of `tableIds` and runs `fn` in ONE transaction of `runner` (e.g. `(f) => db.withTenant(ctx, f)`).
   * When `fn` fails, the SQLSTATE alone decides nothing: the `schema_version` of every table is re-read in a fresh short
   * transaction, and `fn` runs once more (fresh transaction, freshly loaded metas) only if some version differs from the
   * one its metas carried, or the error is itself `WB001` / `schema_changed`. Otherwise the ORIGINAL error is rethrown
   * unchanged (a 42703/42P01 with an unmoved version is a bug, a 500). So an un-versioned error after a concurrent type
   * change (42883, 42804, 22P02) is retried because the version moved. A stale failure of the retried attempt is
   * `409 schema_changed` (no detail); any other error propagates. `fn` must be repeatable (no side effects outside
   * `tx`). Not for writes inside a larger unit of work: those let the error reach the unit's owner.
   */
  async withMeta<T>(
    runner: (fn: (tx: Transaction<DB>) => Promise<T>) => Promise<T>,
    tableIds: string[],
    fn: (tx: Transaction<DB>, metas: Map<string, TableMeta>) => Promise<T>,
    scope: CatalogScope = {},
  ): Promise<T> {
    let used = new Map<string, number>();
    let retrying = false;
    const attempt = (): Promise<T> =>
      runner(async (tx) => {
        const metas = new Map<string, TableMeta>();
        used = new Map();
        for (const id of tableIds) {
          const m = await this.load(tx, id, retrying ? { ...scope, noCache: true } : scope);
          metas.set(id, m);
          used.set(id, m.schemaVersion);
        }
        return fn(tx, metas);
      });
    const stale = async (err: unknown): Promise<boolean> => {
      if (isSchemaChangedError(err)) return true;
      if (used.size === 0) return false;
      try {
        return await this.#versionsMoved(runner, used);
      } catch {
        return false; // the re-read itself failed: the original error is the truth
      }
    };
    try {
      return await attempt();
    } catch (err) {
      if (!(await stale(err))) throw err;
    }
    retrying = true; // the first attempt used metadata the database has moved past: re-read it, and drop what the cache holds
    metadataCache.invalidateAll();
    try {
      return await attempt();
    } catch (err) {
      if (await stale(err)) throw new PlatformError('schema_changed', 'This table changed; reload and try again');
      throw err;
    }
  }

  /** True when any table's current `schema_version` differs from `used` (a vanished table counts as moved). Own short transaction. */
  async #versionsMoved<T>(
    runner: (fn: (tx: Transaction<DB>) => Promise<T>) => Promise<T>,
    used: Map<string, number>,
  ): Promise<boolean> {
    const ids = [...used.keys()];
    const rows = await (runner as unknown as <R>(f: (tx: Transaction<DB>) => Promise<R>) => Promise<R>)((tx) =>
      withRole(tx, 'wb_app', async () =>
        (
          await sql<{ id: string; schema_version: string }>`
            select id, schema_version from public.data_tables where id = any(${ids}::uuid[])`.execute(tx)
        ).rows,
      ),
    );
    const now = new Map(rows.map((r) => [r.id, Number(r.schema_version)]));
    return ids.some((id) => now.get(id) !== used.get(id));
  }

  /** The table of a live column plus the column itself; unknown or deleted column → `not_found`. */
  async loadByColumn(
    tx: Transaction<DB>,
    columnId: string,
    scope: CatalogScope = {},
  ): Promise<{ meta: TableMeta; column: PhysicalColumnDTO }> {
    if (!isUuid(columnId)) throw notFound();
    return withRole(tx, 'wb_app', async () => {
      const r = (
        await sql<{ table_id: string }>`
          select table_id from public.data_columns where id = ${columnId}::uuid and deleted_at is null`.execute(tx)
      ).rows[0];
      if (!r) throw notFound();
      const meta = await this.#load(tx, r.table_id, scope);
      const column = [...meta.columnsByKey.values()].find((c) => c.id === columnId);
      if (!column) throw notFound();
      return { meta, column };
    });
  }

  async #load(tx: Transaction<DB>, tableId: string, scope: CatalogScope): Promise<TableMeta> {
    const t = (
      await sql<TableRow>`
        select id, workspace_id, module_id, key, name, singular_name, icon, color, position, record_prefix,
               title_column_id, physical_name, settings, archived_at, ddl_in_progress, checks, schema_version, data_role, row_key_column_id
        from public.data_tables where id = ${tableId}::uuid`.execute(tx)
    ).rows[0];
    if (!t || (scope.workspaceId !== undefined && t.workspace_id !== scope.workspaceId)) throw notFound();
    const cols = (
      await sql<ColumnRow>`
        select id, table_id, key, label, type, physical_name, position, required, "unique", default_value, options,
               rules, width, hidden, is_system, link_table_id, link_on_delete, status_workflow_id, deleted_at, index_status,
               calc, calc_status, calc_hidden_override, calc_override_reads, mask
        from public.data_columns
        where workspace_id = ${t.workspace_id}::uuid and table_id = ${tableId}::uuid and deleted_at is null
        order by position, id`.execute(tx)
    ).rows;
    const wfs = (
      await sql<WorkflowRow>`
        select id, table_id, workflow_id, status_column_id, start_policy, start_condition, start_checks, restart_policy
        from public.table_workflows
        where workspace_id = ${t.workspace_id}::uuid and table_id = ${tableId}::uuid
        order by created_at, id`.execute(tx)
    ).rows;

    // (Rev 7 H8) same transaction as the reads above: an enabled row invoker, or an `on_condition` binding (`on_create`
    // starts run in-transaction through ROW_CREATE_HOOK, not through events). A new row-event subscriber kind is added here.
    const hasRowSubscribers =
      (
        await sql<{ found: boolean }>`
          select (
            exists (select 1 from public.invokers
                    where workspace_id = ${t.workspace_id}::uuid and table_id = ${tableId}::uuid
                      and enabled and kind in ('row_created', 'row_updated', 'inflow_event'))
            or exists (select 1 from public.table_workflows
                       where workspace_id = ${t.workspace_id}::uuid and table_id = ${tableId}::uuid
                         and start_policy = 'on_condition')
          ) as found`.execute(tx)
      ).rows[0]?.found === true;

    const schema = await WorkspaceSchemas.of(tx, t.workspace_id);
    const physicalName = t.physical_name;
    const columns = cols.map(toColumnDTO);
    const table: TableDTO = {
      id: t.id,
      workspaceId: t.workspace_id,
      moduleId: t.module_id,
      key: t.key,
      name: t.name,
      singularName: t.singular_name ?? t.name,
      icon: t.icon,
      color: t.color,
      position: t.position,
      recordPrefix: t.record_prefix ?? '',
      titleColumnId: t.title_column_id,
      settings: t.settings ?? {},
      archivedAt: iso(t.archived_at),
      ddlInProgress: t.ddl_in_progress,
      dataRole: t.data_role === 'config' ? 'config' : 'operational',
      rowKeyColumnId: t.row_key_column_id,
      columns,
      workflows: wfs.map(toWorkflowDTO),
      checks: t.checks ?? [],
    };
    return {
      table,
      schema,
      physicalName,
      schemaVersion: Number(t.schema_version),
      columnsByKey: new Map(columns.map((c) => [c.key, c])),
      hasRowSubscribers,
      rowSequence: `${quoteIdent(schema)}.${quoteIdent(sequenceName(t.id))}`,
      calcReads: await this.#calcReads(tx, t.workspace_id, columns),
      calcOverrideReads: new Map(cols.filter((r) => r.calc_hidden_override && r.calc_override_reads).map((r) => [r.key, new Set(r.calc_override_reads!)])),
    };
  }

  /**
   * The auto-bound reads of each calculated column (see `TableMeta.calcReads`): the declared input names of the rule's
   * published versions (the pinned one when pinned) that are also columns of the table and not explicitly mapped. Same
   * rule as `inputColumnsOf`, widened to every published version; an inline expression has only explicit inputs.
   */
  async #calcReads(tx: Transaction<DB>, ws: string, columns: PhysicalColumnDTO[]): Promise<Map<string, ReadonlySet<string>>> {
    const out = new Map<string, ReadonlySet<string>>();
    const withRule = columns.filter((c) => c.calc?.rule !== undefined);
    if (withRule.length === 0) return out;
    const keys = [...new Set(withRule.map((c) => c.calc!.rule!))];
    const rows = (
      await sql<{ key: string; version_no: number; inputs: Record<string, unknown> | null }>`
        select r.key, v.version_no, v.inputs
        from public.rule_versions v join public.rules r on r.workspace_id = v.workspace_id and r.id = v.rule_id
        where v.workspace_id = ${ws}::uuid and v.status = 'published' and r.key in (${sql.join(keys)})`.execute(tx)
    ).rows;
    const columnKeys = new Set(columns.map((c) => c.key));
    for (const c of withRule) {
      const calc = c.calc!;
      const decls = rows.filter((r) => r.key === calc.rule && (!calc.pin || r.version_no === calc.pin)).map((r) => r.inputs ?? {});
      // the same rule as `inputColumnsOf` (rules/calc-eval; not imported: it pulls the rows module into the catalog)
      const reads = new Set<string>();
      for (const src of Object.values(calc.inputs ?? {})) if ('column' in src) reads.add(src.column);
      for (const d of decls) {
        for (const name of Object.keys(d)) if (!Object.hasOwn(calc.inputs ?? {}, name) && columnKeys.has(name)) reads.add(name);
      }
      out.set(c.key, reads);
    }
    return out;
  }
}
