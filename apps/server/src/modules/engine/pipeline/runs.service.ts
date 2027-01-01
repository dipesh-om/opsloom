import { Injectable } from '@nestjs/common';
import {
  type CancelRunRequest,
  decodeCursor,
  encodeCursor,
  type EventDTO,
  type JobDTO,
  type Page,
  type RunDetailDTO,
  type RunDTO,
  type RunHistoryEntryDTO,
  type RunJobDTO,
  type RunsQuery,
  type RunSummaryDTO,
  type SortSpec,
  isUuid,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { ISO, JOB_COLUMNS, knownDeadReason } from '../ledger.service';
import { cancelPendingTimers, RunMove } from './run-move';
import { RunAccess, RunAccessCache, type RunAccessRef } from './run-access';
import { eventRowKey, maskChangesRow, maskContextRow, maskRun, snapshotOfChanges, type MaskTransition } from './run-mask';

const SORT: SortSpec = { column: 'started_at', dir: 'desc' };
const DEFAULT_LIMIT = 50;
export const ISO_US_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const MAX_SCAN_ROUNDS = 10;
const omitRow = (context: RunDTO['context']): RunDTO['context'] => Object.fromEntries(Object.entries(context).filter(([k]) => k !== 'row'));
/** The questions of one request's snapshots to the access service (see `RunsService.#snapshotAsks`). */
interface SnapshotAsks {
  manages: () => Promise<boolean>;
  hidden: (tableId: string, rowId: string) => Promise<ReadonlySet<string>>;
}
/** The answer of `f`, asked on the first call only (a rejection too: every later call gets the same one). */
const once = <T>(f: () => Promise<T>): (() => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => (p ??= f());
};

export const SUMMARY = sql`
  r.id, r.run_no::int as "runNo", r.workflow_id as "workflowId", w.name as "workflowName", r.status,
  s.key as "stateKey", s.name as "stateName", r.table_id as "tableId", r.row_id as "rowId",
  r.status_column_id as "statusColumnId", r.started_by as "startedBy",
  ${ISO('r.started_at')} as "startedAt", ${ISO('r.updated_at')} as "updatedAt"`;

export const FROM = sql`
  public.workflow_runs r
  join public.workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id
  left join public.states s on s.workspace_id = r.workspace_id and s.id = r.current_state_id`;

export interface SummaryRow extends Omit<RunSummaryDTO, 'state'> {
  stateKey: string | null;
  stateName: string | null;
}

export function toSummary(r: SummaryRow): RunSummaryDTO {
  const { stateKey, stateName, ...rest } = r;
  return { ...rest, state: stateKey === null ? null : { key: stateKey, name: stateName ?? stateKey } };
}

function decodeBefore(before: string): { at: string; id: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(before, SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !ISO_US_RE.test(c.value) || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { at: c.value, id: c.id };
}

/** Run reads and cancel (Task 7). Starting is `StartRunService`; every state change is `RunMove.applyMove`. */
@Injectable()
export class RunsService {
  constructor(
    private readonly db: DbService,
    private readonly access: RunAccess,
    private readonly move: RunMove,
  ) {}

  /** The `RunDTO` (summary + context) of a run, read in the caller's transaction. */
  async dto(tx: Transaction<DB>, ws: string, runId: string): Promise<RunDTO> {
    const r = await sql<SummaryRow & { context: Record<string, unknown> }>`
      select ${SUMMARY}, r.context from ${FROM} where r.workspace_id = ${ws}::uuid and r.id = ${runId}::uuid`.execute(tx);
    if (!r.rows[0]) throw notFound();
    const { context, ...summary } = r.rows[0];
    return { ...toSummary(summary), context };
  }

  /** `GET /v1/runs/:runId`; an unknown or unreadable run is `404 not_found`. */
  async get(ctx: TenantContext, runId: string): Promise<RunDetailDTO> {
    const ref = await this.#readableRef(ctx, runId);
    const bound = await this.access.hiddenColumns(ctx, ref);
    // what the snapshots of this request ask of the access service is the same for each of them: asked once (a local of this call, never on the instance)
    const asks = this.#snapshotAsks(ctx, ref);
    return this.db.withTenantRead(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const raw = await this.dto(tx, ws, runId);
      // a row-triggered run (any workflow) carries the whole trigger row in its context: it is masked by THAT row's own table and state
      const snap = await this.#snapshotHidden(ctx, raw.context, asks);
      const base = { ...raw, context: snap.drop ? omitRow(raw.context) : maskContextRow(raw.context, snap.hidden) as RunDTO['context'] };
      const lineage = (
        await sql<{ parentRunId: string | null; rootRunId: string | null; depth: number }>`
          select parent_run_id as "parentRunId", root_run_id as "rootRunId", depth from public.workflow_runs
          where workspace_id = ${ws}::uuid and id = ${runId}::uuid`.execute(tx)
      ).rows[0];
      const historyRaw = (
        await sql<Omit<RunHistoryEntryDTO, 'fromState' | 'toState' | 'actorKind'> & { actorKind: string | null; fromKey: string | null; fromName: string | null; toKey: string | null; toName: string | null }>`
          select h.id, h.kind, fs.key as "fromKey", fs.name as "fromName", ts.key as "toKey", ts.name as "toName",
                 h.transition_key as "transitionKey", h.actor_kind as "actorKind", h.actor_id as "actorId", h.note,
                 h.input, h.changes, h.steps, ${ISO('h.created_at')} as "createdAt"
          from public.run_history h
          left join public.states fs on fs.workspace_id = h.workspace_id and fs.id = h.from_state_id
          left join public.states ts on ts.workspace_id = h.workspace_id and ts.id = h.to_state_id
          where h.workspace_id = ${ws}::uuid and h.run_id = ${runId}::uuid
          order by h.created_at, h.id`.execute(tx)
      ).rows.map(
        (h): RunHistoryEntryDTO => ({
          id: h.id,
          kind: h.kind,
          fromState: h.fromKey === null ? null : { key: h.fromKey, name: h.fromName ?? h.fromKey },
          toState: h.toKey === null ? null : { key: h.toKey, name: h.toName ?? h.toKey },
          transitionKey: h.transitionKey,
          actorKind: (h.actorKind ?? 'system') as RunHistoryEntryDTO['actorKind'],
          actorId: h.actorId,
          note: h.note,
          input: h.input,
          changes: h.changes,
          steps: h.steps as RunHistoryEntryDTO['steps'],
          createdAt: h.createdAt,
        }),
      );
      // the start entry of a row-triggered run holds the trigger row as its input: masked by that row's own table and state, like the context
      const seen = new Set<string>(snap.hidden);
      const history: RunHistoryEntryDTO[] = [];
      for (const h of historyRaw) {
        const sh = await this.#snapshotHidden(ctx, h.input, asks);
        for (const k of sh.hidden) seen.add(k);
        const masked: RunHistoryEntryDTO = sh.drop ? { ...h, input: omitRow(h.input as RunDTO['context']) } : sh.hidden.size > 0 ? { ...h, input: maskContextRow(h.input, sh.hidden) as RunHistoryEntryDTO['input'] } : h;
        // the same snapshot also sits in the entry's `changes` (the diff of the input: each key as { to, from })
        const fromChanges = snapshotOfChanges(h.changes, h.input);
        if (fromChanges !== null) {
          const ch = await this.#snapshotHidden(ctx, fromChanges, asks);
          for (const k of ch.hidden) seen.add(k);
          history.push({ ...masked, changes: maskChangesRow(h.changes, ch.hidden, ch.drop) as RunHistoryEntryDTO['changes'] });
        } else history.push(masked);
      }
      const eventsRaw = (
        await sql<EventDTO>`
          select id, source, type, emitter_id as "emitterId", run_id as "runId", root_run_id as "rootRunId", depth,
                 table_id as "tableId", row_id as "rowId", payload, ${ISO('created_at')} as "createdAt"
          from public.events where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid order by created_at, id`.execute(tx)
      ).rows;
      // an event of an unbound run (no row of its own) can hold the trigger row in its payload (an emitter's default payload is the run context): same attribution
      const events: EventDTO[] = [];
      for (const e of eventsRaw) {
        if (e.tableId !== null && e.rowId !== null) {
          events.push(e);
          continue;
        }
        const sh = await this.#snapshotHidden(ctx, e.payload, asks);
        for (const k of sh.hidden) seen.add(k);
        events.push(sh.drop ? { ...e, payload: omitRow(e.payload as RunDTO['context']) } : sh.hidden.size > 0 ? { ...e, payload: maskContextRow(e.payload, sh.hidden) as EventDTO['payload'] } : e);
      }
      const hidden = seen.size === 0 ? bound : new Set([...bound, ...seen]);
      const jobRows = (
        await sql<JobDTO>`select ${JOB_COLUMNS} from public.jobs where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid order by created_at, id`.execute(tx)
      ).rows.map(knownDeadReason);
      const jobs = await this.#withOrigin(tx, ws, runId, jobRows);
      // an event carries the values of ITS row (the bound row or another table's): masked by what the reader may not see of that row
      const eventHidden = new Map<string, ReadonlySet<string>>();
      for (const e of events) {
        if (e.tableId === null || e.rowId === null || eventHidden.has(eventRowKey(e.tableId, e.rowId))) continue;
        eventHidden.set(eventRowKey(e.tableId, e.rowId), e.tableId === ref.tableId && e.rowId === ref.rowId ? hidden : await this.#hiddenOrAll(ctx, e));
      }
      if (hidden.size === 0 && [...eventHidden.values()].every((h) => h.size === 0)) return { ...base, history, lineage, events, jobs };
      // what the reader may not see of the bound row stays out of the history it left (run-mask.ts)
      const maps = await sql<MaskTransition & { readAs: string }>`
        select t.key, t.mappings, t.read_as as "readAs", t.transforms from public.transitions t join public.workflow_runs r on r.workspace_id = t.workspace_id and r.version_id = t.version_id
        where r.workspace_id = ${ws}::uuid and r.id = ${runId}::uuid`.execute(tx);
      const masked = maskRun(hidden, maps.rows, { history, events, jobs, eventHidden });
      return { ...base, ...(masked.emptyContext ? { context: {} } : {}), history: masked.history, lineage, events: masked.events, jobs: masked.jobs };
    });
  }

  /**
   * `GET /v1/workspaces/:ws/runs`: newest start first, only runs the caller may read. Candidates are scanned in
   * keyset batches and filtered by `RunAccess` until the page is full (or the scan budget is spent).
   */
  async list(ctx: TenantContext, q: RunsQuery): Promise<Page<RunSummaryDTO>> {
    const limit = q.limit ?? DEFAULT_LIMIT;
    let cursor = q.before ? decodeBefore(q.before) : null;
    if (q.workflow !== undefined && !isUuid(q.workflow)) throw new PlatformError('bad_request', 'workflow must be a uuid');
    if (q.table !== undefined && !isUuid(q.table)) throw new PlatformError('bad_request', 'table must be a uuid');
    const out: RunSummaryDTO[] = [];
    const cache = new RunAccessCache(); // monitor_runs and per-table / per-workflow access are resolved once per call
    let more = false;
    for (let round = 0; round < MAX_SCAN_ROUNDS && out.length <= limit; round++) {
      const batch = await this.db.withTenantRead(ctx, async (tx) => {
        const where = [sql`r.workspace_id = ${ctx.workspaceId}::uuid`];
        if (q.workflow !== undefined) where.push(sql`r.workflow_id = ${q.workflow.toLowerCase()}::uuid`);
        if (q.table !== undefined) where.push(sql`r.table_id = ${q.table.toLowerCase()}::uuid`);
        if (q.status !== undefined) where.push(sql`r.status = ${q.status}`);
        if (cursor) where.push(sql`(r.started_at, r.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
        const r = await sql<SummaryRow>`
          select ${SUMMARY} from ${FROM} where ${sql.join(where, sql` and `)}
          order by r.started_at desc, r.id desc limit ${Math.max(limit * 2, 20)}`.execute(tx);
        return r.rows;
      });
      if (batch.length === 0) {
        more = false;
        break;
      }
      const readable = await this.access.readable(ctx, batch.map((r) => ({ id: r.id, workflowId: r.workflowId, tableId: r.tableId, rowId: r.rowId, startedBy: r.startedBy })), cache);
      for (const r of batch) if (readable.has(r.id)) out.push(toSummary(r));
      const last = batch[batch.length - 1];
      cursor = { at: last.startedAt, id: last.id };
      more = batch.length >= Math.max(limit * 2, 20);
      if (!more) break;
    }
    const items = out.slice(0, limit);
    const tail = items[items.length - 1];
    if (out.length > limit && tail) return { items, nextCursor: encodeCursor({ value: tail.startedAt, id: tail.id, sort: SORT }) };
    // scan budget spent with candidates left: continue from where the scan stopped
    return { items, nextCursor: more && cursor ? encodeCursor({ value: cursor.at, id: cursor.id, sort: SORT }) : null };
  }

  /** `POST /v1/runs/:runId/cancel`: the starter or `monitor_runs` (403 otherwise); `409 run_not_running`. */
  async cancel(ctx: TenantContext, runId: string, req: CancelRunRequest): Promise<RunDTO> {
    const ref = await this.#readableRef(ctx, runId);
    const dto = await this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      const run = (
        await sql<{ status: string; current_state_id: string | null; started_by: string | null }>`
          select status, current_state_id, started_by from public.workflow_runs
          where workspace_id = ${ws}::uuid and id = ${runId}::uuid for update`.execute(tx)
      ).rows[0];
      if (!run) throw notFound();
      const isStarter = ctx.actor.userId !== null && run.started_by === ctx.actor.userId;
      if (ctx.actor.kind === 'user' && !isStarter) {
        const monitor = (await sql<{ ok: boolean }>`select private.has_permission(${ws}::uuid, 'monitor_runs') as ok`.execute(tx)).rows[0]?.ok === true;
        if (!monitor) throw new PlatformError('missing_permission', 'Only the starter of a run or a run monitor can cancel it', { permission: 'monitor_runs' });
      }
      if (run.status !== 'running') throw new PlatformError('run_not_running', `The run is ${run.status}`, { status: run.status });
      await sql`
        update public.workflow_runs set status = 'cancelled', completed_at = now(), lock_version = lock_version + 1
        where workspace_id = ${ws}::uuid and id = ${runId}::uuid`.execute(tx);
      await cancelPendingTimers(tx, ws, runId);
      await tx
        .insertInto('run_history')
        .values({
          workspace_id: ws,
          run_id: runId,
          kind: 'cancel',
          from_state_id: run.current_state_id,
          to_state_id: null,
          actor_kind: ctx.actor.kind,
          actor_id: ctx.actor.userId,
          note: req.reason ?? null,
        })
        .execute();
      return this.dto(tx, ws, runId);
    });
    await this.move.notifyAfterCommit(ctx.workspaceId, ref.id);
    // the context a transform wrote may hold a cell the reader cannot see (the run detail empties it the same way)
    const snap = await this.#snapshotHidden(ctx, dto.context, this.#snapshotAsks(ctx, ref));
    const hidden = new Set([...(await this.access.hiddenColumns(ctx, ref)), ...snap.hidden]);
    const shown = { ...dto, context: snap.drop ? omitRow(dto.context) : (maskContextRow(dto.context, snap.hidden) as RunDTO['context']) };
    if (hidden.size === 0) return shown;
    const transforms = await this.db.withTenantRead(ctx, async (tx) =>
      (await sql<{ n: number }>`select count(*)::int as n from public.transitions t join public.workflow_runs r on r.workspace_id = t.workspace_id and r.version_id = t.version_id
        where r.workspace_id = ${ctx.workspaceId}::uuid and r.id = ${runId}::uuid and case when jsonb_typeof(t.transforms) = 'array' then jsonb_array_length(t.transforms) > 0 else false end`.execute(tx)).rows[0]?.n ?? 0);
    return transforms > 0 ? { ...shown, context: {} } : shown;
  }

  /**
   * The columns the reader may not see of the row a run's `context.row` snapshot copies (its `tableId` / `rowId` name it), or `drop` when the
   * snapshot names no row we can resolve (no ids, or a table that is gone): a snapshot we cannot attribute is dropped for a user who is not a workspace
   * owner / admin (an API key included); the engine's actors and owners / admins keep it. Never throws: an unresolvable table must not make the run unreadable.
   * `asks` are the questions it puts to the access service; a caller with several snapshots passes the one `#snapshotAsks` of its request.
   */
  async #snapshotHidden(ctx: TenantContext, context: unknown, asks: SnapshotAsks): Promise<{ hidden: ReadonlySet<string>; drop: boolean }> {
    const c = context as Record<string, unknown> | null;
    if (c === null || typeof c !== 'object' || c.row === null || typeof c.row !== 'object' || Array.isArray(c.row)) return { hidden: new Set(), drop: false };
    if (typeof c.tableId === 'string' && typeof c.rowId === 'string' && isUuid(c.tableId) && isUuid(c.rowId)) {
      try {
        return { hidden: await asks.hidden(c.tableId.toLowerCase(), c.rowId.toLowerCase()), drop: false };
      } catch {
        /* a table that is gone, or another workspace's: unresolved */
      }
    }
    const a = ctx.actor;
    const manager = a.kind === 'user' && a.apiKeyId === undefined && (a.roles.includes('owner') || a.roles.includes('admin'));
    return { hidden: new Set(), drop: a.kind === 'user' && !manager && !(await asks.manages()) };
  }

  /**
   * The questions the snapshots of ONE request put to the access service, each asked once: whether the reader manages every table the run's
   * workflow touches (one `effectiveAccess` per table), and the columns hidden from the reader of a row (`hiddenColumns`: effectiveAccess, catalog
   * load and a row select), keyed by `tableId:rowId`. A rejection is kept too, so every snapshot of the row sees the same failure. The closures
   * (and their Map) belong to the call that made them: nothing is kept on the service, which is a singleton shared by every request and user.
   */
  #snapshotAsks(ctx: TenantContext, run: RunAccessRef): SnapshotAsks {
    const rows = new Map<string, Promise<ReadonlySet<string>>>();
    return {
      manages: once(() => this.access.managesRunTables(ctx, run)),
      hidden: (tableId, rowId) => {
        const key = `${tableId}:${rowId}`;
        let p = rows.get(key);
        if (!p) rows.set(key, (p = this.access.hiddenColumns(ctx, { tableId, rowId })));
        return p;
      },
    };
  }

  /** `hiddenColumns` of an event's own row; a table that cannot be resolved hides everything but ids (the sentinel key matches no column, so only the id-only payload stays). */
  async #hiddenOrAll(ctx: TenantContext, e: { tableId: string | null; rowId: string | null }): Promise<ReadonlySet<string>> {
    try {
      return await this.access.hiddenColumns(ctx, e);
    } catch {
      return new Set(['\u0000unresolved']);
    }
  }

  /** The run's access facts, or `404` when it does not exist or the caller may not read it. */
  async #readableRef(ctx: TenantContext, runId: string): Promise<RunAccessRef> {
    if (!isUuid(runId)) throw notFound();
    const ref = await this.db.withTenantRead(ctx, async (tx) => {
      const r = await sql<RunAccessRef>`
        select id, workflow_id as "workflowId", table_id as "tableId", row_id as "rowId", started_by as "startedBy"
        from public.workflow_runs where workspace_id = ${ctx.workspaceId}::uuid and id = ${runId.toLowerCase()}::uuid`.execute(tx);
      return r.rows[0];
    });
    if (!ref || !(await this.access.canRead(ctx, ref))) throw notFound();
    return ref;
  }

  /**
   * SP2-03: each job with its emitter's place in the graph and, for a connector job, a scrubbed outcome of its calls. The emitter
   * is `payload.actionId`, else the one that raised the job's event (invoke jobs). A connector job's calls are the run's
   * `post_action` ledger rows of its operation made while the job lived (created..updated, 1 s slack for the ms rounding of the job's timestamps; two jobs of one operation in one run that overlap share calls). Nothing of the payload, inputs,
   * output or error text is read out.
   */
  async #withOrigin(tx: Transaction<DB>, ws: string, runId: string, jobs: JobDTO[]): Promise<RunJobDTO[]> {
    if (jobs.length === 0) return [];
    const origin = new Map(
      (
        await sql<{ id: string; transitionKey: string | null; stateKey: string | null; emitOn: string | null; operation: string | null }>`
          select j.id, t.key as "transitionKey", s.key as "stateKey", em.emit_on as "emitOn", j.payload->>'operation' as operation
          from public.jobs j
          left join public.events ev on ev.workspace_id = j.workspace_id and ev.id = j.event_id
          left join public.emitters em on em.workspace_id = j.workspace_id
            and em.id = coalesce(case when j.payload->>'actionId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (j.payload->>'actionId')::uuid end, ev.emitter_id)
          left join public.transitions t on t.workspace_id = em.workspace_id and t.id = em.transition_id
          left join public.states s on s.workspace_id = em.workspace_id and s.id = em.state_id
          where j.workspace_id = ${ws}::uuid and j.run_id = ${runId}::uuid`.execute(tx)
      ).rows.map((r) => [r.id, r] as const),
    );
    const out: RunJobDTO[] = [];
    for (const j of jobs) {
      const o = origin.get(j.id);
      let connectorCall: RunJobDTO['connectorCall'] = null;
      if (j.kind === 'connector' && o?.operation) {
        const [connector, op] = o.operation.split('.');
        const rows = (
          await sql<{ id: string; ok: boolean; statusCode: number | null; durationMs: number | null }>`
            select id, ok, status_code as "statusCode", duration_ms as "durationMs"
            from public.integration_calls
            where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid and context = 'post_action'
              and connector_key = ${connector} and operation_key = ${op ?? ''}
              and created_at >= ${j.createdAt}::timestamptz and created_at <= ${j.updatedAt}::timestamptz + interval '1 second'
            order by created_at desc, id desc`.execute(tx)
        ).rows;
        const last = rows[0];
        if (last) {
          connectorCall = {
            operation: o.operation,
            outcome: last.ok ? 'ok' : 'failed',
            httpStatus: last.statusCode,
            errorClass: last.ok ? null : last.statusCode !== null ? `http_${last.statusCode}` : 'no_response',
            calls: rows.length,
            failedCalls: rows.filter((r) => !r.ok).length,
            durationMs: last.durationMs,
            callId: last.id,
          };
        }
      }
      out.push({ ...j, transitionKey: o?.transitionKey ?? null, stateKey: o?.stateKey ?? null, emitOn: o?.emitOn ?? null, connectorCall });
    }
    return out;
  }
}
