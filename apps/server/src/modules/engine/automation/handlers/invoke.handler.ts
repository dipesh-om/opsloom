import { Injectable, type OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { resolvePath } from '@wb/forms/logic';
import { isUuid, type RowValuesInput } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../../common/errors';
import type { TenantContext } from '../../../../common/request-context';
import { DbService } from '../../../../db/db.service';
import type { DB } from '../../../../db/schema.generated';
import { isReconcile, type PerformContext } from '../../../jobs/three-phase';
import { type EngineJobContext, type EnginePrepared, JobFailure, registerEngineHandler, type ThreePhaseHandler } from '../../jobs/engine-job-runner';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { correlationString, StartRunService } from '../../pipeline/start-run.service';
import { renderMapping } from '../../templates';
import { eventPayloadMismatch } from '../outbox';
import { SignalFireAdapter } from '../signal-fire.adapter';
import { asJobFailure } from './support';
import { isObject } from '../../../../common/is-object';
import { FanOutStateSchema, type FanOutState } from '../fan-out';
import { FanOutRunner } from '../fan-out.runner';
import { maskEventPayload } from '../event-payload-mask';
import { hiddenAnywhere } from '../../../rows/row-lock-hidden';
import { TableCatalog } from '../../../tables/table-catalog';

// Track D Task 8: the `invoke` job. Producers: an emitter's `event`/`invoker` target (`outbox.ts`), the schedule tick
// (0003 SQL); all write `{invokerId, payload}`.
//
// THREE-PHASE, not single-phase + `startInTx`. Why: `StartRunService.start({job})` opens its own transaction and locks the
// job's ledger row, which the runner's `prepare` transaction already holds when a single-phase `handle` runs; `startInTx`
// would avoid that, but signal mode has to call the pipeline (Task 12), which commits in its own transactions and must not run
// under the job transaction either. One shape for all three modes is simpler: `prepare` reads and refuses (invoker missing or
// disabled, depth, mode-specific config), `perform` starts the run / fires the signal (`job` dedupe: a redelivery finds
// `jobs.result.runId` written in the start's or pipeline's commit transaction and replays), `finish` records. It is `idempotent: true`
// for exactly that reason, so an in-flight redelivery is re-run, not reconciled. The result carries `runId`: the runner
// overwrites `jobs.result` on success with what `finish` returns.

interface InvokerInfo {
  id: string;
  workflowId: string;
  kind: string;
  mode: 'start' | 'signal' | 'create_row_and_start';
  config: Record<string, unknown>;
  inputMapping: Record<string, unknown> | null;
  signalTransitionKey: string | null;
  tableId: string | null;
}

interface InvokeRequest {
  workspaceId: string;
  job: { id: string; idempotencyKey: string; depth: number; finalAttempt: boolean };
  invoker: InvokerInfo;
  payload: unknown;
  /** `renderMapping(input_mapping, {payload})`, or the payload itself for a `{}`/null mapping. */
  input: Record<string, unknown>;
  parent: { runId: string; rootRunId: string; depth: number } | undefined;
  /** The chain the job carries: what a run or signal move it causes counts from. */
  rootRunId: string | null;
  /** CE-L3: the schedule tick's time, this job's fan-out continuation state, and whether it is already one row's job. */
  scheduledFor: string | null;
  fanOutState: FanOutState | null;
  fanOutRow: boolean;
  /** MIG1-T7: the event that queued this job (event-triggered fan-out keys on it). */
  eventId: string | null;
}

/** Invoker kinds whose `config.fanOut` fans out: a schedule per tick, the others per event (MIG1-T7). */
const EVENT_FAN_OUT_KINDS = new Set(['event', 'row_updated', 'inflow_event']);
export const EVENT_FAN_OUT_MAX_DEPTH = 2;

type InvokePrepared = EnginePrepared & { request: InvokeRequest };

const permanent = (message: string): JobFailure => new JobFailure(message, { permanent: true });

export { asJobFailure, PERMANENT_CODES } from './support';

/**
 * (Rev 8 B1) The depth a child run counts from: its parent run's, but never below what the chain already carries. A signal
 * move keeps the inbound `job.depth`, so a start-mode child of a signalled run would otherwise restart from the run's own
 * (small) depth and a signal + start loop would never reach `max_invoke_depth`. `job.depth` is the depth of the event
 * (parent + 1 in a pure start chain), so `job.depth - 1` equals the parent's depth there and nothing changes for it.
 * No parent run (schedule tick): `max(0, job.depth - 1)`.
 */
export const parentDepth = (parentRunDepth: number | null, jobDepth: number): number => Math.max(parentRunDepth ?? 0, jobDepth - 1);

/**
 * (Review S7) The `events.source` of a `start_refused` event an invoker's start writes: what kind of invoker started it
 * (`events.source` allows emitter, row, inflow, timer, webhook).
 */
export function refusalSource(kind: string): 'emitter' | 'row' | 'inflow' | 'timer' | 'webhook' {
  switch (kind) {
    case 'row_created':
    case 'row_updated':
      return 'row';
    case 'inflow_event':
      return 'inflow';
    case 'schedule':
      return 'timer';
    case 'event':
      return 'emitter';
    default:
      return 'webhook'; // webhook, manual
  }
}

/** A refused start completes the job WITHOUT a run (the `start_refused` event is the record); it is not retried. */
const refusedResult = (r: InvokeRequest, refusal: { eventId: string; failures: unknown[] }): Record<string, unknown> => ({ refused: true, mode: r.invoker.mode, eventId: refusal.eventId, failures: refusal.failures });

/** A continuation job's state, validated: a malformed one is a bug or tampering, never retried. */
function fanOutStateOf(v: unknown): FanOutState | null {
  if (v === undefined || v === null) return null;
  const parsed = FanOutStateSchema.safeParse(v);
  if (!parsed.success) throw permanent(`The fan-out continuation state is invalid: ${parsed.error.issues[0]?.message ?? ''}`);
  return parsed.data;
}

const isEmptyMapping = (m: Record<string, unknown> | null): boolean => m === null || Object.keys(m).length === 0;

@Injectable()
export class InvokeHandler implements ThreePhaseHandler, OnModuleInit {
  constructor(
    private readonly db: DbService,
    private readonly starter: StartRunService,
    private readonly signals: SignalFireAdapter,
    private readonly fanOut: FanOutRunner,
    private readonly catalog: TableCatalog,
  ) {}

  onModuleInit(): void {
    registerEngineHandler('invoke', this);
  }

  async prepare(tx: Transaction<DB>, job: JobRow): Promise<InvokePrepared> {
    const ws = job.workspaceId;
    const p = job.payload as { invokerId?: unknown; payload?: unknown };
    if (typeof p.invokerId !== 'string' || !isUuid(p.invokerId)) throw permanent('The invoke job names no invoker.');
    const row = await tx.selectFrom('invokers').selectAll().where('workspace_id', '=', ws).where('id', '=', p.invokerId).executeTakeFirst();
    if (!row) throw permanent(`Invoker ${p.invokerId} not found.`);
    if (!row.enabled) throw permanent(`Invoker ${p.invokerId} is disabled.`);
    const limit = (await tx.selectFrom('workspaces').select('max_invoke_depth').where('id', '=', ws).executeTakeFirstOrThrow()).max_invoke_depth;
    if (job.depth > limit) throw permanent(`Chain depth ${job.depth} exceeds the workspace limit of ${limit}. Check for emitter loops.`);

    // (Rev 8) a manual retry of a `type_mismatch`-dead job re-validates: the event type's schema may have changed since the emit
    const p2 = p as { eventType?: unknown };
    if (typeof p2.eventType === 'string' && p2.eventType !== '') {
      const mismatch = await eventPayloadMismatch(tx, ws, p2.eventType, p.payload ?? {});
      if (mismatch !== null) throw permanent(mismatch);
    }

    const invoker: InvokerInfo = {
      id: row.id,
      workflowId: row.workflow_id,
      kind: row.kind,
      mode: row.mode as InvokerInfo['mode'],
      config: isObject(row.config) ? row.config : {},
      inputMapping: isObject(row.input_mapping) ? row.input_mapping : null,
      signalTransitionKey: row.signal_transition_key,
      tableId: row.table_id,
    };
    if (invoker.mode === 'signal') {
      if (invoker.signalTransitionKey === null || invoker.signalTransitionKey === '') throw permanent(`Invoker ${invoker.id} is a signal invoker without a signal_transition_key.`);
      if (typeof invoker.config.correlationPath !== 'string' || invoker.config.correlationPath.trim() === '') throw permanent(`Invoker ${invoker.id} is a signal invoker without config.correlationPath.`);
    }
    if (invoker.mode === 'create_row_and_start') {
      if (invoker.tableId === null) throw permanent(`Invoker ${invoker.id} creates rows but has no table_id.`);
      const binding = await tx.selectFrom('table_workflows').select('table_id').where('workspace_id', '=', ws).where('workflow_id', '=', invoker.workflowId).executeTakeFirst();
      if (!binding || binding.table_id !== invoker.tableId) throw permanent(`Invoker ${invoker.id}: its workflow is not bound to the invoker's table.`);
    }

    const sent = p.payload ?? {};
    // (ACCESS-LOCK-HIDDEN-EVENT-RUNTIME-MASK) an event's payload carries the emitting row. An invoker the server did not mark `copyHidden` (saved without manage, or stored before the mark existed) never
    // reads a column a state hides NOW, however the emitter published it: dropped here, before anything renders (mapping, config.input, correlationPath, fan-out base payload). A retry or replay masks
    // by the locks of that moment. The request hash stays over what was sent, so a retry after a lock change is not an idempotency mismatch.
    // Only a payload an EMITTER built (its job carries `eventType`, an `event` or `invoker` target) is masked: a row-kind invoker's job carries the edited row's own payload (and a runId when a run made the edit), whose table is not the run's.
    let payload = sent;
    if (invoker.config.copyHidden !== true && typeof (p as { eventType?: unknown }).eventType === 'string' && typeof (p as { eventId?: unknown }).eventId === 'string' && job.runId !== null) {
      const run = await tx.selectFrom('workflow_runs').select('table_id').where('workspace_id', '=', ws).where('id', '=', job.runId).executeTakeFirst();
      const mark = invoker.config.copyHidden;
      // a mark that lists tables exempts only those: an emitter added later on another table is masked
      if (run?.table_id && !(Array.isArray(mark) && mark.includes(run.table_id))) payload = maskEventPayload(sent, await hiddenAnywhere(tx, await this.catalog.load(tx, run.table_id, { workspaceId: ws }))) as typeof sent;
    }
    const p3 = p as { scheduledFor?: unknown; fanOut?: unknown; fanOutRow?: unknown; eventId?: unknown };
    const rendered = isEmptyMapping(invoker.inputMapping) ? payload : renderMapping(invoker.inputMapping, { payload });
    const input = isObject(rendered) ? rendered : {};

    let parent: InvokeRequest['parent'];
    if (job.runId !== null) {
      const pr = await tx.selectFrom('workflow_runs').select(['id', 'depth', 'root_run_id']).where('workspace_id', '=', ws).where('id', '=', job.runId).executeTakeFirst();
      if (pr) parent = { runId: pr.id, rootRunId: job.rootRunId ?? pr.root_run_id ?? pr.id, depth: parentDepth(pr.depth, job.depth) };
    }
    const requestHash = createHash('sha256').update(JSON.stringify({ invokerId: invoker.id, mode: invoker.mode, payload: sent })).digest('hex');
    return {
      idempotencyKey: job.idempotencyKey,
      requestHash,
      idempotent: true,
      request: { workspaceId: ws, job: { id: job.id, idempotencyKey: job.idempotencyKey, depth: job.depth, finalAttempt: job.attempts + 1 >= job.maxAttempts }, invoker, payload, input, parent, rootRunId: job.rootRunId ?? parent?.rootRunId ?? null, scheduledFor: typeof p3.scheduledFor === 'string' ? p3.scheduledFor : null, fanOutState: fanOutStateOf(p3.fanOut), fanOutRow: p3.fanOutRow === true, eventId: typeof p3.eventId === 'string' && p3.eventId !== '' ? p3.eventId : job.eventId },
    };
  }

  /** NO transaction open: the start and the pipeline commit on their own. */
  async perform(prepared: InvokePrepared, ctx: PerformContext): Promise<Record<string, unknown>> {
    const r = prepared.request;
    const wsCtx = (workspaceId: string): TenantContext => ({ workspaceId, requestId: ctx.requestId, actor: { kind: 'system', userId: null, roles: [], attributes: {} } });
    const workspaceId = r.workspaceId;
    try {
      // CE-L3: a schedule tick of a fan-out invoker queues one invoke job per matching row instead of starting a run itself
      if (r.invoker.kind === 'schedule' && isObject(r.invoker.config.fanOut) && !r.fanOutRow) {
        return await this.fanOut.run(wsCtx(workspaceId), {
          job: r.job,
          invokerId: r.invoker.id,
          basePayload: isObject(r.invoker.config.payload) ? r.invoker.config.payload : {},
          config: r.invoker.config.fanOut,
          scheduledFor: r.scheduledFor ?? new Date().toISOString(),
          state: r.fanOutState,
          rootRunId: r.rootRunId,
        });
      }
      // MIG1-T7: an event of a fan-out invoker queues one invoke job per matching row, keyed by the event id
      if (EVENT_FAN_OUT_KINDS.has(r.invoker.kind) && isObject(r.invoker.config.fanOut) && !r.fanOutRow) {
        let eventId = r.fanOutState?.eventId;
        if (!eventId) {
          if (!r.eventId) throw permanent(`Invoker ${r.invoker.id} fans out per event, but this job carries no event id.`);
          // A bulk page has ONE event id for all its source rows, so a row-kind fan-out is keyed on the source row too: otherwise
          // the second source row would render the first one's keys and start nothing.
          const src = isObject(r.payload) ? r.payload.rowId : undefined;
          if (r.invoker.kind !== 'event' && typeof src !== 'string') throw permanent(`Invoker ${r.invoker.id} fans out per row event, but the payload names no source row.`);
          eventId = r.invoker.kind === 'event' ? r.eventId : `${r.eventId}:${src as string}`;
        }
        // Children of an event fan-out run one level deeper (below), so a loop (a child run raising the event again) climbs; it may
        // not fan out again past this depth, which bounds the multiplication to a fixed number of levels instead of N per level.
        if (r.job.depth > EVENT_FAN_OUT_MAX_DEPTH) {
          throw permanent(`Event fan-out is refused at chain depth ${r.job.depth} (limit ${EVENT_FAN_OUT_MAX_DEPTH}): a run started by a fan-out raised its own event again. Check for loops.`);
        }
        return await this.fanOut.run(wsCtx(workspaceId), {
          job: r.job,
          invokerId: r.invoker.id,
          basePayload: isObject(r.payload) ? r.payload : {},
          config: r.invoker.config.fanOut,
          scheduledFor: r.scheduledFor ?? new Date().toISOString(),
          state: r.fanOutState,
          eventId,
          rootRunId: r.rootRunId,
        });
      }
      if (r.invoker.mode === 'signal') return await this.#signal(wsCtx(workspaceId), r);
      const start = {
        workflowId: r.invoker.workflowId,
        startedBy: null,
        invokerId: r.invoker.id,
        ...(r.parent ? { parent: r.parent } : { depth: parentDepth(null, r.job.depth) }),
        job: { id: r.job.id, idempotencyKey: r.job.idempotencyKey },
        // (Task 12b) a start check that refuses this start is an event and a finished job, never a retry
        onChecksFailed: 'event' as const,
        eventSource: refusalSource(r.invoker.kind),
      };
      if (r.invoker.mode === 'create_row_and_start') {
        // the mapped values are the ROW's; the run's own input is `config.input` (templates over `{payload}`), default {}
        const values = isEmptyMapping(r.invoker.inputMapping) ? r.payload : renderMapping(r.invoker.inputMapping, { payload: r.payload });
        const runInput = renderMapping(isObject(r.invoker.config.input) ? r.invoker.config.input : {}, { payload: r.payload });
        const out = await this.starter.startOrRefuse(wsCtx(workspaceId), {
          ...start,
          input: isObject(runInput) ? runInput : {},
          createRow: (isObject(values) ? values : {}) as RowValuesInput,
          createRowAs: 'workflow',
        });
        if (out.refused) return refusedResult(r, out.refused);
        return { runId: out.run.id, rowId: out.run.rowId, mode: r.invoker.mode };
      }
      const out = await this.starter.startOrRefuse(wsCtx(workspaceId), { ...start, input: r.input });
      if (out.refused) return refusedResult(r, out.refused);
      return { runId: out.run.id, mode: r.invoker.mode };
    } catch (err) {
      throw asJobFailure(err);
    }
  }

  async finish(_tx: Transaction<DB>, _job: JobRow, performed: unknown, _ctx: EngineJobContext): Promise<Record<string, unknown>> {
    // an invoke job is idempotent, so it is never reconciled; be explicit if the runner ever hands one over
    if (isReconcile(performed)) return { reconciled: true };
    return isObject(performed) ? performed : {};
  }

  async #signal(ctx: TenantContext, r: InvokeRequest): Promise<Record<string, unknown>> {
    const ws = ctx.workspaceId;
    const key = r.invoker.signalTransitionKey as string;
    // a redelivery after the pipeline's commit (jobs.result = {runId}, Rev 7b F4/Task 12c): nothing to fire
    const done = await this.db.withWorker(ws, ctx.requestId, async (tx) => {
      const j = await tx.selectFrom('jobs').select('result').where('workspace_id', '=', ws).where('id', '=', r.job.id).executeTakeFirst();
      return isObject(j?.result) && typeof j.result.runId === 'string' ? j.result.runId : null;
    });
    if (done !== null) return { runId: done, mode: 'signal', transitionKey: key, replayed: true };

    // the value at config.correlationPath of {payload}, stringified exactly as `workflow_runs.correlation_key` is at start
    const path = (r.invoker.config.correlationPath as string).trim().replace(/^\$\./, '');
    const value = correlationString(resolvePath({ payload: r.payload }, path.startsWith('payload.') ? path : `payload.${path}`));
    if (value === null) throw permanent(`The payload has no value at correlationPath "${r.invoker.config.correlationPath as string}".`);

    const target = await this.db.withWorker(ws, ctx.requestId, async (tx) => {
      const run = await tx
        .selectFrom('workflow_runs')
        .select(['id', 'version_id', 'current_state_id', 'root_run_id'])
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', r.invoker.workflowId)
        .where('status', '=', 'running')
        .where('correlation_key', '=', value)
        .orderBy('started_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (!run) return null;
      const tr = await tx.selectFrom('transitions').select(['id', 'from_state_id']).where('workspace_id', '=', ws).where('version_id', '=', run.version_id).where('key', '=', key).executeTakeFirst();
      const state = run.current_state_id
        ? await tx.selectFrom('states').select('key').where('workspace_id', '=', ws).where('id', '=', run.current_state_id).executeTakeFirst()
        : undefined;
      return { run, transition: tr ?? null, stateKey: state?.key ?? null };
    });
    if (!target) throw new JobFailure(`No running run with correlation key "${value}".`);
    // only the invoker's configured transition, and only where it is available (no from-state: every state)
    if (!target.transition) throw permanent(`The workflow has no transition "${key}" (invoker ${r.invoker.id}).`);
    if (target.transition.from_state_id !== null && target.transition.from_state_id !== target.run.current_state_id) {
      throw new JobFailure(`Transition "${key}" is not available from state '${target.stateKey ?? '?'}'.`);
    }
    const out = await this.signals.fire(ctx, {
      runId: target.run.id,
      transitionKey: key,
      input: r.input,
      chain: { depth: r.job.depth, rootRunId: r.rootRunId ?? target.run.root_run_id ?? target.run.id },
      job: { id: r.job.id, idempotencyKey: r.job.idempotencyKey },
      finalAttempt: r.job.finalAttempt,
    });
    return { runId: out.runId, mode: 'signal', transitionKey: key };
  }
}

