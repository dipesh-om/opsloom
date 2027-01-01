import { Inject, Injectable, Logger } from '@nestjs/common';
import { type AuditEntryInput, type SensitiveBackfillCounts, type SensitiveBackfillRequest, type SensitiveBackfillStatus, type SensitiveValidator, type TableMeta, uuidv7, validateSensitive } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { SYSTEM_ACTOR, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { isPgError } from '../../db/pg-errors';
import { writeDdlAudit } from '../tables/ddl-audit';
import { tableRef } from '../tables/ddl/physical';
import { TableCatalog } from '../tables/table-catalog';
import { PermissionService } from '../workspace/permission.service';
import { RowWriter } from './row-writer';

// SP-CB-01 slice 6 (design 2026-10-19 section 6, Q4): `sensitive.backfill`. A one-off, admin-triggered, batched, resumable and idempotent
// server-side job that seals each non-empty value of a named plain SOURCE column into the vault and writes the token to a `sensitive`
// TARGET column of the same table. It never converts a column in place and never drops the source; the operator does that after checking the counts.
//
//   A message is one batch (`batchSize` rows after the `afterId` keyset cursor, rows locked), in the job's own transaction. The batch's
//   cell writes, its counts and the next message commit together, so a crash repeats at most the batch in flight. A rerun from the start is
//   safe: a row whose target already holds a value is counted `already_set` and left alone (never re-sealed), so there are no duplicate
//   vault rows. Cells go through `RowWriter.write` (origin 'import', silent: no automation event), the same sealing, tail and row rules
//   as every sensitive write; a row the writer cannot change (archived, locked by its state) is counted apart, not lost.
//
//   Values: read only inside `handleBatch`, validated with the target column's validator, handed to the row writer and dropped. Nothing
//   plain goes in a log line, an audit entry, a queue payload or an error: counts and codes only.

export const SENSITIVE_BACKFILL_KIND = 'sensitive.backfill';
export const SENSITIVE_BACKFILL_ACTION = 'sensitive.backfill';
/** Rows sealed per message (one transaction). Each row is one vault write plus one row update. */
export const BACKFILL_BATCH = 100;
/** A run with a start entry and no finish entry blocks a new run on the same table and target for this long; after that it is treated as dead. */
export const OPEN_RUN_HOURS = 24;
/** History/event/job rows rewritten per call of the scrub function, and calls per request (a request that stops early reports `done: false`). */
export const SCRUB_BATCH = 2000;
export const SCRUB_MAX_CALLS = 50;

export interface ScrubCounts {
  history: number;
  events: number;
  jobs: number;
  /** `queue_outbox.message` rows (an event message is kept there after it was consumed). */
  outbox: number;
  deadLetters: number;
}
export interface ScrubResult {
  runId: string;
  scrubbed: ScrubCounts;
  /** False when the request stopped at its call limit with work left: call it again. */
  done: boolean;
}

/** Source column kinds that hold a short scalar a validator can read; anything structured (file, link, location, ...) is refused. */
const SOURCE_TYPES: ReadonlySet<string> = new Set(['text', 'long_text', 'phone', 'number']);

export interface BackfillPayload {
  runId: string;
  tableId: string;
  sourceKey: string;
  targetKey: string;
  afterId: string | null;
  /** The administrator who started the run: the actor of the finish audit entry. */
  requestedBy: string;
  counts: SensitiveBackfillCounts;
}

export interface BackfillRow {
  id: string;
  archived: boolean;
  source: unknown;
  target: unknown;
}

/** The database-facing seams of the job (the Postgres one is `PgBackfillIo`; the unit specs use an in-memory one). */
export interface BackfillIo {
  lockShared(tx: Transaction<DB>, tableId: string): Promise<void>;
  /** The next rows after `afterId` by id, archived ones included, locked `for update`. */
  readBatch(tx: Transaction<DB>, meta: TableMeta, sourcePhysical: string, targetPhysical: string, afterId: string | null, limit: number): Promise<BackfillRow[]>;
  /** Runs `fn` in a savepoint: its database effects are undone when it throws. */
  attempt<T>(tx: Transaction<DB>, fn: () => Promise<T>): Promise<T>;
  audit(tx: Transaction<DB>, ctx: TenantContext, entry: AuditEntryInput): Promise<void>;
  /** Serializes `start` per table, so two requests cannot both pass the open-run check. */
  lockStart(tx: Transaction<DB>, tableId: string): Promise<void>;
  /** True when a run on this table and target has a start entry younger than `hours` and no finish entry. */
  hasOpenRun(tx: Transaction<DB>, ws: string, tableId: string, targetKey: string, hours: number): Promise<boolean>;
  /** One call of `private.scrub_column_history`: the plain column's old/new in the history and its payload copies become the mask. */
  scrub(tx: Transaction<DB>, ws: string, tableId: string, columnKey: string, limit: number): Promise<ScrubCounts>;
  /** The `data` of every `sensitive.backfill` audit entry of the run, oldest first. */
  readAudit(tx: Transaction<DB>, ws: string, tableId: string, runId: string): Promise<Record<string, unknown>[]>;
}
export const BACKFILL_IO = Symbol('BACKFILL_IO');

@Injectable()
export class PgBackfillIo implements BackfillIo {
  async lockShared(tx: Transaction<DB>, tableId: string): Promise<void> {
    // the lock RowWriter takes, so DDL on the table queues behind a batch
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${tableId}::text, 0))`.execute(tx);
  }

  async readBatch(tx: Transaction<DB>, meta: TableMeta, src: string, tgt: string, afterId: string | null, limit: number): Promise<BackfillRow[]> {
    const { rel, guard } = tableRef(meta);
    const after = afterId === null ? sql`true` : sql`id > ${afterId}::uuid`;
    const r = await sql<BackfillRow>`
      select id, archived_at is not null as archived, ${sql.id(src)} as source, ${sql.id(tgt)} as target
        from ${rel} where ${guard} and ${after} order by id limit ${limit} for update`.execute(tx);
    return r.rows;
  }

  async attempt<T>(tx: Transaction<DB>, fn: () => Promise<T>): Promise<T> {
    await sql`savepoint wb_backfill_row`.execute(tx);
    try {
      const out = await fn();
      await sql`release savepoint wb_backfill_row`.execute(tx);
      return out;
    } catch (e) {
      await sql`rollback to savepoint wb_backfill_row`.execute(tx);
      await sql`release savepoint wb_backfill_row`.execute(tx);
      throw e;
    }
  }

  audit(tx: Transaction<DB>, ctx: TenantContext, entry: AuditEntryInput): Promise<void> {
    return writeDdlAudit(tx, ctx, entry);
  }

  async lockStart(tx: Transaction<DB>, tableId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${'sbf:' + tableId}, 0))`.execute(tx);
  }

  async hasOpenRun(tx: Transaction<DB>, ws: string, tableId: string, targetKey: string, hours: number): Promise<boolean> {
    const r = await sql<{ n: number }>`
      select 1 as n from public.audit_log s
       where s.workspace_id = ${ws}::uuid and s.action = ${SENSITIVE_BACKFILL_ACTION} and s.target_id = ${tableId}
         and s.data->>'phase' = 'start' and s.data->>'targetKey' = ${targetKey}
         and s.created_at > now() - make_interval(hours => ${hours}::int)
         and not exists (select 1 from public.audit_log f
                          where f.workspace_id = s.workspace_id and f.action = s.action and f.target_id = s.target_id
                            and f.data->>'phase' = 'finish' and f.data->>'runId' = s.data->>'runId')
       limit 1`.execute(tx);
    return r.rows.length > 0;
  }

  async scrub(tx: Transaction<DB>, ws: string, tableId: string, columnKey: string, limit: number): Promise<ScrubCounts> {
    const r = await sql<{ r: Record<string, unknown> }>`select private.scrub_column_history(${ws}::uuid, ${tableId}::uuid, ${columnKey}, ${limit}::int) as r`.execute(tx);
    const o = r.rows[0]?.r ?? {};
    const n = (k: string): number => (typeof o[k] === 'number' ? (o[k] as number) : 0);
    return { history: n('history'), events: n('events'), jobs: n('jobs'), outbox: n('outbox'), deadLetters: n('dead_letters') };
  }

  async readAudit(tx: Transaction<DB>, ws: string, tableId: string, runId: string): Promise<Record<string, unknown>[]> {
    const r = await sql<{ data: Record<string, unknown> }>`
      select data from public.audit_log
       where workspace_id = ${ws}::uuid and action = ${SENSITIVE_BACKFILL_ACTION} and target_id = ${tableId} and data->>'runId' = ${runId}
       order by created_at, id`.execute(tx);
    return r.rows.map((x) => x.data);
  }
}

