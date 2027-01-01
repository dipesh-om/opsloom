import { Injectable } from '@nestjs/common';
import { WORKFLOW_SAMPLES_MAX, type WorkflowSample, type WorkflowSampleCreate, WorkflowSampleExpectedSchema, type WorkflowSampleUpdate } from '@wb/types';
import { type Selectable, sql, type Transaction } from 'kysely';
import { assertTxWorkspace } from '../../../common/assert-tx-workspace';
import { notFound, PlatformError } from '../../../common/errors';
import { isObject } from '../../../common/is-object';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB, WorkflowTestSamples } from '../../../db/schema.generated';
import { RateLimitService } from '../../ratelimit/ratelimit.service';
import { AuditService } from '../../workspace/audit.service';
import { maskedPaths, maskSecretKeys } from '../mask-secret-keys';
import { WorkflowsService } from '../workflows.service';

type Tx = Transaction<DB>;

/** What the server read as the saver: the row as they may see it, the keys they may not (never values), the keys shown masked. */
export interface SampleSnapshot {
  rowSnapshot: Record<string, unknown> | null;
  hiddenColumns: string[];
  maskedColumns: string[];
  /** Slice 4: the pre-call answers the server recorded from the dry run, by pre-call key (already masked and bounded). */
  recordedCalls?: Record<string, unknown>;
  /** Pre-call keys the server did not record (a rule-6 or size drop, or no matching ledger row). */
  unrecordedCalls?: string[];
}
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The actor with secret-looking attribute keys masked (roles are names, not secrets). */
const maskActor = (a: WorkflowSampleCreate['actor']): WorkflowSampleCreate['actor'] => ({ ...a, attributes: maskSecretKeys(a.attributes) });

/**
 * The actor as stored: the key a config package gives the sample rides in the `configKey` field of this object (the table has no key column; no reader
 * of the actor takes more than its id, roles and attributes, so the field is invisible to the builder and the runner).
 */
const storedActor = (a: WorkflowSampleCreate['actor'], key: string | undefined): string => JSON.stringify({ ...maskActor(a), ...(key !== undefined ? { configKey: key } : {}) });

/**
 * SP2-02 saved test samples of a workflow (pinned inputs for a dry run). Design rights only, for reads too: a sample holds row
 * data and the expected plan. Writes are audited (names and transition keys, never values) and limited to 60 an hour per
 * workflow. The row snapshot and recorded calls are written by the server alone (slice 2), so a client can never plant a value
 * of a column the saver could not read. Secret-looking keys of `input` are stored as `•••` and listed in `maskedInputKeys`.
 */
