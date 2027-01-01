import { Injectable } from '@nestjs/common';
import { COLUMN_TYPES, MAX_KEY_COLUMNS, validateCell, KEY_DEF_RE, uuidv7, type PutTableKeyRequest, type PutTableKeyResult, type TableKeyDTO, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { writeDdlAudit } from './ddl-audit';
import type { Violator } from './ddl/constraints';
import { VIOLATOR_LIMIT } from './ddl/constraints';
import { isSystemType } from './ddl/column-types';
import { DdlExecutor } from './ddl/ddl-executor';
import { shadowColumnName, tableRef } from './ddl/physical';
import { dropTableKeySql, keyExprs, keyPredicates, tableKeySql } from './ddl/table-keys';
import { assertPermission } from './permission';
import type { PhysicalColumnDTO } from './table-catalog';
import { TableCatalog } from './table-catalog';

// SP-CB-08 (docs/architecture/design/sp-cb-08-table-keys.md): composite / partial unique keys and plain multi-column indexes.

interface KeyRow {
  id: string;
  key: string;
  column_ids: string[];
  is_unique: boolean;
  live_only: boolean;
  where_column_id: string | null;
  where_equals: string | number | boolean | null;
}

/** The predicate value as the column type stores it (`validateCell`: a date must be a date, a select value one of its choices), or `null` when it does not fit. */
function coerceWhere(col: PhysicalColumnDTO, v: string | number | boolean): string | number | boolean | null {
  if (COLUMN_TYPES.get(col.type).storage.shape !== 'scalar') return null;
  if (typeof v === 'string' && v.includes('\u0000')) return null; // Postgres text and jsonb cannot hold a NUL
  const r = validateCell(col, v);
  if (!r.ok || (typeof r.value !== 'string' && typeof r.value !== 'number' && typeof r.value !== 'boolean')) return null;
  return r.value;
}

@Injectable()
export class TableKeysService {
  constructor(
    private readonly db: DbService,
    private readonly catalog: TableCatalog,
    private readonly ddl: DdlExecutor,
  ) {}

  /** GET /v1/tables/:id/keys: `manage_tables`. */
  async list(ctx: TenantContext, tableId: string): Promise<TableKeyDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_tables');
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      return (await this.#rows(tx, ctx.workspaceId, tableId)).map((r) => this.#dto(meta, r));
    });
  }

  /**
   * PUT /v1/tables/:id/keys/:key: `manage_tables`. Creates the key or replaces its definition (the old index goes, the new one is built in
   * the same transaction). An unchanged definition does nothing. A unique key over rows that already collide: `dryRun` reports them,
   * otherwise `422 constraint_violators` with nothing changed. Unknown column → `unknown_column`; a type that cannot be unique,
   * a repeated column, a predicate value of the wrong kind → `invalid_options`; a bad key → `invalid_key`.
   */
  async put(ctx: TenantContext, tableId: string, key: string, req: PutTableKeyRequest): Promise<PutTableKeyResult> {
    if (!KEY_DEF_RE.test(key)) throw new PlatformError('invalid_key', 'A key is lower case letters, digits and underscores, starting with a letter');
    const ws = ctx.workspaceId;
    const unique = req.unique ?? true;
    const liveOnly = req.liveOnly ?? false;
    return this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      await this.#lockLiveTable(tx, ws, tableId);
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
      if (req.columns.length > MAX_KEY_COLUMNS) throw new PlatformError('invalid_options', `A key spans at most ${MAX_KEY_COLUMNS} columns`, { reason: 'too_many_columns' });
      if (new Set(req.columns).size !== req.columns.length) throw new PlatformError('invalid_options', 'A key names a column twice', { reason: 'repeated_column' });
      const cols = req.columns.map((k) => this.#column(meta, k));
      const whereCol = req.where ? this.#column(meta, req.where.column) : null;
      const whereValue = req.where && whereCol ? coerceWhere(whereCol, req.where.equals) : null;
      if (req.where && whereValue === null) throw new PlatformError('invalid_options', `The value does not fit a ${whereCol?.type} column`, { reason: 'where_value' });
      for (const c of [...cols, ...(whereCol ? [whereCol] : [])]) {
        // an in-flight shadow type change or index build would drop or outlive the key's index at its swap
        if (c.indexStatus !== 'ready' || (await this.#hasShadow(tx, meta, c))) {
          throw new PlatformError('conflict', `Column ${c.key} is being changed; try again when it is done`, { reason: 'column_busy', column: c.key });
        }
      }
      const bad = cols.find((c) => (unique ? !COLUMN_TYPES.get(c.type).storage.unique : !COLUMN_TYPES.get(c.type).storage.indexes.includes('btree')));
      if (bad) throw new PlatformError('invalid_options', `A ${bad.type} column cannot be part of ${unique ? 'a unique key' : 'an index'}`, { reason: unique ? 'unique_not_allowed' : 'not_indexable', column: bad.key });
      const existing = (await this.#rows(tx, ws, tableId)).find((r) => r.key === key);
      const def = { id: existing?.id ?? uuidv7(), unique, liveOnly, where: whereCol && whereValue !== null ? { column: whereCol, equals: whereValue } : null };
      const dto: TableKeyDTO = {
        id: def.id,
        key,
        columns: req.columns,
        unique,
        liveOnly,
        where: req.where && whereValue !== null ? { column: req.where.column, equals: whereValue } : null,
      };
      if (existing && JSON.stringify(this.#dto(meta, existing)) === JSON.stringify(dto)) return { applied: !req.dryRun, violators: [], key: req.dryRun ? null : dto };

      const violators = unique ? await this.#violators(tx, meta, cols, def) : [];
      if (req.dryRun) return { applied: false, violators, key: null };
      if (violators.length > 0) throw new PlatformError('constraint_violators', 'Existing rows would violate the new unique key', { violators });

      if (existing) await this.ddl.run(tx, dropTableKeySql(meta, existing.id, existing.is_unique));
      await this.ddl.run(tx, tableKeySql(meta, cols, def));
      await this.ddl.withRole(tx, 'wb_app', async () => {
        const whereId = whereCol?.id ?? null;
        const whereEq = whereValue !== null ? JSON.stringify(whereValue) : null;
        if (existing) {
          await sql`
            update public.data_table_keys set column_ids = ${cols.map((c) => c.id)}::uuid[], is_unique = ${unique}, live_only = ${liveOnly},
              where_column_id = ${whereId}::uuid, where_equals = ${whereEq}::jsonb
            where workspace_id = ${ws}::uuid and id = ${existing.id}::uuid`.execute(tx);
        } else {
          await sql`
            insert into public.data_table_keys (workspace_id, id, table_id, key, column_ids, is_unique, live_only, where_column_id, where_equals, created_by)
            values (${ws}::uuid, ${def.id}::uuid, ${tableId}::uuid, ${key}, ${cols.map((c) => c.id)}::uuid[], ${unique}, ${liveOnly},
              ${whereId}::uuid, ${whereEq}::jsonb, ${ctx.actor.kind === 'user' ? ctx.actor.userId : null}::uuid)`.execute(tx);
        }
      });
      await writeDdlAudit(tx, ctx, { action: 'table_key.set', targetType: 'table', targetId: tableId, data: { key, columns: req.columns, unique, liveOnly, filtered: req.where != null } });
      return { applied: true, violators: [], key: dto };
    });
  }

  /** DELETE /v1/tables/:id/keys/:key: `manage_tables`; drops the index. Unknown key → `not_found`. */
  async remove(ctx: TenantContext, tableId: string, key: string): Promise<void> {
    const ws = ctx.workspaceId;
    await this.db.withDdl(ctx, tableId, async (tx) => {
      await assertPermission(tx, ws, 'manage_tables');
      await this.#lockLiveTable(tx, ws, tableId);
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
      const row = (await this.#rows(tx, ws, tableId)).find((r) => r.key === key);
      if (!row) throw notFound();
      await this.ddl.run(tx, dropTableKeySql(meta, row.id, row.is_unique));
      await this.ddl.withRole(tx, 'wb_app', () => sql`delete from public.data_table_keys where workspace_id = ${ws}::uuid and id = ${row.id}::uuid`.execute(tx));
      await writeDdlAudit(tx, ctx, { action: 'table_key.delete', targetType: 'table', targetId: tableId, data: { key } });
    });
  }

  async #rows(tx: Transaction<DB>, ws: string, tableId: string): Promise<KeyRow[]> {
    return this.ddl.withRole(tx, 'wb_app', async () =>
      (
        await sql<KeyRow>`
          select id, key, column_ids, is_unique, live_only, where_column_id, where_equals from public.data_table_keys
          where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid order by key`.execute(tx)
      ).rows,
    );
  }

  #dto(meta: TableMeta, r: KeyRow): TableKeyDTO {
    const byId = new Map([...meta.columnsByKey.values()].map((c) => [c.id, c.key]));
    return {
      id: r.id,
      key: r.key,
      columns: r.column_ids.map((id) => byId.get(id) ?? id),
      unique: r.is_unique,
      liveOnly: r.live_only,
      where: r.where_column_id ? { column: byId.get(r.where_column_id) ?? r.where_column_id, equals: r.where_equals as string | number | boolean } : null,
    };
  }

  #column(meta: TableMeta, key: string): PhysicalColumnDTO {
    const c = meta.columnsByKey.get(key) as PhysicalColumnDTO | undefined;
    if (!c || c.deletedAt != null) throw new PlatformError('unknown_column', `No column ${key} on this table`, { column: key });
    if (c.isSystem || isSystemType(c.type)) throw new PlatformError('invalid_options', 'A system column cannot be part of a key', { reason: 'system_column', column: key });
    if (c.calc) throw new PlatformError('invalid_options', 'A calculated column cannot be part of a key', { reason: 'calculated_column', column: key });
    return c;
  }

  async #hasShadow(tx: Transaction<DB>, meta: TableMeta, col: PhysicalColumnDTO): Promise<boolean> {
    return (
      (
        await sql`
          select 1 from pg_catalog.pg_attribute
          where attrelid = to_regclass(${`"${meta.schema}"."${meta.physicalName}"`}) and attname = ${shadowColumnName(col.id)} and not attisdropped`.execute(tx)
      ).rows.length > 0
    );
  }

  async #lockLiveTable(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    const t = await this.ddl.withRole(tx, 'wb_app', async () =>
      (
        await sql<{ archived: boolean }>`
          select archived_at is not null archived from public.data_tables where workspace_id = ${ws}::uuid and id = ${tableId}::uuid for update`.execute(tx)
      ).rows[0],
    );
    if (!t) throw notFound();
    if (t.archived) throw new PlatformError('table_archived', 'The table is archived');
  }

  /** Rows (archived included unless the key is `liveOnly`) that share the key's values: sample row ids with the key cells, nulls never collide. */
  async #violators(tx: Transaction<DB>, meta: TableMeta, cols: PhysicalColumnDTO[], def: Parameters<typeof tableKeySql>[2]): Promise<Violator[]> {
    const exprs = keyExprs(cols, true);
    const { rel, guard } = tableRef(meta);
    const aliases = exprs.map((_, i) => `k${i}`);
    const select = exprs.map((e, i) => `${e} as ${aliases[i]}`).join(', ');
    const notNull = exprs.map((e) => `${e} is not null`);
    const where = [...keyPredicates(def), ...notNull].join(' and ');
    const list = aliases.join(', ');
    return this.ddl.withRole(tx, 'wb_app', async () =>
      (
        await sql<{ id: string; v: unknown }>`
          with k as (select id, ${sql.raw(select)} from ${rel} where ${guard} and ${sql.raw(where)}),
               d as (select ${sql.raw(list)} from k group by ${sql.raw(list)} having count(*) > 1)
          select k.id, jsonb_build_array(${sql.raw(aliases.map((a) => `k.${a}`).join(', '))}) v from k join d using (${sql.raw(list)}) order by ${sql.raw(aliases.map((a) => `k.${a}`).join(', '))}, k.id limit ${VIOLATOR_LIMIT}`.execute(tx)
      ).rows.map((r) => ({ rowId: r.id, value: r.v })),
    );
  }
}