interface Plan {
  source: { key: string; physicalName: string };
  target: { key: string; physicalName: string };
  validator: SensitiveValidator;
}

const refuse = (reason: string, message: string): PlatformError => new PlatformError('validation_failed', message, { reason });
const emptyCounts = (): SensitiveBackfillCounts => ({ scanned: 0, sealed: 0, skippedEmpty: 0, skippedInvalid: 0, alreadySet: 0, skippedArchived: 0, skippedLocked: 0, skippedFailed: 0 });

/** The counts as the audit entries and the status read them (snake case, as the design names them). */
const auditCounts = (c: SensitiveBackfillCounts): Record<string, number> => ({
  scanned: c.scanned,
  sealed: c.sealed,
  skipped_empty: c.skippedEmpty,
  skipped_invalid: c.skippedInvalid,
  already_set: c.alreadySet,
  skipped_archived: c.skippedArchived,
  skipped_locked: c.skippedLocked,
  skipped_failed: c.skippedFailed,
});
const countsFromAudit = (d: Record<string, unknown>): SensitiveBackfillCounts => {
  const n = (k: string): number => (typeof d[k] === 'number' ? (d[k] as number) : 0);
  return { scanned: n('scanned'), sealed: n('sealed'), skippedEmpty: n('skipped_empty'), skippedInvalid: n('skipped_invalid'), alreadySet: n('already_set'), skippedArchived: n('skipped_archived'), skippedLocked: n('skipped_locked'), skippedFailed: n('skipped_failed') };
};