@Injectable()
export class WorkflowSamplesService {
  constructor(
    private readonly db: DbService,
    private readonly workflows: WorkflowsService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  list(ctx: TenantContext, workflowId: string): Promise<WorkflowSample[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.workflows.requireDesign(tx, ctx, workflowId);
      const rows = await tx.selectFrom('workflow_test_samples').selectAll().where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId).orderBy('name').orderBy('id').execute();
      const full = await this.#mayReadSnapshots(tx, ctx, rows);
      return rows.map((r) => toDTO(r, full(r)));
    });
  }

  /** The samples a run covers (all, or `ids`), by name, each with whether the reader may see what it holds of a run's row; design rights only. */
  forRun(ctx: TenantContext, workflowId: string, ids?: string[], opts: { designChecked?: boolean } = {}): Promise<{ sample: Selectable<WorkflowTestSamples>; full: boolean }[]> {
    return this.db.withTenant(ctx, async (tx) => {
      if (!opts.designChecked) await this.workflows.requireDesign(tx, ctx, workflowId);
      let q = tx.selectFrom('workflow_test_samples').selectAll().where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId);
      if (ids !== undefined) q = q.where('id', 'in', ids.length > 0 ? ids : ['00000000-0000-4000-8000-000000000000']);
      const rows = await q.orderBy('name').orderBy('id').execute();
      const full = await this.#mayReadSnapshots(tx, ctx, rows);
      return rows.map((sample) => ({ sample, full: full(sample) }));
    });
  }

  /** One audit entry for a suite run: counts and ids, never a value. */
  auditRun(ctx: TenantContext, workflowId: string, data: Record<string, unknown>): Promise<void> {
    return this.db.withTenant(ctx, (tx) => this.audit.write(tx, ctx, { action: 'workflow.sample.run', targetType: 'workflow', targetId: workflowId, data }));
  }

  create(ctx: TenantContext, workflowId: string, body: WorkflowSampleCreate): Promise<WorkflowSample> {
    return this.#create(ctx, workflowId, body, null);
  }

  /** Slice 2: a sample whose row snapshot the server took itself (`SampleCaptureService`); the client never supplies it. */
  createFromSnapshot(ctx: TenantContext, workflowId: string, body: WorkflowSampleCreate, snap: SampleSnapshot): Promise<WorkflowSample> {
    return this.#create(ctx, workflowId, body, snap);
  }

  #create(ctx: TenantContext, workflowId: string, body: WorkflowSampleCreate, snap: SampleSnapshot | null): Promise<WorkflowSample> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#guard(tx, ctx, workflowId, snap !== null);
      return this.#createIn(tx, ctx, workflowId, body, snap);
    });
  }

  /**
   * Transaction-composable `create` (config apply): NO design check and NO write rate limit (the public method checks design rights and takes a token:
   * a caller of this helper must have checked `design_workflows`; an apply writes what its package says, however many samples that is, and takes no
   * token from the person's hourly budget). The tenant wall, the advisory lock, the quota, the transition check, the masking, the duplicate-name check and
   * the audit entry are the public method's. A sample holds fictional test data only; the audit entry names the sample and its transition, never a value.
   */
  async createInTx(tx: Tx, ctx: TenantContext, workflowId: string, body: WorkflowSampleCreate, key?: string): Promise<WorkflowSample> {
    assertTxWorkspace(tx, ctx);
    await this.#workflowExists(tx, ctx, workflowId);
    return this.#createIn(tx, ctx, workflowId, body, null, key);
  }

  async #createIn(tx: Tx, ctx: TenantContext, workflowId: string, body: WorkflowSampleCreate, snap: SampleSnapshot | null, key?: string): Promise<WorkflowSample> {
    // one writer at a time per workflow, so the count below cannot be raced past the cap
    await sql`select pg_advisory_xact_lock(hashtextextended(${`wb-samples:${ctx.workspaceId}:${workflowId}`}, 0))`.execute(tx);
    const count = Number((await tx.selectFrom('workflow_test_samples').select((eb) => eb.fn.countAll().as('n')).where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId).executeTakeFirstOrThrow()).n);
    if (count >= WORKFLOW_SAMPLES_MAX) throw new PlatformError('quota_exceeded', `A workflow keeps at most ${WORKFLOW_SAMPLES_MAX} samples`, { limit: WORKFLOW_SAMPLES_MAX });
    await this.#assertTransition(tx, ctx, workflowId, body.transitionKey);
    const row = await this.#write(() =>
      tx
        .insertInto('workflow_test_samples')
        .values({
          workspace_id: ctx.workspaceId,
          workflow_id: workflowId,
          name: body.name,
          transition_key: body.transitionKey,
          input: JSON.stringify(maskSecretKeys(body.input)),
          actor: storedActor(body.actor, key),
          expected: JSON.stringify(body.expected),
          ...(snap === null
            ? {}
            : { from_run: true, row_snapshot: snap.rowSnapshot === null ? null : JSON.stringify(snap.rowSnapshot), hidden_columns: snap.hiddenColumns, masked_columns: snap.maskedColumns, recorded_calls: JSON.stringify(snap.recordedCalls ?? {}), unrecorded_calls: snap.unrecordedCalls ?? [] }),
          created_by: ctx.actor.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
    await this.audit.write(tx, ctx, { action: 'workflow.sample.saved', targetType: 'workflow', targetId: workflowId, data: { sampleId: row.id, name: row.name, transitionKey: row.transition_key, ...(snap === null ? {} : { fromRun: true, hiddenColumns: snap.hiddenColumns.length, recordedCalls: Object.keys(snap.recordedCalls ?? {}).length }) } });
    return toDTO(row, true); // the creator
  }

  update(ctx: TenantContext, workflowId: string, sampleId: string, body: WorkflowSampleUpdate): Promise<WorkflowSample> {
    return this.db.withTenant(ctx, async (tx) => {
      if (!UUID.test(sampleId)) throw notFound();
      await this.#guard(tx, ctx, workflowId);
      return this.#updateIn(tx, ctx, workflowId, sampleId, body);
    });
  }

  /** Transaction-composable `update` (config apply): NO design check and NO write rate limit (see `createInTx`); the tenant wall, the masking, the duplicate-name check and the audit entry are the public method's. */
  async updateInTx(tx: Tx, ctx: TenantContext, workflowId: string, sampleId: string, body: WorkflowSampleUpdate, key?: string): Promise<WorkflowSample> {
    assertTxWorkspace(tx, ctx);
    if (!UUID.test(sampleId)) throw notFound();
    await this.#workflowExists(tx, ctx, workflowId);
    return this.#updateIn(tx, ctx, workflowId, sampleId, body, key);
  }

  async #updateIn(tx: Tx, ctx: TenantContext, workflowId: string, sampleId: string, body: WorkflowSampleUpdate, key?: string): Promise<WorkflowSample> {
    const patch: Partial<Record<'name' | 'input' | 'actor' | 'expected', unknown>> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.input !== undefined) patch.input = JSON.stringify(maskSecretKeys(body.input));
    // a new actor keeps the stored config key (or takes the one the apply gives), so an edit in the builder does not rename the sample in the next export
    if (body.actor !== undefined) patch.actor = sql`${JSON.stringify(maskActor(body.actor))}::jsonb || ${key !== undefined ? sql`jsonb_build_object('configKey', ${key}::text)` : sql`case when actor ? 'configKey' then jsonb_build_object('configKey', actor->'configKey') else '{}'::jsonb end`}`;
    if (body.expected !== undefined) patch.expected = JSON.stringify(body.expected);
    const q = tx.updateTable('workflow_test_samples').where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId).where('id', '=', sampleId);
    const row = Object.keys(patch).length === 0 ? await tx.selectFrom('workflow_test_samples').selectAll().where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId).where('id', '=', sampleId).executeTakeFirst() : await this.#write(() => q.set(patch as never).returningAll().executeTakeFirst());
    if (!row) throw notFound();
    if (Object.keys(patch).length === 0) return toDTO(row, (await this.#mayReadSnapshots(tx, ctx, [row]))(row)); // nothing changed: no audit entry
    await this.audit.write(tx, ctx, { action: 'workflow.sample.updated', targetType: 'workflow', targetId: workflowId, data: { sampleId: row.id, name: row.name, transitionKey: row.transition_key, fields: Object.keys(patch) } });
    return toDTO(row, (await this.#mayReadSnapshots(tx, ctx, [row]))(row));
  }

  remove(ctx: TenantContext, workflowId: string, sampleId: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      if (!UUID.test(sampleId)) throw notFound();
      await this.#guard(tx, ctx, workflowId);
      await this.#removeIn(tx, ctx, workflowId, sampleId);
    });
  }

  /** Transaction-composable `remove` (config apply): NO design check and NO write rate limit (see `createInTx`); the tenant wall and the audit entry are the public method's. */
  async removeInTx(tx: Tx, ctx: TenantContext, workflowId: string, sampleId: string): Promise<void> {
    assertTxWorkspace(tx, ctx);
    if (!UUID.test(sampleId)) throw notFound();
    await this.#workflowExists(tx, ctx, workflowId);
    await this.#removeIn(tx, ctx, workflowId, sampleId);
  }

  async #removeIn(tx: Tx, ctx: TenantContext, workflowId: string, sampleId: string): Promise<void> {
    const row = await tx.deleteFrom('workflow_test_samples').where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId).where('id', '=', sampleId).returning(['id', 'name', 'transition_key']).executeTakeFirst();
    if (!row) throw notFound();
    await this.audit.write(tx, ctx, { action: 'workflow.sample.deleted', targetType: 'workflow', targetId: workflowId, data: { sampleId: row.id, name: row.name, transitionKey: row.transition_key } });
  }

  /**
   * Whether the reader may see what a from-run sample holds of the run's row and of its saver (the snapshot, the saver's
   * attributes, which columns were hidden from them): its creator and holders of `manage_access`. Design rights are a
   * workflow right, separate from table, column and row access, so any other designer gets the sample without them.
   */
  async #mayReadSnapshots(tx: Tx, ctx: TenantContext, rows: Selectable<WorkflowTestSamples>[]): Promise<(r: Selectable<WorkflowTestSamples>) => boolean> {
    const foreign = rows.some((r) => r.from_run && r.created_by !== ctx.actor.userId);
    const admin = foreign && (await sql<{ ok: boolean }>`select private.has_permission(${ctx.workspaceId}::uuid, 'manage_access') as ok`.execute(tx)).rows[0]?.ok === true;
    return (r) => !r.from_run || admin || (r.created_by !== null && r.created_by === ctx.actor.userId);
  }

  /** The run rate limit (10 suite runs, refilling one a minute, per workflow and user). */
  async takeRunToken(ctx: TenantContext, workflowId: string): Promise<void> {
    const r = await this.limits.take(ctx.workspaceId, `route:workflow-sample-run:${workflowId}:${ctx.actor.userId ?? 'service'}`, { capacity: 10, refillPerMinute: 1 });
    if (!r.allowed) throw new PlatformError('rate_limited', 'Too many sample runs; try again later', { retryAfterSeconds: r.retryAfterSeconds });
  }

  /** The write rate limit (60 an hour per workflow); `SampleCaptureService` takes it before its row reads. */
  async takeWriteToken(ctx: TenantContext, workflowId: string): Promise<void> {
    const r = await this.limits.take(ctx.workspaceId, `route:workflow-samples:${workflowId}`, { capacity: 60, refillPerMinute: 1 });
    if (!r.allowed) throw new PlatformError('rate_limited', 'Too many sample changes; try again later', { retryAfterSeconds: r.retryAfterSeconds });
  }

  /** Design rights on the workflow, then the write rate limit unless the caller already took it. */
  async #guard(tx: Tx, ctx: TenantContext, workflowId: string, tokenTaken = false): Promise<void> {
    await this.workflows.requireDesign(tx, ctx, workflowId);
    if (!tokenTaken) await this.takeWriteToken(ctx, workflowId);
  }

  async #workflowExists(tx: Tx, ctx: TenantContext, workflowId: string): Promise<void> {
    if (!(await tx.selectFrom('workflows').select('id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', workflowId).executeTakeFirst())) throw notFound();
  }

  async #assertTransition(tx: Tx, ctx: TenantContext, workflowId: string, key: string): Promise<void> {
    const found = await sql<{ ok: boolean }>`
      select exists (
        select 1 from public.transitions t join public.workflow_versions v on v.workspace_id = t.workspace_id and v.id = t.version_id
        where t.workspace_id = ${ctx.workspaceId}::uuid and v.workflow_id = ${workflowId}::uuid and t.key = ${key}
      ) as ok`.execute(tx);
    if (!found.rows[0]?.ok) {
      const message = `The workflow has no transition "${key}"`;
      throw new PlatformError('validation_failed', message, { issues: [{ path: ['transitionKey'], message }] });
    }
  }

  async #write<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (isObject(err) && err.code === UNIQUE_VIOLATION) throw new PlatformError('duplicate_key', 'A sample with this name already exists on this workflow');
      if (isObject(err) && err.code === CHECK_VIOLATION) {
        const message = 'The sample is too large (at most 256 KB of input, actor, expected, recorded data and the row snapshot)';
        throw new PlatformError('validation_failed', message, { issues: [{ path: ['input'], message }] });
      }
      throw err;
    }
  }
}

