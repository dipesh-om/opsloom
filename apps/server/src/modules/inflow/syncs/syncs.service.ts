import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { hash as bcryptHash } from 'bcryptjs';
import { columnRuleType, isAssignableType } from '@wb/logic';
import {
  type FunctionRef,
  type InflowSync,
  type InflowSyncInput,
  type SyncMapping,
  type TableMeta,
  type RuleRef,
  type TypeSchema,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { ROW_ACCESS, type RowAccessPort } from '../../../common/access/row-access.port';
import { assertTxWorkspace } from '../../../common/assert-tx-workspace';
import { PlatformError } from '../../../common/errors';
import { type TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { ENV, type Env } from '../../../config/env';
import { FunctionsService } from '../../functions/functions.service';
import { calleesOf, RuleResolver } from '../../rules/rule-resolver';
import { RuleUsages, type UsageRef } from '../../rules/usages';
import { TableCatalog } from '../../tables/table-catalog';
import { AuditService } from '../../workspace/audit.service';
import { InflowImportAccess } from '../csv/import-access';
import { InflowSecretStore } from '../connections/secret-store';
import { isFunctionTransform, validateFilters } from '../mapping/mapping';
import { assertSyncTypes } from '../mapping/type-check';
import { InflowRegistry } from '../registry/registry';
import { parsePath } from '../runtime/json-path';
import { nextRunAt, normalizeCron, validateCron } from './schedule';
import { assertMatchBy, assertNoWebhookMatchBy } from '../mapping/match-by';
import { assertUpsertKeyReady } from './upsert-key';

/** The columns of `inflow_syncs` a DTO is built from. `webhook_secret_hash` is never selected into a DTO. */
export interface SyncRow {
  id: string;
  workspace_id: string;
  table_id: string;
  connection_id: string;
  name: string;
  stream: string;
  params: unknown;
  filters: unknown;
  trigger: string;
  schedule_cron: string | null;
  mapping: unknown;
  upsert_key_column_id: string | null;
  mode: string;
  cursor_field: string | null;
  cursor_value: string | null;
  on_delete: string;
  enabled: boolean;
  as_of: string | null;
  require_approval: boolean;
  webhook_signature: unknown;
}

export const SYNC_COLUMNS = [
  'id', 'workspace_id', 'table_id', 'connection_id', 'name', 'stream', 'params', 'filters', 'trigger', 'schedule_cron',
  'mapping', 'upsert_key_column_id', 'mode', 'cursor_field', 'cursor_value', 'on_delete', 'enabled', 'as_of', 'require_approval',
  'webhook_signature',
] as const;

export const webhookSecretName = (syncId: string): string => `webhook:${syncId}`;
/** The secret a rotation replaced, kept only when the rotation asked for a grace window, so senders can switch over. */
export const webhookPreviousSecretName = (syncId: string): string => `webhook:${syncId}:previous`;

const invalid = (message: string, details?: unknown): PlatformError => new PlatformError('invalid_config', message, details);

/** The sync input fields a row carries, for merging a PATCH over the stored sync. */
export function inputOf(r: SyncRow): InflowSyncInput {
  return {
    connectionId: r.connection_id,
    name: r.name,
    stream: r.stream,
    params: (r.params ?? {}) as Record<string, unknown>,
    filters: (r.filters ?? null) as InflowSyncInput['filters'],
    trigger: r.trigger as InflowSyncInput['trigger'],
    scheduleCron: r.schedule_cron,
    mapping: (r.mapping ?? []) as SyncMapping[],
    upsertKeyColumnId: r.upsert_key_column_id,
    mode: r.mode as InflowSyncInput['mode'],
    cursorField: r.cursor_field,
    onDelete: r.on_delete as InflowSyncInput['onDelete'],
    enabled: r.enabled,
    asOf: r.as_of ?? null,
    requireApproval: r.require_approval,
    webhookSignature: (r.webhook_signature ?? null) as InflowSyncInput['webhookSignature'],
  };
}

/** `asOf` is null or a `$.path` into the record (a save and a preview both check it). */
export function assertAsOfPath(asOf: string | null | undefined): void {
  if (asOf === null || asOf === undefined) return;
  try {
    parsePath(asOf);
  } catch {
    throw invalid('asOf must be a $.path into the record.', { field: 'asOf' });
  }
}

/**
 * Field-level rules that need no database (Task 6): schedule shape, incremental needs a cursor field (a webhook sync
 * pushes records and has no cursor), webhook syncs are incremental + keep, and delete policies only make sense for a
 * full run (they act on rows not seen in the run). Stores the cron trimmed and single-spaced (mutates `s.scheduleCron`). Throws `invalid_config`.
 */
export function validateSyncShape(s: InflowSyncInput): void {
  validateFilters(s.filters);
  assertAsOfPath(s.asOf);
  if (s.webhookSignature && s.trigger !== 'webhook') throw invalid('webhookSignature is only for webhook syncs.', { field: 'webhookSignature' });
  if (s.trigger === 'schedule') {
    if (s.scheduleCron === null || s.scheduleCron.trim() === '') throw invalid('A scheduled sync needs a scheduleCron.', { field: 'scheduleCron' });
    validateCron(s.scheduleCron);
    s.scheduleCron = normalizeCron(s.scheduleCron);
  } else if (s.scheduleCron !== null) {
    throw invalid('scheduleCron is only for scheduled syncs.', { field: 'scheduleCron' });
  }
  if (s.trigger === 'webhook') {
    if (s.mode !== 'incremental') throw invalid('A webhook sync must be incremental.', { field: 'mode' });
    if (s.onDelete !== 'keep') throw invalid('A webhook sync must keep rows (onDelete "keep").', { field: 'onDelete' });
  } else if (s.mode === 'incremental' && (s.cursorField === null || s.cursorField.trim() === '')) {
    throw invalid('An incremental sync needs a cursorField.', { field: 'cursorField' });
  }
  if (s.mode === 'incremental' && s.onDelete !== 'keep' && s.trigger !== 'webhook') {
    throw invalid('Only a full sync can mark or delete rows missing from the source.', { field: 'onDelete' });
  }
}

/**
 * Inflow syncs (Task 6): CRUD over `inflow_syncs`, schedule handling, the save-time checks (mapping types, upsert key
 * readiness, quota) and the webhook secret. The webhook secret is returned once by `rotateWebhookSecret`; the bcrypt
 * hash goes in the row and the plaintext in Vault (`webhook:<syncId>`, needed for HMAC). Neither appears in a DTO,
 * audit row or error.
 */
/** The parts of a sync a run in flight depends on (PATCH refuses to change them while a run is active). */
const RUN_BOUND_FIELDS: ReadonlySet<keyof InflowSyncInput> = new Set(['mode', 'onDelete', 'stream', 'params', 'filters', 'connectionId', 'cursorField', 'upsertKeyColumnId', 'mapping', 'asOf']);

@Injectable()
export class InflowSyncsService {
  constructor(
    private readonly db: DbService,
    private readonly registry: InflowRegistry,
    private readonly vault: InflowSecretStore,
    private readonly audit: AuditService,
    private readonly importAccess: InflowImportAccess,
    private readonly catalog: TableCatalog,
    private readonly functions: FunctionsService,
    private readonly resolver: RuleResolver,
    private readonly usages: RuleUsages,
    @Inject(ENV) private readonly env: Env,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
  ) {}

  toDTO(r: SyncRow): InflowSync {
    return {
      id: r.id,
      tableId: r.table_id,
      ...inputOf(r),
      asOf: r.as_of ?? null,
      cursorValue: r.cursor_value,
      webhookUrl: r.trigger === 'webhook' ? this.webhookUrl(r.id) : null,
    };
  }

  webhookUrl(syncId: string): string {
    return `${this.env.PLATFORM_PUBLIC_URL.replace(/\/+$/, '')}/v1/inflow/webhooks/${syncId}`;
  }

  /** `GET /v1/tables/:id/inflow/syncs`: readable with `view_inflow_runs` or `manage_inflow` (`run_inflow_import` alone lists the CSV syncs only), and `view` on the table (H-ACC-1; without it the table is `not_found`). */
  async list(ctx: TenantContext, tableId: string): Promise<InflowSync[]> {
    const mode = await this.db.withTenant(ctx, (tx) => this.importAccess.readMode(tx, ctx));
    if (!(await this.access.effectiveAccess(ctx, tableId)).actions.includes('view')) throw new PlatformError('not_found', 'Not found');
    return this.db.withTenant(ctx, async (tx) => {
      let sel = tx
        .selectFrom('inflow_syncs')
        .select([...SYNC_COLUMNS])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('table_id', '=', tableId);
      if (mode === 'csv') {
        sel = sel.where((eb) => eb('connection_id', 'in', eb.selectFrom('inflow_connections').select('id').where('workspace_id', '=', ctx.workspaceId).where('connector_key', '=', 'csv')));
      }
      const rows = await sel
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      return rows.map((r) => this.toDTO(r as SyncRow));
    });
  }

  async create(ctx: TenantContext, tableId: string, input: InflowSyncInput): Promise<InflowSync> {
    return this.db.withTenant(ctx, (tx) => this.createInTx(tx, ctx, tableId, input));
  }

  /**
   * Transaction-composable `create` (config apply): NO permission check (the route asks for `manage_inflow`; a caller of this helper must have
   * checked it). The quota, every validation, the approval rules (CE-M6: they read the membership of `ctx.actor`) and the audit entry are the
   * public method's. `key` is the file key the sync is stored under (the next export reads it back, so a later apply sees no rename); the
   * public method stores none. No webhook secret is made: a webhook sync made here refuses every delivery until a person rotates its secret.
   */
  async createInTx(tx: Transaction<DB>, ctx: TenantContext, tableId: string, input: InflowSyncInput, key?: string): Promise<InflowSync> {
    assertTxWorkspace(tx, ctx);
    const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
    // Quota first, under the quota row lock, so two concurrent creates cannot both take the last slot.
    await this.#assertSyncQuota(tx, ctx.workspaceId);
    const { mapping, refs } = await this.#validate(tx, ctx, table, input, []);
    await this.#assertApprovalApplies(tx, ctx.workspaceId, input);
    await this.#lockTableFlags(tx, ctx.workspaceId, tableId);
    await this.#assertNoUnflaggedTwin(tx, ctx, tableId, null, input);
    if (input.requireApproval === true) await this.#assertNoUnflaggedCsvSync(tx, ctx.workspaceId, tableId, null);
    const row = await tx
      .insertInto('inflow_syncs')
      .values({
        workspace_id: ctx.workspaceId,
        table_id: tableId,
        connection_id: input.connectionId as string,
        name: input.name,
        stream: input.stream,
        params: JSON.stringify(input.params),
        filters: input.filters === null ? null : JSON.stringify(input.filters),
        trigger: input.trigger,
        schedule_cron: input.scheduleCron,
        mapping: JSON.stringify(mapping),
        upsert_key_column_id: input.upsertKeyColumnId,
        mode: input.mode,
        cursor_field: input.cursorField,
        on_delete: input.onDelete,
        enabled: input.enabled,
        as_of: input.asOf ?? null,
        require_approval: input.requireApproval ?? false,
        webhook_signature: input.webhookSignature ? JSON.stringify(input.webhookSignature) : null,
        next_run_at: this.#nextRun(input),
        created_by: ctx.actor.userId,
        ...(key !== undefined ? { key } : {}),
      })
      .returning([...SYNC_COLUMNS])
      .executeTakeFirstOrThrow();
    await this.usages.replaceFor(tx, ctx.workspaceId, { kind: 'sync', id: row.id }, refs);
    await this.audit.write(tx, ctx, {
      action: 'inflow_sync.created',
      targetType: 'inflow_sync',
      targetId: row.id,
      data: { tableId, name: input.name, connectionId: input.connectionId, trigger: input.trigger, mode: input.mode },
    });
    return this.toDTO(row as SyncRow);
  }

  /** (CE-M6) `requireApproval` guards CSV imports only: on any other kind of sync it would be a promise nothing keeps. */
  async #assertApprovalApplies(tx: Transaction<DB>, ws: string, s: Pick<InflowSyncInput, 'requireApproval' | 'connectionId'>): Promise<void> {
    if (s.requireApproval !== true) return;
    const conn = s.connectionId
      ? await tx.selectFrom('inflow_connections').select('connector_key').where('workspace_id', '=', ws).where('id', '=', s.connectionId).executeTakeFirst()
      : undefined;
    if (conn?.connector_key !== 'csv') throw invalid('requireApproval applies to CSV import syncs only.', { field: 'requireApproval' });
  }

  /**
   * (CE-M6) The flag is a four-eyes control that `manage_inflow` can set; clearing it is for the workspace's owner or an admin,
   * so the person it constrains cannot lift it for themselves.
   */
  async #assertMayClearApproval(tx: Transaction<DB>, ctx: TenantContext, message = 'Only the workspace owner or an admin can turn off the approval requirement.'): Promise<void> {
    const uid = ctx.actor.userId;
    const m = uid === null ? undefined : await tx.selectFrom('workspace_members').select(['role', 'status']).where('workspace_id', '=', ctx.workspaceId).where('user_id', '=', uid).executeTakeFirst();
    if (!m || m.status === 'suspended' || (m.role !== 'owner' && m.role !== 'admin')) {
      throw new PlatformError('forbidden', message, { field: 'requireApproval' });
    }
  }

  /**
   * (CE-M6) Serialises the flag decisions of one table (create, move to a CSV connection, set or clear the flag): two concurrent
   * requests could otherwise each see no twin and leave a flagged sync beside an unflagged one that neither check refused.
   */
  async #lockTableFlags(tx: Transaction<DB>, ws: string, tableId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`inflow_flags:${ws}:${tableId}`}, 0))`.execute(tx);
  }

  /** (CE-M6) Setting the flag while an unflagged CSV sync is on the table would only be advisory: that sync still imports directly. */
  async #assertNoUnflaggedCsvSync(tx: Transaction<DB>, ws: string, tableId: string, selfId: string | null): Promise<void> {
    let q = tx
      .selectFrom('inflow_syncs as s')
      .innerJoin('inflow_connections as c', (j) => j.onRef('c.workspace_id', '=', 's.workspace_id').onRef('c.id', '=', 's.connection_id'))
      .select('s.id')
      .where('s.workspace_id', '=', ws)
      .where('s.table_id', '=', tableId)
      .where('s.require_approval', '=', false)
      .where('c.connector_key', '=', 'csv');
    if (selfId !== null) q = q.where('s.id', '<>', selfId);
    const twin = await q.limit(1).executeTakeFirst();
    if (twin) throw invalid('Another CSV sync of this table does not require approval, so the requirement would not hold: delete it or flag it first.', { field: 'requireApproval', reason: 'unflagged_twin', syncId: twin.id });
  }

  /**
   * (CE-M6) The flag is per sync, so an unflagged CSV sync beside a flagged one on the same table would be a way round it for the
   * person it constrains: creating one (or turning a sync into one) while another CSV sync of the table is flagged takes an owner or admin.
   */
  async #assertNoUnflaggedTwin(tx: Transaction<DB>, ctx: TenantContext, tableId: string, selfId: string | null, s: Pick<InflowSyncInput, 'requireApproval' | 'connectionId'>): Promise<void> {
    if (s.requireApproval === true || !s.connectionId) return;
    const ws = ctx.workspaceId;
    const conn = await tx.selectFrom('inflow_connections').select('connector_key').where('workspace_id', '=', ws).where('id', '=', s.connectionId).executeTakeFirst();
    if (conn?.connector_key !== 'csv') return;
    let flagged = tx.selectFrom('inflow_syncs').select('id').where('workspace_id', '=', ws).where('table_id', '=', tableId).where('require_approval', '=', true);
    if (selfId !== null) flagged = flagged.where('id', '<>', selfId);
    if (!(await flagged.limit(1).executeTakeFirst())) return;
    await this.#assertMayClearApproval(tx, ctx, 'Another CSV sync of this table requires approval: only the workspace owner or an admin can add a CSV sync without it.');
  }

  /** PATCH: any subset of the input. `mode`, `stream`, `params`, `connectionId` or `cursorField` changes (or `resetCursor`) reset the cursor. */
  async update(ctx: TenantContext, id: string, patch: Partial<InflowSyncInput>): Promise<InflowSync> {
    return this.db.withTenant(ctx, (tx) => this.updateInTx(tx, ctx, id, patch));
  }

  /**
   * Transaction-composable `update` (config apply): NO permission check. Every validation, the refusal while a run is active (`sync_running`),
   * the approval rules (CE-M6: they read the membership of `ctx.actor`) and the audit entry are the public method's. `key` stores the file key of
   * a sync that has none yet (a sync made in the builder), so the next export reads the key the file uses.
   */
  async updateInTx(tx: Transaction<DB>, ctx: TenantContext, id: string, patch: Partial<InflowSyncInput>, key?: string): Promise<InflowSync> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.#load(tx, ctx.workspaceId, id);
    // NOTE: the key backfill is written before validation and has no audit entry of its own (inside the apply's transaction, so a failure takes it back); known gap
    if (key !== undefined) await sql`update public.inflow_syncs set key = ${key} where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid and key is null`.execute(tx);
    const { resetCursor, ...fields } = patch;
    const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<InflowSyncInput>;
    const before = inputOf(cur);
    const next: InflowSyncInput = { ...before, ...defined };
    // a sync that leaves the webhook trigger drops its signature scheme (like its secrets below), unless the patch sets one
    if (next.trigger !== 'webhook' && defined.webhookSignature === undefined) next.webhookSignature = null;
    const changed = (Object.keys(defined) as (keyof InflowSyncInput)[]).filter((k) => !isDeepStrictEqual(defined[k], before[k]));
    const reset = resetCursor === true || next.mode !== before.mode || next.stream !== before.stream || next.connectionId !== before.connectionId || next.cursorField !== before.cursorField || !isDeepStrictEqual(next.params, before.params);
    if (changed.length === 0 && !reset) return this.toDTO(cur);
    // A run in flight reads the sync at every page and applies its `on_delete` at the end: a change to what it does
    // (not to its name, schedule or `enabled`) waits for the run. The sync row lock orders this against `startRun`.
    if (resetCursor === true || changed.some((k) => RUN_BOUND_FIELDS.has(k))) {
      await sql`select 1 from public.inflow_syncs where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid for update`.execute(tx);
      const active = await tx
        .selectFrom('inflow_runs')
        .select('id')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('sync_id', '=', id)
        .where('status', 'in', ['queued', 'running', 'paused'])
        .limit(1)
        .executeTakeFirst();
      if (active) throw new PlatformError('sync_running', 'A run of this sync is still active; change it when the run is over.', { runId: active.id });
    }

    const table = await this.catalog.load(tx, cur.table_id, { workspaceId: ctx.workspaceId });
    const { mapping, refs } = await this.#validate(tx, ctx, table, next, (cur.mapping ?? []) as SyncMapping[]);
    await this.#assertApprovalApplies(tx, ctx.workspaceId, next);
    const flagging = !cur.require_approval && next.requireApproval === true;
    const moving = next.connectionId !== before.connectionId;
    if (flagging || moving || cur.require_approval) await this.#lockTableFlags(tx, ctx.workspaceId, cur.table_id);
    if (cur.require_approval && next.requireApproval !== true) await this.#assertMayClearApproval(tx, ctx);
    else if (moving) await this.#assertNoUnflaggedTwin(tx, ctx, cur.table_id, id, next);
    if (flagging) await this.#assertNoUnflaggedCsvSync(tx, ctx.workspaceId, cur.table_id, id);
    const set: Record<string, unknown> = {
      connection_id: next.connectionId,
      name: next.name,
      stream: next.stream,
      params: JSON.stringify(next.params),
      filters: next.filters === null ? null : JSON.stringify(next.filters),
      trigger: next.trigger,
      schedule_cron: next.scheduleCron,
      mapping: JSON.stringify(mapping),
      upsert_key_column_id: next.upsertKeyColumnId,
      mode: next.mode,
      cursor_field: next.cursorField,
      on_delete: next.onDelete,
      enabled: next.enabled,
      as_of: next.asOf ?? null,
      require_approval: next.requireApproval ?? false,
      webhook_signature: next.webhookSignature ? JSON.stringify(next.webhookSignature) : null,
    };
    if (reset) set.cursor_value = null;
    // next_run_at follows the schedule: recomputed when the cron, the trigger or `enabled` changed (or it was never
    // set), cleared when the sync is disabled or no longer scheduled.
    const scheduleTouched = next.trigger !== before.trigger || next.scheduleCron !== before.scheduleCron || next.enabled !== before.enabled;
    const wantsRun = next.trigger === 'schedule' && next.enabled;
    if (!wantsRun) set.next_run_at = null;
    else if (scheduleTouched || cur.next_run_at === null) set.next_run_at = this.#nextRun(next);
    // A sync that stops being a webhook sync loses its secret.
    const leavesWebhook = before.trigger === 'webhook' && next.trigger !== 'webhook';
    if (leavesWebhook) {
      await this.vault.delete(tx, ctx.workspaceId, webhookSecretName(id));
      await this.vault.delete(tx, ctx.workspaceId, webhookPreviousSecretName(id));
      set.webhook_secret_hash = null;
      set.webhook_prev_expires_at = null;
    }
    const row = await tx
      .updateTable('inflow_syncs')
      .set(set as never)
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', id)
      .returning([...SYNC_COLUMNS])
      .executeTakeFirstOrThrow();
    await this.usages.replaceFor(tx, ctx.workspaceId, { kind: 'sync', id }, refs);
    await this.audit.write(tx, ctx, {
      action: 'inflow_sync.updated',
      targetType: 'inflow_sync',
      targetId: id,
      data: { changed: changed as string[], cursorReset: reset },
    });
    return this.toDTO(row as SyncRow);
  }

  /** `409 sync_running` while a run is active; run history goes with the sync (FK cascade), the webhook secret too. */
  async remove(ctx: TenantContext, id: string): Promise<void> {
    await this.db.withTenant(ctx, (tx) => this.removeInTx(tx, ctx, id));
  }

  /** Transaction-composable `remove` (config apply): NO permission check; `sync_running` and the approval rule (CE-M6) are the public method's. */
  async removeInTx(tx: Transaction<DB>, ctx: TenantContext, id: string): Promise<void> {
    assertTxWorkspace(tx, ctx);
    const cur = await this.#load(tx, ctx.workspaceId, id);
    const active = await tx
      .selectFrom('inflow_runs')
      .select('id')
      .where('workspace_id', '=', ctx.workspaceId)
      .where('sync_id', '=', id)
      .where('status', 'in', ['queued', 'running', 'paused'])
      .limit(1)
      .executeTakeFirst();
    if (active) throw new PlatformError('sync_running', 'A run of this sync is still active.', { runId: active.id });
    // deleting the flagged sync is clearing the flag by another road
    if (cur.require_approval) await this.#assertMayClearApproval(tx, ctx, 'Only the workspace owner or an admin can delete a sync that requires approval.');
    await this.vault.delete(tx, ctx.workspaceId, webhookSecretName(id));
    await this.vault.delete(tx, ctx.workspaceId, webhookPreviousSecretName(id));
    await tx.deleteFrom('inflow_syncs').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
    await this.usages.replaceFor(tx, ctx.workspaceId, { kind: 'sync', id }, []);
    await this.audit.write(tx, ctx, {
      action: 'inflow_sync.deleted',
      targetType: 'inflow_sync',
      targetId: id,
      data: { tableId: cur.table_id, name: cur.name },
    });
  }

  /** Issues (or rotates) the webhook secret: 32 random bytes, base64url, returned once. Webhook syncs only. */
  async rotateWebhookSecret(ctx: TenantContext, id: string, graceHours = 0): Promise<{ secret: string; url: string }> {
    const secret = randomBytes(32).toString('base64url');
    const hash = await bcryptHash(secret, 10); // outside the transaction: CPU work, no reason to hold the row lock
    await this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#load(tx, ctx.workspaceId, id);
      if (cur.trigger !== 'webhook') throw invalid('Only a webhook sync has a webhook secret.', { field: 'trigger' });
      // Rotation revokes the old secret at once, unless a grace window was asked for (then it stays valid that long).
      const old = graceHours > 0 ? await this.vault.get(tx, ctx.workspaceId, webhookSecretName(id)) : null;
      if (old !== null) await this.vault.put(tx, ctx.workspaceId, webhookPreviousSecretName(id), old);
      else await this.vault.delete(tx, ctx.workspaceId, webhookPreviousSecretName(id));
      await this.vault.put(tx, ctx.workspaceId, webhookSecretName(id), secret);
      await tx.updateTable('inflow_syncs').set({ webhook_secret_hash: hash, webhook_prev_expires_at: old === null ? null : sql<Date>`now() + make_interval(hours => ${graceHours})` }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      await this.audit.write(tx, ctx, { action: 'inflow_sync.webhook_secret_rotated', targetType: 'inflow_sync', targetId: id, data: { graceHours } });
    });
    return { secret, url: this.webhookUrl(id) };
  }

  #nextRun(s: Pick<InflowSyncInput, 'trigger' | 'enabled' | 'scheduleCron'>): Date | null {
    return s.trigger === 'schedule' && s.enabled && s.scheduleCron ? nextRunAt(s.scheduleCron, new Date()) : null;
  }

  /** `select … for update` on the quota row, then the count in the same transaction: the check is atomic. */
  async #assertSyncQuota(tx: Transaction<DB>, ws: string): Promise<void> {
    const q = await tx.selectFrom('workspace_quotas').select('max_syncs').where('workspace_id', '=', ws).forUpdate().executeTakeFirst();
    // No quota row (a workspace made before quotas existed): nothing to enforce, so the create goes through.
    if (!q) return;
    const n = await tx.selectFrom('inflow_syncs').select(sql<string>`count(*)`.as('n')).where('workspace_id', '=', ws).executeTakeFirstOrThrow();
    if (Number(n.n) >= q.max_syncs) {
      throw new PlatformError('quota_exceeded', `This workspace is limited to ${q.max_syncs} syncs.`, { quota: 'max_syncs', limit: q.max_syncs });
    }
  }

  /**
   * Everything a saved sync must satisfy. Returns the mapping with each transform pinned to its function's published
   * version. Order: shape, connection and stream, upsert key, columns, transforms, mapping types.
   */
  async #validate(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, s: InflowSyncInput, stored: SyncMapping[]): Promise<{ mapping: SyncMapping[]; refs: UsageRef[] }> {
    validateSyncShape(s);
    if (s.connectionId === null) throw invalid('A sync needs a connection.', { field: 'connectionId' });
    const conn = await tx
      .selectFrom('inflow_connections')
      .select(['id', 'connector_key'])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', s.connectionId)
      .executeTakeFirst();
    if (!conn) throw invalid('The connection does not exist in this workspace.', { field: 'connectionId' });
    let manifest;
    try {
      manifest = this.registry.get(conn.connector_key).manifest;
    } catch {
      throw invalid(`Unknown connector "${conn.connector_key}".`, { connectorKey: conn.connector_key });
    }
    if (s.trigger === 'schedule' && (conn.connector_key === 'csv' || conn.connector_key === 'webhook')) {
      throw invalid(`A ${conn.connector_key} connection has nothing to fetch on a schedule.`, { field: 'trigger' });
    }
    const stream = manifest.streams.find((x) => x.key === s.stream);
    if (!stream) throw invalid(`The connector has no stream "${s.stream}".`, { field: 'stream', streams: manifest.streams.map((x) => x.key) });

    if (s.upsertKeyColumnId !== null) {
      const key = table.table.columns.find((c) => c.id === s.upsertKeyColumnId);
      if (!key) throw invalid('The upsert key column does not exist on this table.', { field: 'upsertKeyColumnId' });
      await assertUpsertKeyReady(tx, table, key.key);
    }

    const mapping: SyncMapping[] = [];
    const fnOutputs = new Map<string, TypeSchema>();
    for (const [i, m] of s.mapping.entries()) {
      if (!m.transform) {
        mapping.push(m);
        continue;
      }
      if (!isFunctionTransform(m.transform)) {
        await this.#checkLogicTransform(tx, ctx, table, m, i, stored);
        mapping.push(m);
        continue;
      }
      const ref: FunctionRef = m.transform.versionId ? m.transform : await this.functions.pin(tx, m.transform, ctx.workspaceId);
      const problems = (await this.functions.checkRef(tx, ref, { context: 'inflow', where: `mapping[${i}].transform`, workspaceId: ctx.workspaceId })).filter((p) => p.level === 'error');
      if (problems.length > 0) throw new PlatformError('invalid_definition', problems.map((p) => p.message).join('; '), { problems });
      const version = await tx
        .selectFrom('function_versions')
        .select(['status', 'output_schema'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', ref.versionId as string)
        .where('function_id', '=', ref.functionId)
        .executeTakeFirst();
      // A client-supplied version must be a published version of that very function. A version already stored in this
      // sync's mapping is kept even if it was superseded or archived since, so an unrelated PATCH does not break.
      const unchanged = stored.some((x) => x.transform !== undefined && isFunctionTransform(x.transform) && x.transform.functionId === ref.functionId && x.transform.versionId === ref.versionId);
      const message = !version ? 'The pinned function version does not exist for this function' : version.status !== 'published' && !unchanged ? 'The pinned function version is not published' : null;
      if (message) throw new PlatformError('invalid_definition', `mapping[${i}].transform: ${message}`, { problems: [{ level: 'error', code: 'invalid_definition', path: `mapping[${i}].transform`, message }] });
      fnOutputs.set(ref.versionId as string, version!.output_schema as unknown as TypeSchema);
      mapping.push({ ...m, transform: ref });
    }
    assertSyncTypes({ mapping }, table.table.columns, stream.recordSchema ?? null, fnOutputs);
    assertNoWebhookMatchBy(s.trigger, mapping);
    await assertMatchBy(tx, ctx, table, mapping, { catalog: this.catalog, access: this.access });
    const refs = await this.ruleRefs(tx, ctx.workspaceId, s.filters, mapping);
    // (CE-M6) an approval covers what was reviewed: a rule resolved at run time could differ between the dry run and the real import
    if (s.requireApproval === true) {
      const floating = refs.find((r) => r.pin === null);
      if (floating) throw invalid(`A sync that requires approval must pin the version of every rule it calls (${floating.path}: rule "${floating.ruleKey}").`, { field: 'requireApproval', path: floating.path, ruleKey: floating.ruleKey, reason: 'unpinned_rule' });
    }
    return { mapping, refs };
  }

  /** The rules the filters and the rule and expression transforms call, for `rule_usages` (`sync`); a call to a code rule is refused. */
  async ruleRefs(tx: Transaction<DB>, ws: string, filters: InflowSyncInput['filters'], mapping: SyncMapping[]): Promise<UsageRef[]> {
    const found: { path: string; key: string; version?: number }[] = [];
    if (filters !== null && filters !== undefined) for (const c of calleesOf(filters)) found.push({ path: 'filters', ...c });
    for (const [i, m] of mapping.entries()) {
      const t = m.transform;
      if (!t || isFunctionTransform(t)) continue;
      const path = `mapping[${i}].transform`;
      if ('rule' in t) {
        found.push({ path, key: t.rule, ...(t.pin ? { version: t.pin } : {}) });
        for (const src of Object.values(t.inputs ?? {})) if ('expr' in src) for (const c of calleesOf(src.expr)) found.push({ path, ...c });
      } else for (const c of calleesOf(t.expression)) found.push({ path, ...c });
    }
    if (found.length === 0) return [];
    const kinds = await tx.selectFrom('rules').select(['key', 'kind']).where('workspace_id', '=', ws).where('key', 'in', [...new Set(found.map((f) => f.key))]).execute();
    const kindOf = new Map(kinds.map((k) => [k.key, k.kind]));
    // a filter that calls a rule that does not exist is refused at save, like a transform (it would fail every record)
    for (const f of found) {
      if (f.path === 'filters' && !kindOf.has(f.key)) throw new PlatformError('invalid_definition', `filters: Rule "${f.key}" does not exist`, { path: f.path, key: f.key, reason: 'unknown_rule' });
    }
    for (const f of found) {
      if (kindOf.get(f.key) === 'code') {
        throw new PlatformError('invalid_definition', `Rule "${f.key}" is a code rule, which a sync cannot call`, { path: f.path, key: f.key, reason: 'code_rule' });
      }
    }
    return found.map((f) => ({ ruleKey: f.key, path: f.path, pin: f.version ?? null }));
  }

  /**
   * A rule transform's rule exists and has a published version, is not a code rule, gives a type its column takes, and its
   * inputs map to `value`, a record path, a constant or an expression. A table column is never an input source here.
   */
  async #checkLogicTransform(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, m: SyncMapping, i: number, stored: SyncMapping[]): Promise<void> {
    const t = m.transform as Exclude<SyncMapping['transform'], FunctionRef | undefined>;
    if (!('rule' in t)) return;
    const path = `mapping[${i}].transform`;
    const bad = (message: string, code: 'invalid_definition' | 'type_mismatch' = 'invalid_definition', details: object = { path }): PlatformError => new PlatformError(code, `${path}: ${message}`, details);
    const ref: RuleRef = t.pin ? { key: t.rule, version: t.pin } : { key: t.rule };
    // the latest published version when following: the version in force varies per record, the shape of the rule should not
    const rule = await this.resolver.resolve(tx, ctx.workspaceId, ref, '9999-12-31');
    // A version already stored in this sync's mapping is kept even if it was retired since, so an unrelated PATCH does not break.
    const unchanged = t.pin ? stored.some((x) => x.transform !== undefined && 'rule' in x.transform && x.transform.rule === t.rule && x.transform.pin === t.pin) : false;
    if (!rule && unchanged) return;
    if (!rule) throw bad(`Rule "${t.rule}" has no published ${t.pin ? `version ${t.pin}` : 'version'}`);
    if (rule.definition.kind === 'code') throw bad(`Rule "${t.rule}" is a code rule, which a sync transform cannot call`);
    const decls = rule.definition.inputs;
    for (const [name, src] of Object.entries(t.inputs ?? {})) {
      if (!Object.hasOwn(decls, name)) throw bad(`Rule "${t.rule}" has no input "${name}"`);
      const kind = Object.keys(src)[0];
      if (kind !== 'const' && kind !== 'input' && kind !== 'expr') throw bad(`Input "${name}" takes a constant, a record path or an expression in a sync`);
      if ('input' in src && src.input !== 'value') {
        try {
          parsePath(src.input);
        } catch {
          throw bad(`Input "${name}" must be "value" or a $.path into the record`);
        }
      }
    }
    for (const [name, decl] of Object.entries(decls)) {
      if (decl.required && decl.default === undefined && !(t.inputs && Object.hasOwn(t.inputs, name)) && name !== 'value') throw bad(`Required input "${name}" of rule "${t.rule}" is not mapped`);
    }
    const column = table.table.columns.find((c) => c.id === m.columnId);
    // a finite number becomes text at runtime (coerceSource), as for a Function transform (type-check.ts)
    const numberIntoText = (column?.type === 'text' || column?.type === 'long_text') && isAssignableType(rule.definition.output.type, 'number');
    if (column && !numberIntoText && !isAssignableType(rule.definition.output.type, columnRuleType(column.type))) {
      throw bad(`Rule "${t.rule}" gives a value that column "${column.key}" (${column.type}) does not take`, 'type_mismatch', {
        boundary: 'inflow.mapping',
        issues: [{ path: `mapping[${i}]`, expected: column.type, message: `Rule "${t.rule}" output does not fit column "${column.key}"` }],
      });
    }
  }

  async #load(tx: Transaction<DB>, ws: string, id: string): Promise<SyncRow & { next_run_at: Date | null }> {
    const r = await tx.selectFrom('inflow_syncs').select([...SYNC_COLUMNS, 'next_run_at']).where('workspace_id', '=', ws).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!r) throw new PlatformError('not_found', 'Not found');
    return r as SyncRow & { next_run_at: Date | null };
  }
}