@Injectable()
export class SensitiveBackfillService {
  readonly #logger = new Logger('SensitiveBackfill');
  /** Rows per message; a test seam (production uses the default). */
  batchSize = BACKFILL_BATCH;

  constructor(
    private readonly catalog: TableCatalog,
    private readonly permissions: PermissionService,
    private readonly writer: RowWriter,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    private readonly db: DbService,
    @Inject(BACKFILL_IO) private readonly io: BackfillIo,
  ) {}

  /** A person on a session. Keys, workflows, the system and break-glass readers never start or read a backfill (fail closed). */
  #assertPerson(ctx: TenantContext): void {
    const a = ctx.actor;
    if (a.kind !== 'user' || !a.userId || a.apiKeyId || a.breakGlass) throw new PlatformError('forbidden', 'Not allowed');
  }

  /** The columns of a run, or the reason it is refused. Pure: reads the catalog metadata only. */
  plan(meta: TableMeta, sourceKey: string, targetKey: string): Plan {
    if (meta.table.archivedAt !== null) throw refuse('table_archived', 'This table is archived');
    // config-data rows are configuration (read-only in a locked workspace); the silent write below would skip that check
    if (meta.table.dataRole === 'config') throw refuse('config_table', 'A config-data table cannot be backfilled');
    if (sourceKey === targetKey) throw refuse('same_column', 'The source and the target must be different columns; a column is never converted in place');
    const src = meta.columnsByKey.get(sourceKey);
    if (!src || src.deletedAt) throw refuse('source_missing', 'The source column does not exist');
    const tgt = meta.columnsByKey.get(targetKey);
    if (!tgt || tgt.deletedAt) throw refuse('target_missing', 'The target column does not exist');
    if (src.type === 'sensitive') throw refuse('source_sensitive', 'The source column is already sensitive');
    if (tgt.type !== 'sensitive') throw refuse('target_not_sensitive', 'The target column must be a sensitive column');
    // SP-CB-01 (decision 0120): full-number encryption at rest is approved for Aadhaar only
    if (tgt.options?.validator !== 'aadhaar') throw refuse('target_validator', 'The target column must use the aadhaar validator');
    if (src.isSystem || src.calc != null || !SOURCE_TYPES.has(src.type)) throw refuse('source_unsupported', 'The source column kind cannot be backfilled');
    return { source: { key: src.key, physicalName: src.physicalName }, target: { key: tgt.key, physicalName: tgt.physicalName }, validator: 'aadhaar' };
  }

  /** `POST /v1/tables/:id/sensitive-backfill`: checks the caller and the columns, audits the start, sends the first message. */
  async start(ctx: TenantContext, tableId: string, body: SensitiveBackfillRequest): Promise<{ runId: string }> {
    this.#assertPerson(ctx);
    await this.permissions.require(ctx, 'manage_tables');
    const runId = uuidv7();
    await this.db.withTenant(ctx, async (tx) => {
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      this.plan(meta, body.sourceKey, body.targetKey);
      await this.io.lockStart(tx, tableId);
      if (await this.io.hasOpenRun(tx, ctx.workspaceId, tableId, body.targetKey, OPEN_RUN_HOURS)) {
        throw new PlatformError('conflict', 'A backfill into this column is already running', { reason: 'run_in_progress' });
      }
      await this.io.audit(tx, ctx, {
        action: SENSITIVE_BACKFILL_ACTION,
        targetType: 'table',
        targetId: tableId,
        data: { phase: 'start', runId, sourceKey: body.sourceKey, targetKey: body.targetKey },
      });
      const p: BackfillPayload = { runId, tableId, sourceKey: body.sourceKey, targetKey: body.targetKey, afterId: null, requestedBy: ctx.actor.userId as string, counts: emptyCounts() };
      await this.#send(tx, ctx.workspaceId, p);
    });
    return { runId };
  }

  /**
   * `POST /v1/tables/:id/sensitive-backfill/:runId/scrub`: the last step before the plain source column is dropped. Needs a finished, clean run
   * whose columns still fit. Rewrites the source column's old/new in `row_history` (and its copies in unexpired event and job payloads, and in the table's `queue_outbox` and `dead_letters` messages; Redis/BullMQ copies and run history are NOT reached) to the
   * mask. Idempotent and resumable: call it again while `done` is false. Audited with counts only.
   */
  async scrub(ctx: TenantContext, tableId: string, runId: string): Promise<ScrubResult> {
    this.#assertPerson(ctx);
    await this.permissions.require(ctx, 'manage_tables');
    const st = await this.db.withTenant(ctx, async (tx) => {
      const entries = await this.io.readAudit(tx, ctx.workspaceId, tableId, runId);
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      return { entries, meta };
    });
    if (st.entries.length === 0) throw new PlatformError('not_found', 'Not found');
    const start = st.entries.find((e) => e.phase === 'start');
    const fin = st.entries.find((e) => e.phase === 'finish');
    const c = fin ? countsFromAudit(fin) : null;
    const clean = fin?.outcome === 'finished' && c !== null && c.skippedInvalid + c.skippedArchived + c.skippedLocked + c.skippedFailed === 0;
    if (!start || !clean || typeof start.sourceKey !== 'string' || typeof start.targetKey !== 'string') {
      throw new PlatformError('conflict', 'The scrub needs a finished run with nothing skipped', { reason: 'run_not_clean' });
    }
    this.plan(st.meta, start.sourceKey, start.targetKey);
    const total: ScrubCounts = { history: 0, events: 0, jobs: 0, outbox: 0, deadLetters: 0 };
    let done = false;
    for (let i = 0; i < SCRUB_MAX_CALLS && !done; i++) {
      const r = await this.db.withTenant(ctx, (tx) => this.io.scrub(tx, ctx.workspaceId, tableId, start.sourceKey as string, SCRUB_BATCH));
      total.history += r.history;
      total.events += r.events;
      total.jobs += r.jobs;
      total.outbox += r.outbox;
      total.deadLetters += r.deadLetters;
      done = r.history + r.events + r.jobs + r.outbox + r.deadLetters === 0;
    }
    await this.db.withTenant(ctx, (tx) =>
      this.io.audit(tx, ctx, {
        action: SENSITIVE_BACKFILL_ACTION,
        targetType: 'table',
        targetId: tableId,
        data: { phase: 'scrub', runId, sourceKey: start.sourceKey, history: total.history, events: total.events, jobs: total.jobs, outbox: total.outbox, dead_letters: total.deadLetters, done },
      }),
    );
    this.#logger.log(`sensitive.backfill ${runId}: scrub ${JSON.stringify(total)} done=${done}`);
    return { runId, scrubbed: total, done };
  }

  /** `GET /v1/tables/:id/sensitive-backfill/:runId`: read from the run's audit entries (the finish entry carries the counts). */
  async status(ctx: TenantContext, tableId: string, runId: string): Promise<SensitiveBackfillStatus> {
    this.#assertPerson(ctx);
    await this.permissions.require(ctx, 'manage_tables');
    const entries = await this.db.withTenant(ctx, (tx) => this.io.readAudit(tx, ctx.workspaceId, tableId, runId));
    if (entries.length === 0) throw new PlatformError('not_found', 'Not found');
    const fin = entries.find((e) => e.phase === 'finish');
    if (!fin) return { runId, state: 'running', counts: emptyCounts(), reason: null, clean: false };
    const outcome = fin.outcome === 'finished' || fin.outcome === 'aborted' ? fin.outcome : 'failed';
    const counts = countsFromAudit(fin);
    const clean = outcome === 'finished' && counts.skippedInvalid + counts.skippedArchived + counts.skippedLocked + counts.skippedFailed === 0;
    return { runId, state: outcome, counts, reason: typeof fin.reason === 'string' ? fin.reason : null, clean };
  }

  /**
   * One message: seals one batch, then either sends the next message or audits the finish. Throws on a machinery failure (a KEK outage is
   * `not_ready`): the batch's transaction rolls back, so nothing is stored and the cursor does not move; the runner retries.
   */
  async handleBatch(tx: Transaction<DB>, ws: string, p: BackfillPayload, requestId: string): Promise<void> {
    await this.io.lockShared(tx, p.tableId);
    let meta: TableMeta;
    try {
      meta = await this.catalog.load(tx, p.tableId, { workspaceId: ws });
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'not_found') return this.#finish(tx, ws, p, requestId, 'aborted', 'table_missing');
      throw e;
    }
    let plan: Plan;
    try {
      plan = this.plan(meta, p.sourceKey, p.targetKey);
    } catch (e) {
      // the columns changed after the trigger: end the run, with the reason as a code
      const reason = e instanceof PlatformError ? (e.details as { reason?: string } | undefined)?.reason : undefined;
      return this.#finish(tx, ws, p, requestId, 'aborted', reason ?? 'refused');
    }

    const rows = await this.io.readBatch(tx, meta, plan.source.physicalName, plan.target.physicalName, p.afterId, this.batchSize);
    const counts = { ...p.counts };
    for (const row of rows) {
      counts.scanned++;
      if (row.target !== null && row.target !== undefined && String(row.target) !== '') {
        counts.alreadySet++;
        continue;
      }
      const raw = typeof row.source === 'string' ? row.source : typeof row.source === 'number' || typeof row.source === 'bigint' ? String(row.source) : row.source == null ? '' : null;
      if (raw !== null && raw.trim() === '') {
        counts.skippedEmpty++;
        continue;
      }
      const checked = raw === null ? ({ ok: false } as const) : validateSensitive(plan.validator, raw);
      if (!checked.ok) {
        counts.skippedInvalid++;
        continue;
      }
      if (row.archived) {
        counts.skippedArchived++; // the row writer does not change an archived row
        continue;
      }
      try {
        await this.io.attempt(tx, () => this.writer.write(tx, meta, row.id, { [plan.target.key]: checked.value }, 'import', SYSTEM_ACTOR, { silent: true, updateOnly: true }));
        counts.sealed++;
      } catch (e) {
        // a Postgres integrity error (class 23: a constraint, a unique value) will fail the same way on every retry: counted, the run goes on
        if (!(e instanceof PlatformError) && isPgError(e) && String(e.code).startsWith('23')) {
          counts.skippedFailed++;
          continue;
        }
        if (!(e instanceof PlatformError)) throw new PlatformError('internal', 'A backfill write failed', { code: 'write_failed' });
        if (e.code === 'state_locked') counts.skippedLocked++;
        else if (e.code === 'not_found') counts.skippedArchived++;
        else if (e.code === 'invalid_values') counts.skippedInvalid++;
        else if (e.code === 'not_ready' || e.code === 'internal') throw e; // fail closed: the vault or the KEK is not available (a non-PlatformError above is machinery too: it throws)
        else counts.skippedFailed++; // a deterministic per-row refusal (a constraint, a rule): counted, the run goes on
      }
    }

    const next: BackfillPayload = { ...p, counts, afterId: rows.length > 0 ? rows[rows.length - 1]!.id : p.afterId };
    if (rows.length < this.batchSize) return this.#finish(tx, ws, next, requestId, 'finished', null);
    await this.#send(tx, ws, next);
  }

  /** Retries exhausted: the run is over. The entry carries the counts committed so far and a code, never the error text. */
  handleDead(tx: Transaction<DB>, ws: string, p: BackfillPayload, requestId: string, _error: string): Promise<void> {
    return this.#finish(tx, ws, p, requestId, 'failed', 'dead');
  }

  #send(tx: Transaction<DB>, ws: string, p: BackfillPayload): Promise<unknown> {
    return this.jobs.enqueue(tx, {
      workspaceId: ws,
      kind: SENSITIVE_BACKFILL_KIND,
      jobId: uuidv7(),
      idempotencyKey: `${SENSITIVE_BACKFILL_KIND}:${p.runId}:${p.afterId ?? 'start'}`,
      depth: 0,
      rootRunId: null,
      payload: p as unknown as Record<string, unknown>,
    });
  }

  async #finish(tx: Transaction<DB>, ws: string, p: BackfillPayload, requestId: string, outcome: 'finished' | 'aborted' | 'failed', reason: string | null): Promise<void> {
    const ctx: TenantContext = { workspaceId: ws, actor: { ...SYSTEM_ACTOR, userId: p.requestedBy }, requestId };
    await this.io.audit(tx, ctx, {
      action: SENSITIVE_BACKFILL_ACTION,
      targetType: 'table',
      targetId: p.tableId,
      data: { phase: 'finish', runId: p.runId, outcome, ...(reason ? { reason } : {}), ...auditCounts(p.counts) },
    });
    // counts only
    this.#logger.log(`sensitive.backfill ${p.runId}: ${outcome}${reason ? ` (${reason})` : ''}; ${JSON.stringify(auditCounts(p.counts))}`);
  }
}