function toDTO(r: Selectable<WorkflowTestSamples>, full: boolean): WorkflowSample {
  const input = (isObject(r.input) ? r.input : {}) as Record<string, unknown>;
  const actor = isObject(r.actor) ? r.actor : {};
  return {
    id: r.id,
    workflowId: r.workflow_id,
    name: r.name,
    transitionKey: r.transition_key,
    rowSnapshot: full && isObject(r.row_snapshot) ? (r.row_snapshot as Record<string, unknown>) : null,
    input,
    actor: { ...(full && typeof actor.id === 'string' ? { id: actor.id } : {}), roles: Array.isArray(actor.roles) ? (actor.roles as string[]) : [], attributes: full && isObject(actor.attributes) ? (actor.attributes as Record<string, unknown>) : {} },
    hiddenColumns: full ? r.hidden_columns : [],
    maskedColumns: full ? r.masked_columns : [],
    maskedInputKeys: [...maskedPaths(input), ...(full ? maskedPaths(actor.attributes, 'actor.attributes') : []), ...(full ? maskedPaths(r.recorded_calls, 'recordedCalls') : [])],
    snapshotRestricted: !full,
    // a recorded answer can hold row data: it is read as the snapshot is (creator, manage_access)
    recordedCalls: (full && isObject(r.recorded_calls) ? r.recorded_calls : {}) as Record<string, unknown>,
    unrecordedCalls: r.unrecorded_calls,
    expected: WorkflowSampleExpectedSchema.safeParse(r.expected).data ?? {},
    createdBy: r.created_by,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}
