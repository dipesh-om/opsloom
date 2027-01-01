import { Injectable } from '@nestjs/common';
import { isUuid, MIGRATION_LEDGER_BATCH_MAX_ENTRIES, type MigrationBatchDTO, type MigrationColumnCountRequest, type MigrationCountRequest, type MigrationCountResult, type MigrationLegacyIdsRequest, type MigrationLegacyIdsResult, type MigrationWorkflowsResult, type MigrationRunCountsRequest, type MigrationRunCountsResult, type TableMeta, type MigrationBulkRowsRequest, type MigrationBulkRowsResult, type MigrationBulkRunsRequest, type MigrationCurrentDeploymentDTO, type MigrationBulkRunsResult, type MigrationHistoryRequest, type MigrationHistoryResult, type MigrationLedgerRequest, type MigrationLedgerResult, type MigrationMembersRequest, type MigrationMembersResult, type MigrationRowsRequest, type MigrationRowsResult, type MigrationRunsRequest, type MigrationRunsResult, type MigrationWindowDTO, type OpenMigrationBatchRequest, type RowDTO } from '@wb/types';
import { type RawBuilder, sql, type SqlBool, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { type Actor, getRequestContext, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError, mapPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { EngineService } from '../engine/engine.service';
import { LedgerHistoryService } from '../ledger/ledger-history.service';
import { mintMigrationToken } from '../rows/migration-token';
import { RowWriter } from '../rows/row-writer';
import { type PhysicalColumnDTO, TableCatalog } from '../tables/table-catalog';
import { AuditService } from '../workspace/audit.service';
import { behaviourOf } from '../rows/query/column-behaviour';
import { MemberWriter } from './member-writer';
import { assertWorkspaceOwner, notifyOwnersAndAdmins } from './migration-support';
import { columnRef, distinctIds, eqPredicate, eqRefusal, isColumnKey, isProtected, presenceRefusal, runCountsByState, tableRefKind, valueRefusal, workflowRefKind, type ReadRefusal } from './migration-read';
import { calcCapColumns } from '../access/levels';
import { calcReadSet, readsMasked } from '../../common/access/column-levels';

const iso = (d: Date | string): string => new Date(d).toISOString();

interface Gate {
  windowId: string;
  systemUserId: string;
  apiKeyId: string;
  actor: Actor;
}

/** The read gate: the live migration key and its principal, without a window (`#readGate`). */
type ReadGate = Omit<Gate, 'windowId'>;

/** A read's statement timeout: every read surface statement is one aggregate over one table. */
export const READ_STATEMENT_TIMEOUT = '15000ms';

/**
 * CE-M1 import mode (docs/architecture/design/ce-m1-m2-import-mode.md). Three things must all hold on every call, re-checked inside the
 * call's own transaction: the owner-opened window is open, the caller authenticated with the (unrevoked, unexpired) migration
 * key, and the batch belongs to that workspace and is open. Only then is a `MigrationWriteToken` minted for `RowWriter`.
 */
@Injectable()
export class MigrationService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly catalog: TableCatalog,
    private readonly writer: RowWriter,
    private readonly engine: EngineService,
    private readonly ledgerHistory: LedgerHistoryService,
    private readonly memberWriter: MemberWriter,
  ) {}

  /** The statement timeout of every read (`READ_STATEMENT_TIMEOUT`); a field so a test can lower it. */
  readStatementTimeout: string = READ_STATEMENT_TIMEOUT;

  // ---- the owner's window --------------------------------------------------------------------------------------------

  /** Nothing closes a window that ran out; the open/close functions do, so the owner's next call records the expiry before they run. */
  async #recordExpiry(tx: Transaction<DB>, ctx: TenantContext): Promise<void> {
    const gone = await sql<{ id: string; expires_at: Date }>`
      select id, expires_at from public.migration_windows where workspace_id = ${ctx.workspaceId}::uuid and closed_at is null and expires_at <= now()`.execute(tx);
    for (const w of gone.rows) await this.audit.write(tx, ctx, { action: 'migration.window.expire', targetType: 'migration_window', targetId: w.id, data: { expiredAt: iso(w.expires_at) } });
  }

  async openWindow(ctx: TenantContext, hours: number): Promise<MigrationWindowDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertWorkspaceOwner(tx, ctx);
      await this.#recordExpiry(tx, ctx);
      const id = (await sql<{ id: string }>`select private.migration_window_open(${ctx.workspaceId}::uuid, ${hours}::int) as id`.execute(tx)).rows[0]!.id;
      const w = (await sql<{ opened_at: Date; expires_at: Date }>`select opened_at, expires_at from public.migration_windows where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx)).rows[0]!;
      await this.audit.write(tx, ctx, { action: 'migration.window.open', targetType: 'migration_window', targetId: id, data: { hours, expiresAt: iso(w.expires_at) } });
      await notifyOwnersAndAdmins(tx, ctx.workspaceId, 'Migration window opened', `Data can be imported without triggering automation until ${iso(w.expires_at)}.`);
      return { id, openedAt: iso(w.opened_at), expiresAt: iso(w.expires_at) };
    });
  }

  async closeWindow(ctx: TenantContext): Promise<{ closed: number }> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertWorkspaceOwner(tx, ctx);
      await this.#recordExpiry(tx, ctx);
      const closed = (await sql<{ n: number }>`select private.migration_window_close(${ctx.workspaceId}::uuid) as n`.execute(tx)).rows[0]!.n;
      await this.audit.write(tx, ctx, { action: 'migration.window.close', targetType: 'migration_window', targetId: ctx.workspaceId, data: { closed } });
      if (closed > 0) await notifyOwnersAndAdmins(tx, ctx.workspaceId, 'Migration window closed', 'The migration window of this workspace was closed.');
      return { closed };
    });
  }

  /**
   * The id of the workspace's latest deployment (the one `GET config/status` calls `lastDeployment`), for the migration key of that workspace, while its migration
   * window is open: it reads nothing else and writes nothing. Window and key are checked live inside the transaction, as every call of the key is.
   */
  async currentDeployment(ctx: TenantContext): Promise<MigrationCurrentDeploymentDTO> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      await this.#gate(tx, ctx.workspaceId, keyId); // the open window and the live key, as every other call of the key
      const d = (await sql<{ id: string }>`select id from public.config_deployments where workspace_id = ${ctx.workspaceId}::uuid order by started_at desc, id desc limit 1`.execute(tx)).rows[0];
      return { workspaceId: ctx.workspaceId, deploymentId: d?.id ?? null };
    });
  }

  // ---- the read surface (migration key only; aggregates and ids, never a row body) --------------------------------------------------

  /**
   * The rows of one table of the key's own workspace, optionally those where one column is null, not null or equal to a value. One method for
   * `count` and `count-not-null` (`route` names the route in the audit entry). A protected or calculated column refuses `eq` (a sealed one, or a calculation reading a protected column, every filter); `eq` also needs a
   * scalar, non-free-text column and a value of its type. The value is bound, never echoed, and never written to the audit entry.
   */
  async count(ctx: TenantContext, body: MigrationCountRequest, route: 'count' | 'count_not_null' = 'count'): Promise<MigrationCountResult> {
    return this.#read(ctx, async (tx, gate) => {
      const meta = await this.#readTable(tx, ctx.workspaceId, body.table);
      const { rel, guard } = tableRef(meta);
      let where: RawBuilder<SqlBool> = sql<SqlBool>`true`;
      let audit: Record<string, unknown> = {};
      if (body.where) {
        const op = body.where.op ?? 'eq';
        const column = this.#readColumn(meta, body.where.column);
        const col = columnRef(column.physicalName);
        const prot = await this.#protection(tx, ctx.workspaceId, meta, column);
        if (op === 'null' || op === 'not_null') {
          const refusal = presenceRefusal(column, prot.readsProtected);
          if (refusal) throw refuseRead(refusal);
          where = op === 'null' ? sql<SqlBool>`${col} is null` : sql<SqlBool>`${col} is not null`;
        } else {
          const d = behaviourOf(column);
          const refusal = eqRefusal(column, d, prot.restricted);
          if (refusal) throw refuseRead(refusal);
          const p = eqPredicate(col, d, body.where.value!);
          if (!p) throw refuseRead('value_type');
          where = p;
        }
        audit = { column: column.key, op };
      }
      const count = Number((await sql<{ n: string }>`select count(*)::text as n from ${rel} where ${guard} and ${where}`.execute(tx)).rows[0]!.n);
      await this.#readAudit(tx, ctx, gate, route, meta.table.id, { ...audit, count });
      return { workspaceId: ctx.workspaceId, tableId: meta.table.id, count };
    });
  }

  /**
   * The distinct non-null values of one column, as a number (text compares exactly here: `A` and `a` are two). Refused on a protected or a
   * calculated column (it would let a caller probe values).
   */
  async distinctCount(ctx: TenantContext, body: MigrationColumnCountRequest): Promise<MigrationCountResult> {
    return this.#read(ctx, async (tx, gate) => {
      const meta = await this.#readTable(tx, ctx.workspaceId, body.table);
      const column = this.#readColumn(meta, body.column);
      const refusal = valueRefusal(column, (await this.#protection(tx, ctx.workspaceId, meta, column)).restricted);
      if (refusal) throw refuseRead(refusal);
      const { rel, guard } = tableRef(meta);
      const col = columnRef(column.physicalName);
      const count = Number((await sql<{ n: string }>`select count(distinct ${col})::text as n from ${rel} where ${guard}`.execute(tx)).rows[0]!.n);
      await this.#readAudit(tx, ctx, gate, 'distinct_count', meta.table.id, { column: column.key, count });
      return { workspaceId: ctx.workspaceId, tableId: meta.table.id, count };
    });
  }

  /**
   * Which rows of a table the old system's ids became: read from the table's legacy-id mapping (`migration_legacy_ids`) only. Without `source`, the
   * table's one legacy source in that mapping is used; none or several answer `400 source_required` (the sources are not listed). The audit entry
   * records how many ids were asked, found and missing, never the ids.
   */
  async legacyIds(ctx: TenantContext, body: MigrationLegacyIdsRequest): Promise<MigrationLegacyIdsResult> {
    return this.#read(ctx, async (tx, gate) => {
      const meta = await this.#readTable(tx, ctx.workspaceId, body.table);
      const tableId = meta.table.id;
      let source = body.source;
      if (source === undefined) {
        const sources = (await sql<{ s: string }>`
          select distinct legacy_source as s from public.migration_legacy_ids where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid limit 2`.execute(tx)).rows;
        if (sources.length !== 1) throw new PlatformError('source_required', 'Name the legacy source: this table has no single one');
        source = sources[0]!.s;
      }
      const ids = distinctIds(body.ids);
      const found = await sql<{ legacy_id: string; row_id: string }>`
        select legacy_id, row_id from public.migration_legacy_ids
        where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid and legacy_source = ${source} and legacy_id = any(${ids}::text[])`.execute(tx);
      const map: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const r of found.rows) map[r.legacy_id] = r.row_id;
      const missing = ids.filter((id) => !Object.prototype.hasOwnProperty.call(map, id));
      await this.#readAudit(tx, ctx, gate, 'legacy_ids', tableId, { asked: ids.length, found: found.rows.length, missing: missing.length, sourceGiven: body.source !== undefined });
      return { map: { ...map }, missing };
    });
  }

  /** The workspace's workflows by id and key; `family` is the key of the table each is attached to (`table_workflows`), or null. */
  async workflows(ctx: TenantContext): Promise<MigrationWorkflowsResult> {
    return this.#read(ctx, async (tx, gate) => {
      const rows = (await sql<{ id: string; key: string; family: string | null }>`
        select w.id, w.key, t.key as family from public.workflows w
        left join public.table_workflows tw on tw.workspace_id = w.workspace_id and tw.workflow_id = w.id
        left join public.data_tables t on t.workspace_id = tw.workspace_id and t.id = tw.table_id
        where w.workspace_id = ${ctx.workspaceId}::uuid order by w.key, w.id`.execute(tx)).rows;
      await this.#readAudit(tx, ctx, gate, 'workflows', ctx.workspaceId, { count: rows.length });
      return { items: rows.map((r) => ({ id: r.id, key: r.key, family: r.family ?? null })) };
    });
  }

  /**
   * The runs of one workflow of the key's workspace (by id or key), of every status (running, completed, failed, cancelled) and in every state
   * (final and error states too), by the key of each run's current state: one aggregate over the workflow's runs. Without `state`: `byState`
   * names every state of the workflow's published (or else latest) version, with 0 when no run is in it, and every other state key a run is in
   * (a state of an older version), so the counts add up to `count`. With `state`: the runs in that state; a key that is neither a state of that
   * version nor the state of any run is `422 unknown_state` (the key is not repeated). The audit entry records the workflow and the counts only.
   */
  async runCounts(ctx: TenantContext, body: MigrationRunCountsRequest): Promise<MigrationRunCountsResult> {
    return this.#read(ctx, async (tx, gate) => {
      const ws = ctx.workspaceId;
      const wf = (workflowRefKind(body.workflow) === 'id'
        ? await sql<{ id: string; version_id: string | null }>`
            select w.id, coalesce(w.published_version_id, (select v.id from public.workflow_versions v where v.workspace_id = w.workspace_id and v.workflow_id = w.id order by v.version desc limit 1)) as version_id
            from public.workflows w where w.workspace_id = ${ws}::uuid and w.id = ${body.workflow}::uuid`.execute(tx)
        : await sql<{ id: string; version_id: string | null }>`
            select w.id, coalesce(w.published_version_id, (select v.id from public.workflow_versions v where v.workspace_id = w.workspace_id and v.workflow_id = w.id order by v.version desc limit 1)) as version_id
            from public.workflows w where w.workspace_id = ${ws}::uuid and w.key = ${body.workflow}`.execute(tx)).rows[0];
      if (!wf) throw new PlatformError('not_found', 'Not found');
      const definition = wf.version_id === null ? [] : (await sql<{ key: string }>`
        select key from public.states where workspace_id = ${ws}::uuid and version_id = ${wf.version_id}::uuid`.execute(tx)).rows.map((r) => r.key);
      const stateFilter = body.state === undefined ? sql<SqlBool>`true` : sql<SqlBool>`s.key = ${body.state}`;
      const counted = (await sql<{ key: string; n: string }>`
        select s.key, count(*)::text as n from public.workflow_runs r
        join public.states s on s.workspace_id = r.workspace_id and s.id = r.current_state_id
        where r.workspace_id = ${ws}::uuid and r.workflow_id = ${wf.id}::uuid and ${stateFilter}
        group by s.key`.execute(tx)).rows.map((r) => ({ key: r.key, n: Number(r.n) }));
      if (body.state !== undefined) {
        const count = counted.reduce((a, c) => a + c.n, 0);
        if (count === 0 && !definition.includes(body.state)) throw new PlatformError('unknown_state', 'This workflow has no such state');
        await this.#readAudit(tx, ctx, gate, 'run_counts', wf.id, { stateGiven: true, count });
        return { workspaceId: ws, workflowId: wf.id, count };
      }
      const { count, byState } = runCountsByState(definition, counted);
      await this.#readAudit(tx, ctx, gate, 'run_counts', wf.id, { stateGiven: false, count, states: Object.keys(byState).length });
      return { workspaceId: ws, workflowId: wf.id, count, byState: { ...byState } };
    });
  }

  /** A read: the migration key, its live row and principal (no window needed), then `fn` under a statement timeout, in one transaction. */
  async #read<T>(ctx: TenantContext, fn: (tx: Transaction<DB>, gate: ReadGate) => Promise<T>): Promise<T> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#readGate(tx, ctx.workspaceId, keyId);
      await sql`select set_config('statement_timeout', ${this.readStatementTimeout}, true)`.execute(tx);
      return fn(tx, gate);
    });
  }

  /** A table of this workspace by id or by key; anything else, or a table of another workspace, is `not_found` (a key is a bound parameter). */
  async #readTable(tx: Transaction<DB>, ws: string, ref: string): Promise<TableMeta> {
    const kind = tableRefKind(ref);
    if (kind === null) throw new PlatformError('not_found', 'Not found');
    const id = kind === 'id' ? ref : (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${ws}::uuid and key = ${ref}`.execute(tx)).rows[0]?.id;
    if (id === undefined) throw new PlatformError('not_found', 'Not found');
    return this.catalog.load(tx, id, { workspaceId: ws }).catch(() => {
      throw new PlatformError('not_found', 'Not found');
    });
  }

  /** A live column of the table, by key, from the table's definition only; anything else is `422 unknown_column` (the name is not repeated). */
  #readColumn(meta: TableMeta, ref: string): PhysicalColumnDTO {
    const column = isColumnKey(ref) ? meta.columnsByKey.get(ref) : undefined;
    if (!column || column.deletedAt !== null) throw new PlatformError('unknown_column', 'This table has no such column');
    return column;
  }

  /**
   * `restricted`: some role sees the column masked or hidden (column access). `readsProtected`: the column is calculated and reads, directly or
   * through other calculated columns, a protected column (sealed, with a mask, or restricted) or a column that is no longer live (fail closed).
   */
  async #protection(tx: Transaction<DB>, ws: string, meta: TableMeta, column: PhysicalColumnDTO): Promise<{ restricted: boolean; readsProtected: boolean }> {
    const restrictedKeys = new Set((await sql<{ key: string }>`
      select c.key from public.column_access a join public.data_columns c on c.workspace_id = a.workspace_id and c.id = a.column_id
      where a.workspace_id = ${ws}::uuid and c.table_id = ${meta.table.id}::uuid and a.level in ('masked', 'hidden')`.execute(tx)).rows.map((r) => r.key));
    const restricted = restrictedKeys.has(column.key);
    if (!column.calc) return { restricted, readsProtected: false };
    const live = meta.table.columns.filter((c) => !c.deletedAt);
    const protectedKeys = new Set(live.filter((c) => isProtected(c, restrictedKeys.has(c.key))).map((c) => c.key));
    const caps = calcCapColumns(meta, live);
    const byKey = new Map(caps.map((c) => [c.key, c]));
    // a read of a key that is not a live column of the table counts as protected
    for (const c of caps) if (c.calc) for (const k of calcReadSet(c.calc, c.reads)) if (!byKey.has(k)) protectedKeys.add(k);
    const self = byKey.get(column.key);
    return { restricted, readsProtected: self !== undefined && readsMasked(self, byKey, protectedKeys) };
  }

  /** `migration.read.<route>`: who, which table and column (or which workflow), and the counts; never a value, a state key or a row or run id. */
  async #readAudit(tx: Transaction<DB>, ctx: TenantContext, gate: ReadGate, route: string, targetId: string, extra: Record<string, unknown>): Promise<void> {
    const target = route === 'workflows' ? { type: 'workspace', data: {} } : route === 'run_counts' ? { type: 'workflow', data: { workflowId: targetId } } : { type: 'data_table', data: { tableId: targetId } };
    await this.audit.write(tx, { ...ctx, actor: gate.actor }, {
      action: `migration.read.${route}`,
      targetType: target.type,
      targetId,
      data: { route, apiKeyId: gate.apiKeyId, systemUserId: gate.systemUserId, ...target.data, ...extra },
    });
  }

  // ---- batches (migration key only) ------------------------------------------------------------------------------------

  async openBatch(ctx: TenantContext, body: OpenMigrationBatchRequest): Promise<MigrationBatchDTO> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      // a ledger or members batch has no table
      const table = body.tableId === undefined ? null : await this.catalog.load(tx, body.tableId, { workspaceId: ctx.workspaceId }).catch(() => {
        throw new PlatformError('not_found', 'Not found');
      });
      const tableId = table?.table.id ?? null;
      const gctx = { ...ctx, actor: gate.actor };
      const ins = await sql<{ id: string }>`
        insert into public.migration_batches (workspace_id, key, kind, table_id, api_key_id, window_id, source)
        values (${ctx.workspaceId}::uuid, ${body.key}, ${body.kind}, ${tableId}::uuid, ${gate.apiKeyId}::uuid, ${gate.windowId}::uuid, ${body.source})
        on conflict (workspace_id, key) do nothing returning id`.execute(tx);
      const created = ins.rows.length > 0;
      const batch = await this.#batch(tx, ctx.workspaceId, created ? ins.rows[0]!.id : null, body.key);
      // a replayed key must describe the same batch: the key never silently reopens another table
      if (!created && (batch.tableId !== tableId || batch.kind !== body.kind)) throw new PlatformError('conflict', 'This batch key is already used for another batch');
      if (!created) {
        const owner = (await sql<{ window_id: string; api_key_id: string }>`select window_id, api_key_id from public.migration_batches where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx)).rows[0]!;
        if (owner.window_id !== gate.windowId || owner.api_key_id !== gate.apiKeyId) throw new PlatformError('conflict', 'This batch key belongs to an earlier migration window or key', { reason: 'stale_batch' });
      }
      if (created) {
        await this.audit.write(tx, gctx, { action: 'migration.batch.open', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { tableId }) });
      }
      return batch;
    });
  }

  /**
   * Writes a batch of rows. A lock conflict (a deadlock, or the code_sequence sync waiting longer than its lock timeout for an open
   * inserting transaction) rolls the whole batch back, so the batch is simply run again, at most three times with a jittered
   * pause; every effect of an attempt is inside its own transaction. After the last attempt the conflict is answered as a
   * retryable 409 (`lock_contention`).
   */
  async writeRows(ctx: TenantContext, batchId: string, body: MigrationRowsRequest): Promise<MigrationRowsResult> {
    const attempts = 3;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#writeRowsOnce(ctx, batchId, body);
      } catch (e) {
        const pg = isPgError(e) && (e.code === '40P01' || e.code === '55P03');
        const mapped = e instanceof PlatformError && e.code === 'conflict' && (e.details as { reason?: string } | undefined)?.reason === 'lock_contention';
        if (!pg && !mapped) throw e;
        if (attempt >= attempts) throw pg ? mapPgError(e) : e;
        await new Promise((r) => setTimeout(r, 100 * attempt + Math.floor(Math.random() * 200)));
      }
    }
  }

  async #writeRowsOnce(ctx: TenantContext, batchId: string, body: MigrationRowsRequest): Promise<MigrationRowsResult> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate);
      if (batch.kind !== 'rows') throw new PlatformError('invalid_values', 'This batch does not take rows');
      const table = await this.catalog.load(tx, batch.tableId!, { workspaceId: ctx.workspaceId });
      const token = mintMigrationToken(ctx.workspaceId, batch.id, gate.systemUserId);
      const { rel, guard } = tableRef(table);
      const seen = new Set<string>();
      let inserted = 0;
      let updated = 0;
      let unchanged = 0;
      for (const r of body.rows) {
        // an id is one id whatever its letter case (the database reads both as one uuid); the batched reads below are keyed by the lower-case form
        const key = r.id.toLowerCase();
        if (seen.has(key)) throw new PlatformError('invalid_values', 'The same id appears twice in one request', { errors: { id: r.id } });
        seen.add(key);
      }
      // (CE-M4) Claim every legacy id of the request first, in (source, id) order: two concurrent batches then take their claims
      // in one global order and cannot deadlock (40P01) on each other's unique keys. `legacy` counts new claims only, so a re-run is 0.
      let legacy = 0;
      const claims = body.rows.filter((r) => r.legacy).sort((a, b) => cmpBytes(a.legacy!.source, b.legacy!.source) || cmpBytes(a.legacy!.id, b.legacy!.id));
      for (const r of claims) {
        if (await this.#claimLegacyId(tx, ctx.workspaceId, table.table.id, batch.id, r.id, r.legacy!)) legacy++;
      }
      // T11b: one read for the rows already there (locked, as the per-row write would lock them) and one for their history, instead of
      // two or three statements per row. The same-id check above makes each id appear once per call, so these are the states the per-row reads would have seen.
      const ids = body.rows.map((r) => r.id.toLowerCase()).filter(isUuid);
      const existing = new Map<string, Record<string, unknown>>();
      const history = new Map<string, { total: number; other: number }>();
      if (ids.length > 0) {
        // the table's shared lock before the row locks, the order the row writer itself takes them in
        await sql`select pg_advisory_xact_lock_shared(hashtextextended(${table.table.id}::text, 0))`.execute(tx);
        const found = await sql<Record<string, unknown> & { id: string }>`select * from ${rel} where ${guard} and id = any(${ids}::uuid[]) order by id for update`.execute(tx);
        for (const row of found.rows) existing.set(row.id.toLowerCase(), row);
        const counts = await sql<{ row_id: string; total: string; other: string }>`
          select row_id, count(*)::text as total, (count(*) filter (where origin <> 'migration'))::text as other
          from public.row_history where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${table.table.id}::uuid and row_id = any(${ids}::uuid[]) group by row_id`.execute(tx);
        for (const c of counts.rows) history.set(c.row_id.toLowerCase(), { total: Number(c.total), other: Number(c.other) });
      }
      token.memo.rows.set(table.table.id, existing);
      token.memo.history.set(table.table.id, history);
      for (const r of body.rows) {
        const createdAt = r.createdAt === undefined ? undefined : this.#createdAt(r.createdAt);
        const prior = existing.get(r.id.toLowerCase());
        const before = prior ? { version: Number(prior.version), created_at: prior.created_at as Date } : undefined;
        // insert-only: a re-run may repeat the same date, never move it
        if (before && createdAt && new Date(before.created_at).getTime() !== createdAt.getTime()) {
          throw new PlatformError('conflict', 'createdAt can only be set when the row is first imported', { reason: 'created_at_immutable', errors: { id: r.id } });
        }
        const row: RowDTO = await this.writer.write(tx, table, r.id, r.values, 'migration', gate.actor, { migration: token, ...(createdAt && !before ? { createdAt } : {}) });
        if (!before) inserted++;
        else if (row.version !== before.version) updated++;
        else unchanged++;
      }
      // MIG1-T6: supplied codes move each code_sequence column's sequence to the highest code among the rows that carried one, so the
      // next generated code follows it. Only those rows are read (not the table), and only when the batch supplied a code at all.
      const codeKeys = [...table.columnsByKey.values()].filter((c) => c.type === 'code_sequence' && c.deletedAt === null).map((c) => c.key);
      if (codeKeys.length > 0) {
        const withCode = body.rows.filter((r) => codeKeys.some((k) => r.values[k] !== undefined && r.values[k] !== null)).map((r) => r.id.toLowerCase());
        if (withCode.length > 0) await sql`select private.code_seq_sync(${table.table.id}::uuid, ${withCode}::uuid[])`.execute(tx);
      }
      await sql`update public.migration_batches set inserted = inserted + ${inserted}, updated = updated + ${updated}, unchanged = unchanged + ${unchanged} where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
      await this.audit.write(tx, { ...ctx, actor: gate.actor }, { action: 'migration.batch.rows', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { tableId: batch.tableId, inserted, updated, unchanged, legacyIds: legacy }) });
      return { inserted, updated, unchanged };
    });
  }

  /**
   * (MIG1-T1) Up to `MIGRATION_BULK_MAX_ROWS` rows in one call, with the rules of `writeRows`, but a refused row is reported and the
   * others still commit. The gates, the same-id check and the audit entry are as in `writeRows`. Legacy ids are claimed with one
   * multi-row insert in (source, id) byte order (the global order that keeps concurrent batches from deadlocking); a pair already
   * linked to another row refuses that row (`legacy_id_conflict`), and the claims of rows the writer then refuses are removed again,
   * so a refused row leaves nothing behind. A `createdAt` in the future or before 1970 refuses its row (`invalid_values`).
   */
  async writeRowsBulk(ctx: TenantContext, batchId: string, body: MigrationBulkRowsRequest): Promise<MigrationBulkRowsResult> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate);
      if (batch.kind !== 'rows') throw new PlatformError('invalid_values', 'This batch does not take rows');
      const table = await this.catalog.load(tx, batch.tableId!, { workspaceId: ctx.workspaceId });
      const token = mintMigrationToken(ctx.workspaceId, batch.id, gate.systemUserId);
      const seen = new Set<string>();
      for (const r of body.rows) {
        const key = r.id.toLowerCase();
        if (seen.has(key)) throw new PlatformError('invalid_values', 'The same id appears twice in one request', { errors: { id: r.id } });
        seen.add(key);
      }
      const refused = new Map<number, string>();
      const createdAtById = new Map<string, Date>();
      body.rows.forEach((r, i) => {
        if (r.createdAt === undefined) return;
        const d = new Date(r.createdAt);
        if (Number.isNaN(d.getTime()) || d.getTime() < 0 || d.getTime() > Date.now()) refused.set(i, 'invalid_values');
        else createdAtById.set(r.id.toLowerCase(), d);
      });

      // legacy ids: one insert in byte order; the pairs it did not insert are fine only when they already name the same row
      const claims = body.rows
        .map((r, i) => ({ i, rowId: r.id.toLowerCase(), legacy: r.legacy }))
        .filter((c): c is { i: number; rowId: string; legacy: { source: string; id: string } } => c.legacy !== undefined && !refused.has(c.i))
        .sort((a, b) => cmpBytes(a.legacy.source, b.legacy.source) || cmpBytes(a.legacy.id, b.legacy.id));
      const claimedNew = new Set<string>();
      if (claims.length > 0) {
        const sources = claims.map((c) => c.legacy.source);
        const legacyIds = claims.map((c) => c.legacy.id);
        const rowIds = claims.map((c) => c.rowId);
        const ins = await sql<{ row_id: string }>`
          insert into public.migration_legacy_ids (workspace_id, table_id, legacy_source, legacy_id, row_id, batch_id)
          select ${ctx.workspaceId}::uuid, ${table.table.id}::uuid, c.s, c.l, c.r, ${batch.id}::uuid
          from unnest(${sources}::text[], ${legacyIds}::text[], ${rowIds}::uuid[]) with ordinality as c(s, l, r, n) order by c.n
          on conflict do nothing returning row_id`.execute(tx);
        for (const r of ins.rows) claimedNew.add(r.row_id.toLowerCase());
        const rest = claims.filter((c) => !claimedNew.has(c.rowId));
        if (rest.length > 0) {
          const same = await sql<{ row_id: string }>`
            select m.row_id from public.migration_legacy_ids m
            join unnest(${rest.map((c) => c.legacy.source)}::text[], ${rest.map((c) => c.legacy.id)}::text[], ${rest.map((c) => c.rowId)}::uuid[]) as c(s, l, r)
              on m.legacy_source = c.s and m.legacy_id = c.l and m.row_id = c.r
            where m.workspace_id = ${ctx.workspaceId}::uuid and m.table_id = ${table.table.id}::uuid`.execute(tx);
          const ok = new Set(same.rows.map((r) => r.row_id.toLowerCase()));
          for (const c of rest) if (!ok.has(c.rowId)) refused.set(c.i, 'legacy_id_conflict');
        }
      }
      const send = body.rows.map((r, i) => ({ r, i })).filter(({ i }) => !refused.has(i));
      const written = await this.writer.writeMany(tx, table, send.map(({ r }) => ({ id: r.id, values: r.values })), 'migration', gate.actor, { migration: token, createdAtById });
      const results: MigrationBulkRowsResult['results'] = body.rows.map((r, i) => ({ id: r.id, status: 'refused', reason: refused.get(i) ?? 'internal' }));
      written.results.forEach((w, k) => (results[send[k]!.i] = w));
      // a refused row keeps no claim this call made for it (a claim of an earlier call stays)
      const undo = results.filter((x) => x.status === 'refused' && claimedNew.has(x.id.toLowerCase())).map((x) => x.id.toLowerCase());
      if (undo.length > 0) {
        await sql`delete from public.migration_legacy_ids where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${table.table.id}::uuid and batch_id = ${batch.id}::uuid and row_id = any(${undo}::uuid[])`.execute(tx);
      }
      const n = { inserted: 0, updated: 0, unchanged: 0, refused: 0 };
      for (const x of results) n[x.status]++;
      await sql`update public.migration_batches set inserted = inserted + ${n.inserted}, updated = updated + ${n.updated}, unchanged = unchanged + ${n.unchanged} where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
      await this.audit.write(tx, { ...ctx, actor: gate.actor }, { action: 'migration.batch.rows', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { tableId: batch.tableId, bulk: true, ...n, legacyIds: claimedNew.size - undo.length }) });
      return { results, ...n };
    });
  }

  /**
   * (CE-L2) Import historical ledger entries into a `ledger` batch: visible in the ledger, never in a balance (the entries are
   * `historical`). 500 entries per call and 5000 new entries per batch; the ledger service validates every entry first and refuses
   * the whole call once the workspace is cut over. A retry of the same keys and bodies is `unchanged`.
   */
  async importLedgerHistory(ctx: TenantContext, batchId: string, body: MigrationLedgerRequest): Promise<MigrationLedgerResult> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate);
      if (batch.kind !== 'ledger') throw new PlatformError('invalid_values', 'This batch does not take ledger entries');
      const gctx = { ...ctx, actor: gate.actor };
      const result = await this.ledgerHistory.importEntries(tx, gctx, body.entries);
      if (batch.inserted + result.inserted > MIGRATION_LEDGER_BATCH_MAX_ENTRIES) {
        throw new PlatformError('invalid_values', `A ledger batch takes at most ${MIGRATION_LEDGER_BATCH_MAX_ENTRIES} entries; open another batch`, { reason: 'batch_full' });
      }
      await sql`update public.migration_batches set inserted = inserted + ${result.inserted}, unchanged = unchanged + ${result.unchanged} where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
      await this.audit.write(tx, gctx, { action: 'migration.batch.ledger', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { inserted: result.inserted, unchanged: result.unchanged }) });
      return result;
    });
  }

  /**
   * The first pass of the members writer: up to `MIGRATION_MEMBERS_MAX_ROWS` people in a `members` batch, each in its own savepoint
   * (`MemberWriter`). A row about one person is refused with a reason and never the request. The summary audit carries counts only.
   */
  async writeMembers(ctx: TenantContext, batchId: string, body: MigrationMembersRequest): Promise<MigrationMembersResult> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate);
      if (batch.kind !== 'members') throw new PlatformError('invalid_values', 'This batch does not take members');
      const gctx = { ...ctx, actor: gate.actor };
      const result = await this.memberWriter.write(tx, gctx, batch, body.rows);
      await this.audit.write(tx, gctx, { action: 'migration.batch.members', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { inserted: result.inserted, updated: result.updated, unchanged: result.unchanged, refused: result.refused }) });
      return result;
    });
  }

  /**
   * (CE-M2) Adopt runs at a state for rows an earlier import wrote. All items are checked before any is written; the engine does
   * the work (`EngineService.adoptRuns`) and writes each run's status column through this service's writer with the batch token.
   */
  async adoptRuns(ctx: TenantContext, batchId: string, body: MigrationRunsRequest): Promise<MigrationRunsResult> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate);
      if (batch.kind !== 'runs') throw new PlatformError('invalid_values', 'This batch does not take runs');
      const token = mintMigrationToken(ctx.workspaceId, batch.id, gate.systemUserId);
      const gctx = { ...ctx, actor: gate.actor };
      const result = await this.engine.adoptRuns(tx, gctx, token, { id: batch.id, tableId: batch.tableId! }, body, (table, rowId, values, runId) =>
        this.writer.write(tx, table, rowId, values, 'migration', gate.actor, { migration: token, runId }),
      );
      await sql`update public.migration_batches set inserted = inserted + ${result.adopted}, unchanged = unchanged + ${result.unchanged} where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
      await this.audit.write(tx, gctx, { action: 'migration.batch.runs', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { tableId: batch.tableId, adopted: result.adopted, unchanged: result.unchanged, timerPolicy: body.timerPolicy }) });
      return result;
    });
  }

  /**
   * (MIG1-T2) Up to `MIGRATION_BULK_RUNS_MAX_ITEMS` run items in one call, with the checks of `adoptRuns`, but an item that cannot be
   * adopted is reported and the others still commit. The gates and the audit entry are as in `adoptRuns`; the same workflow and row
   * twice in one request is a whole-call `422` (nothing is written). The engine writes the runs with set statements and the status
   * columns through this service's writer with the batch token.
   */
  async adoptRunsBulk(ctx: TenantContext, batchId: string, body: MigrationBulkRunsRequest): Promise<MigrationBulkRunsResult> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate);
      if (batch.kind !== 'runs') throw new PlatformError('invalid_values', 'This batch does not take runs');
      const seen = new Set<string>();
      for (const i of body.items) {
        const k = `${i.workflowId}/${i.rowId}`.toLowerCase();
        if (seen.has(k)) throw new PlatformError('invalid_values', 'The same workflow and row appear twice in one request', { errors: { rowId: i.rowId } });
        seen.add(k);
      }
      const token = mintMigrationToken(ctx.workspaceId, batch.id, gate.systemUserId);
      const gctx = { ...ctx, actor: gate.actor };
      const result = await this.engine.adoptRunsBulk(tx, gctx, token, { id: batch.id, tableId: batch.tableId! }, body, (table, entries) => this.writer.writeStatusMany(tx, table, entries, 'migration', gate.actor, { migration: token }));
      await sql`update public.migration_batches set inserted = inserted + ${result.adopted}, unchanged = unchanged + ${result.unchanged} where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
      await this.audit.write(tx, gctx, { action: 'migration.batch.runs', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { tableId: batch.tableId, bulk: true, adopted: result.adopted, unchanged: result.unchanged, refused: result.refused, timerPolicy: body.timerPolicy }) });
      return result;
    });
  }

  /**
   * (CE-M3) Import the old system's run and row history, dated as it was. All entries are checked before any is written; the engine
   * does the work (`EngineService.importHistory`). Nothing here is a row write: no event, no version change, no automation.
   */
  async importHistory(ctx: TenantContext, batchId: string, body: MigrationHistoryRequest): Promise<MigrationHistoryResult> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate);
      if (batch.kind !== 'history') throw new PlatformError('invalid_values', 'This batch does not take history');
      const token = mintMigrationToken(ctx.workspaceId, batch.id, gate.systemUserId);
      const gctx = { ...ctx, actor: gate.actor };
      const result = await this.engine.importHistory(tx, gctx, token, { id: batch.id, tableId: batch.tableId! }, body);
      await sql`update public.migration_batches set inserted = inserted + ${result.inserted}, unchanged = unchanged + ${result.unchanged} where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
      await this.audit.write(tx, gctx, { action: 'migration.batch.history', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, batch, { tableId: batch.tableId, inserted: result.inserted, unchanged: result.unchanged }) });
      return result;
    });
  }

  /** (CE-M4b) A past date no earlier than 1970; anything else refuses the whole call before it writes. */
  #createdAt(v: string): Date {
    const d = new Date(v);
    if (Number.isNaN(d.getTime()) || d.getTime() < 0 || d.getTime() > Date.now()) {
      throw new PlatformError('invalid_values', 'createdAt must be a past date no earlier than 1970', { errors: { createdAt: v } });
    }
    return d;
  }

  /**
   * (CE-M4) Record that this row is the one that came from `legacy.source`/`legacy.id`. The pair is unique per table and a row has
   * one legacy identity: a second claim for either side by another row is refused, never re-labelled or merged. Same row, same
   * pair is a no-op (a re-run). `on conflict do nothing` covers both unique keys, so a concurrent claim cannot slip through.
   */
  async #claimLegacyId(tx: Transaction<DB>, ws: string, tableId: string, batchId: string, rowId: string, legacy: { source: string; id: string }): Promise<boolean> {
    const ins = await sql`
      insert into public.migration_legacy_ids (workspace_id, table_id, legacy_source, legacy_id, row_id, batch_id)
      values (${ws}::uuid, ${tableId}::uuid, ${legacy.source}, ${legacy.id}, ${rowId}::uuid, ${batchId}::uuid)
      on conflict do nothing returning row_id`.execute(tx);
    if (ins.rows.length > 0) return true;
    const same = await sql`
      select 1 from public.migration_legacy_ids
      where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and legacy_source = ${legacy.source} and legacy_id = ${legacy.id} and row_id = ${rowId}::uuid`.execute(tx);
    if (same.rows.length === 0) {
      throw new PlatformError('conflict', 'This legacy id, or this row, is already linked to another one', { reason: 'legacy_id_conflict' });
    }
    return false;
  }

  async closeBatch(ctx: TenantContext, batchId: string): Promise<MigrationBatchDTO> {
    const keyId = this.#keyId(ctx);
    return this.db.withTenant(ctx, async (tx) => {
      const gate = await this.#gate(tx, ctx.workspaceId, keyId);
      const batch = await this.#lockBatch(tx, ctx.workspaceId, batchId, gate, { allowStale: true });
      await sql`update public.migration_batches set status = 'closed', closed_at = now() where workspace_id = ${ctx.workspaceId}::uuid and id = ${batch.id}::uuid`.execute(tx);
      const closed = await this.#batch(tx, ctx.workspaceId, batch.id, batch.key);
      await this.audit.write(tx, { ...ctx, actor: gate.actor }, { action: 'migration.batch.close', targetType: 'migration_batch', targetId: batch.id, data: this.#auditData(gate, closed, { tableId: closed.tableId }) });
      return closed;
    });
  }

  // ---- gates -------------------------------------------------------------------------------------------------------------

  /** The migration key of this request: an API key holding exactly `migration:write` (never a session, never an internal token). */
  #keyId(ctx: TenantContext): string {
    const key = getRequestContext().apiKey;
    if (!key || key.workspaceId !== ctx.workspaceId || key.scopes.length !== 1 || key.scopes[0] !== 'migration:write') {
      throw new PlatformError('forbidden', 'This route needs the migration API key');
    }
    return key.id;
  }

  /**
   * Window open, key live and still the migration key, workspace's reserved user: read inside the call's transaction. Takes the
   * shared side of the migration gate lock first, so a window close or key revoke (exclusive side) waits for an in-flight call
   * and every call after it sees the closed window / revoked key. The window's opener and the key's minter must both still be active owners.
   */
  async #gate(tx: Transaction<DB>, ws: string, apiKeyId: string): Promise<Gate> {
    await sql`select pg_advisory_xact_lock_shared(hashtext(${'wb.migration:' + ws}))`.execute(tx);
    const win = (
      await sql<{ id: string }>`
        select w.id from public.migration_windows w
        where w.workspace_id = ${ws}::uuid and w.closed_at is null and w.expires_at > now()
          and exists (select 1 from public.workspace_members m where m.workspace_id = w.workspace_id and m.user_id = w.opened_by and m.role = 'owner' and m.status = 'active')
        order by w.opened_at desc limit 1`.execute(tx)
    ).rows[0];
    if (!win) throw new PlatformError('forbidden', 'The migration window is closed');
    const keyAndPrincipal = await this.#keyAndPrincipal(tx, ws, apiKeyId);
    // The migration gate's identity for the function that makes a user (it re-checks the key, principal and window live): a dedicated
    // transaction-local setting, never `sub`. Set only here, after every check passed; `#readGate` never sets it.
    await sql`select set_config('wb.migration_key', ${keyAndPrincipal.apiKeyId}, true)`.execute(tx);
    return { windowId: win.id, ...keyAndPrincipal };
  }

  /**
   * The read gate: `#gate` without the window (the reads answer aggregates and ids only, so they also serve the checks made before a window is opened).
   * The same shared lock, so a key revoke waits for an in-flight read and every read after it sees the revoked key.
   */
  async #readGate(tx: Transaction<DB>, ws: string, apiKeyId: string): Promise<ReadGate> {
    await sql`select pg_advisory_xact_lock_shared(hashtext(${'wb.migration:' + ws}))`.execute(tx);
    return this.#keyAndPrincipal(tx, ws, apiKeyId);
  }

  /** The key is live and still the migration key of an active owner, and the workspace has its migration principal. */
  async #keyAndPrincipal(tx: Transaction<DB>, ws: string, apiKeyId: string): Promise<ReadGate> {
    const key = (await sql<{ id: string }>`
      select id from public.api_keys where workspace_id = ${ws}::uuid and id = ${apiKeyId}::uuid and revoked_at is null and expires_at > now() and scopes = array['migration:write']::text[]
        and exists (select 1 from public.workspace_members m where m.workspace_id = api_keys.workspace_id and m.user_id = api_keys.created_by and m.role = 'owner' and m.status = 'active')`.execute(tx)).rows[0];
    if (!key) throw new PlatformError('forbidden', 'The migration key is no longer valid');
    const p = (await sql<{ system_user_id: string }>`select system_user_id from public.migration_principals where workspace_id = ${ws}::uuid`.execute(tx)).rows[0];
    if (!p) throw new PlatformError('forbidden', 'The migration key has no principal');
    return { apiKeyId, systemUserId: p.system_user_id, actor: { kind: 'system', userId: p.system_user_id, roles: [], attributes: {} } };
  }

  /** A batch belongs to the window and key it was opened under; a later window or key cannot keep writing into it. */
  async #lockBatch(tx: Transaction<DB>, ws: string, batchId: string, gate: Gate, opts: { allowStale?: boolean } = {}): Promise<MigrationBatchDTO> {
    if (!/^[0-9a-f-]{36}$/i.test(batchId)) throw new PlatformError('not_found', 'Not found');
    const r = await sql<{ id: string; window_id: string; api_key_id: string }>`select id, window_id, api_key_id from public.migration_batches where workspace_id = ${ws}::uuid and id = ${batchId}::uuid for update`.execute(tx);
    const row = r.rows[0];
    if (!row) throw new PlatformError('not_found', 'Not found');
    const batch = await this.#batch(tx, ws, row.id, null);
    if (batch.status !== 'open') throw new PlatformError('conflict', 'The batch is closed');
    if (!opts.allowStale && (row.window_id !== gate.windowId || row.api_key_id !== gate.apiKeyId)) {
      throw new PlatformError('conflict', 'This batch was opened under an earlier migration window or key; open a new batch', { reason: 'stale_batch' });
    }
    return batch;
  }

  async #batch(tx: Transaction<DB>, ws: string, id: string | null, key: string | null): Promise<MigrationBatchDTO> {
    const r = await sql<{ id: string; key: string; kind: string; table_id: string | null; source: string; status: 'open' | 'closed'; inserted: number; updated: number; unchanged: number }>`
      select id, key, kind, table_id, source, status, inserted, updated, unchanged from public.migration_batches
      where workspace_id = ${ws}::uuid and (${id}::uuid is not null and id = ${id}::uuid or ${id}::uuid is null and key = ${key})`.execute(tx);
    const b = r.rows[0]!;
    return { id: b.id, key: b.key, kind: b.kind, tableId: b.table_id, source: b.source, status: b.status, inserted: b.inserted, updated: b.updated, unchanged: b.unchanged };
  }

  /** No row values: the audit scrub rules aside, a batch entry names who, what and how many. */
  #auditData(gate: Gate, b: MigrationBatchDTO, extra: Record<string, unknown>): Record<string, unknown> {
    return { batchId: b.id, batchKey: b.key, source: b.source, apiKeyId: gate.apiKeyId, systemUserId: gate.systemUserId, windowId: gate.windowId, ...extra };
  }
}
import { tableRef } from '../tables/ddl/physical';

/** A fixed order for legacy keys (UTF-8 bytes, so no locale or UTF-16 quirk): every request sorts its claims the same way. */
function cmpBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** A read refusal: `422 invalid_filter` with a code, never the value. */
function refuseRead(reason: ReadRefusal): PlatformError {
  const message = reason === 'column_protected' ? 'This column is protected: its values are not probed' : reason === 'column_computed' ? 'This column is calculated: its values are not probed' : reason === 'eq_not_supported' ? 'This column cannot be compared with eq' : 'The value does not fit the column type';
  return new PlatformError('invalid_filter', message, { reason });
}
