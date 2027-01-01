import { setCausedBy, traceOf } from '../../../db/trace-binding';
import { txNow } from '../tx-now';
import { linkStep } from '../../../db/trace-links';
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { CellValue, ConnectorJobPayload, EffectiveAccess } from '@wb/types';
import { validate } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { TableCatalog } from '../../tables/table-catalog';
import { toRowDTO } from '../../rows/row-mapper';
import { EngineJobsService, type EngineJobKind, type JobSpec } from '../jobs/engine-jobs.service';
import type { MoveResult, MoveSpec, RunMoveHook } from '../pipeline/run-move';
import { RuleResolver } from '../../rules/rule-resolver';
import { RulesService } from '../../rules/rules.service';
import { engineRuleRefs, makeRuleEnvLoader, type RuleEnvLoader } from '../rule-support';
import type { EngineRoot } from '../roots';
import { buildRoot } from '../roots';
import { candidates, chainFor, type EmitPlan, fireOrder, planEmitters, toEmitterRow } from './emitters';
import { selectRowById } from '../row-sql';
import { isObject } from '../../../common/is-object';

// Track D Task 8: the transactional outbox. A committed move writes its events and their jobs in the move's own
// transaction, so an event exists exactly when the transition does.

/** The run as the outbox needs it. */
export interface OutboxRun {
  workspaceId: string;
  id: string;
  tableId: string | null;
  rowId: string | null;
}

export interface OutboxChain {
  depth: number;
  rootRunId: string;
}


/**
 * Job kind and idempotency-key suffix of a non-fan-out target (spec: `<event_id>:webhook|notify|create_row|update_row|connector`).
 * `event` and `invoker` are `invoke` jobs keyed by the invoker.
 */
const TARGET_JOB: Record<'webhook' | 'notify' | 'create_row' | 'update_row' | 'connector', EngineJobKind> = {
  webhook: 'webhook',
  notify: 'notify',
  create_row: 'create_row',
  update_row: 'update_row',
  connector: 'connector',
};

/** `issues` as the `last_error` text of a dead job: `type_mismatch: amount: Expected number`. */
const issuesText = (issues: { path: string; message: string }[]): string =>
  `type_mismatch: ${issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')}`.slice(0, 1000);

/**
 * The invoke job payload every producer writes (`{invokerId, payload}`; the schedule tick's SQL writes the same two
 * keys): `eventId`/`eventType` are extra context for emitter-made jobs.
 */
interface InvokeJobPayload {
  invokerId: string;
  payload: unknown;
  eventId?: string;
  eventType?: string;
}

/** `type_mismatch: <issues>` when the event type declares a `payload_schema` the payload violates; null otherwise (or no such type). */
export async function eventPayloadMismatch(tx: Transaction<DB>, ws: string, eventType: string, payload: unknown): Promise<string | null> {
  const r = await sql<{ payload_schema: unknown }>`
    select payload_schema from public.event_types where workspace_id = ${ws}::uuid and key = ${eventType}`.execute(tx);
  const schema = r.rows[0]?.payload_schema;
  if (!isObject(schema) || Object.keys(schema).length === 0) return null;
  const res = validate(schema as never, payload ?? {});
  return res.ok ? null : issuesText(res.issues);
}

@Injectable()
export class Outbox {
  constructor(private readonly jobs: EngineJobsService) {}

  /**
   * Per plan one `events` row (`source 'emitter'`, `type` = the event type key or the target, `depth`, `root_run_id`), then its
   * jobs through `EngineJobsService.queue`, in the caller's transaction:
   * `event` → one `invoke` per enabled `event` invoker subscribed to `config.eventType` (`<event_id>:<invoker_id>`);
   * `invoker` → `config.invokerId` (`<event_id>:<invoker_id>`; a disabled or missing invoker dies when the job runs);
   * the others one job keyed `<event_id>:<target>`. An `event` payload that fails the event type's `payload_schema` still
   * writes the event; its jobs are inserted `dead` with `last_error` `type_mismatch: <issues>` (the transition commits).
   */
  async writeOutbox(tx: Transaction<DB>, run: OutboxRun, plans: EmitPlan[], chain: OutboxChain): Promise<void> {
    const ws = run.workspaceId;
    const parentCause = traceOf(tx)?.causedBy ?? null;
    for (const plan of plans) {
      setCausedBy(tx, parentCause); // a sibling emitter's event is not this one's parent
      // an `event` emitter without a usable `config.eventType` (publish validation should have refused it) still records its
      // event, typed as its target, and a dead invoke job says why (no `invalid_config` throw: the transition must commit)
      const configured = typeof plan.config.eventType === 'string' && plan.config.eventType !== '' ? plan.config.eventType : null;
      const eventType = plan.target === 'event' ? (configured ?? 'event') : plan.target;
      const ev = await sql<{ id: string }>`
        insert into public.events (workspace_id, source, type, emitter_id, run_id, root_run_id, depth, table_id, row_id, payload)
        values (${ws}::uuid, 'emitter', ${eventType}, ${plan.emitter.id}::uuid, ${run.id}::uuid, ${chain.rootRunId}::uuid, ${chain.depth},
                ${run.tableId}::uuid, ${run.rowId}::uuid, ${JSON.stringify(plan.payload ?? {})}::jsonb)
        returning id`.execute(tx);
      const eventId = ev.rows[0].id;
      // (tracing) the run raised the event; the jobs it queues below hang off the event
      await linkStep(tx, ws, { kind: 'event', id: eventId }, `emitter:${plan.emitter.id}`, { kind: 'run', id: run.id });
      setCausedBy(tx, { kind: 'event', id: eventId });
      const base = { workspaceId: ws, eventId, runId: run.id, rootRunId: chain.rootRunId, depth: chain.depth };
      const rowRef = run.tableId && run.rowId ? { tableId: run.tableId, rowId: run.rowId } : null;
      // the emitter's `retry.max` is the job's `max_attempts` (null: the default policy); for an `event`/`invoker` target it bounds the
      // retries of the invoke job (a signal waiting for its run, a start racing another), like a webhook's
      const maxAttempts = plan.emitter.retry ? { maxAttempts: Math.max(1, plan.emitter.retry.max) } : {};

      if (plan.target === 'event' && configured === null) {
        await this.jobs.queueDead(
          tx,
          { ...base, ...maxAttempts, kind: 'invoke', idempotencyKey: `${eventId}:event`, payload: { payload: plan.payload ?? {}, eventId } },
          { reason: 'permanent', lastError: `invalid_config: emitter ${plan.emitter.id} has no config.eventType` },
        );
        continue;
      }

      if (plan.target === 'event' || plan.target === 'invoker') {
        const invokerIds =
          plan.target === 'invoker'
            ? typeof plan.config.invokerId === 'string' && plan.config.invokerId !== ''
              ? [plan.config.invokerId]
              : []
            : await this.#subscribers(tx, ws, eventType);
        const mismatch = plan.target === 'event' ? await eventPayloadMismatch(tx, ws, eventType, plan.payload) : null;
        for (const invokerId of invokerIds) {
          const spec: JobSpec = {
            ...base,
            ...maxAttempts, // (Rev 8 S5) the emitter's `retry.max` bounds an invoke job's attempts too
            kind: 'invoke',
            idempotencyKey: `${eventId}:${invokerId}`,
            payload: { invokerId, payload: plan.payload ?? {}, eventId, eventType } satisfies InvokeJobPayload as unknown as Record<string, unknown>,
          };
          if (mismatch !== null) await this.jobs.queueDead(tx, spec, { reason: 'permanent', lastError: mismatch });
          else await this.jobs.queue(tx, spec);
        }
        continue;
      }

      const kind = TARGET_JOB[plan.target];
      const payload =
        plan.target === 'connector'
          ? ({
              actionId: plan.emitter.id,
              operation: String(plan.config.operation ?? ''),
              runId: run.id,
              rowRef,
              inputsSnapshot: plan.inputsSnapshot ?? {},
            } satisfies ConnectorJobPayload as unknown as Record<string, unknown>)
          : // Task 9's handlers read this: the emitter (`actionId`), its rendered config and the event payload
            { actionId: plan.emitter.id, eventId, runId: run.id, rowRef, config: plan.config, payload: plan.payload ?? {}, ...(plan.render ? { render: plan.render } : {}) };
      await this.jobs.queue(tx, { ...base, ...maxAttempts, kind, idempotencyKey: `${eventId}:${plan.target}`, payload });
    }
    setCausedBy(tx, parentCause);
  }

  /**
   * Enabled `event` invokers subscribed to `eventType`, oldest first. Invokers of an archived or never-published workflow are
   * skipped: their job could only die with `cannot_start`.
   */
  async #subscribers(tx: Transaction<DB>, ws: string, eventType: string): Promise<string[]> {
    const r = await sql<{ id: string }>`
      select i.id from public.invokers i
      join public.workflows w on w.workspace_id = i.workspace_id and w.id = i.workflow_id
      where i.workspace_id = ${ws}::uuid and i.kind = 'event' and i.enabled and i.config ->> 'eventType' = ${eventType}
        and w.archived_at is null and w.published_version_id is not null
      order by i.created_at, i.id`.execute(tx);
    return r.rows.map((x) => x.id);
  }
}

/**
 * `RUN_MOVE_HOOKS` entry, order 20 (02 Track D notes): after every move, plans the emitters of its firing order
 * (`state_exit` → `transition` → `state_enter` → `run_completed` | `run_failed`) over the run as the move left it, and writes them.
 */
@Injectable()
export class OutboxRunMoveHook implements RunMoveHook {
  readonly order = 20;

  readonly #rules: RuleEnvLoader | undefined;
  readonly #logger = new Logger(OutboxRunMoveHook.name);

  constructor(
    private readonly outbox: Outbox,
    private readonly catalog: TableCatalog,
    @Optional() resolver?: RuleResolver,
    @Optional() rules?: RulesService,
  ) {
    this.#rules = resolver && rules ? makeRuleEnvLoader(resolver, rules) : undefined;
  }

  async onMove(tx: Transaction<DB>, m: MoveSpec, r: MoveResult): Promise<void> {
    const ws = r.run.workspace_id;
    const rows = await tx.selectFrom('emitters').selectAll().where('workspace_id', '=', ws).where('version_id', '=', r.run.version_id).where('enabled', '=', true).execute();
    if (rows.length === 0) return;
    const emitters = rows.map(toEmitterRow);
    const hooks = fireOrder(m.from, m.transition, m.to).map((hook) => ({
      hook,
      at: hook === 'state_exit' ? { stateId: m.from?.id } : hook === 'state_enter' ? { stateId: m.to.id } : hook === 'transition' ? { transitionId: m.transition?.id } : {},
    }));
    if (!hooks.some((h) => candidates(emitters, h.hook, h.at as { stateId?: string; transitionId?: string }).length > 0)) return;

    const root = await this.#root(tx, m, r);
    const plans: EmitPlan[] = [];
    // the rules the emitter conditions call, as of today (nothing is read when none calls a rule)
    const conditions = emitters.map((e) => e.condition).filter((c) => c !== null && c !== undefined);
    const env = this.#rules && engineRuleRefs(conditions).length > 0 ? await this.#rules(tx, ws, conditions) : undefined;
    for (const h of hooks) plans.push(...planEmitters(emitters, h.hook, h.at as { stateId?: string; transitionId?: string }, root, env, (id) => this.#logger.warn(`emitter ${id}: its condition calls a rule that could not run; treated as false`)));
    if (plans.length === 0) return;
    const chain = chainFor({ id: r.run.id, depth: r.run.depth, rootRunId: r.run.root_run_id }, { depth: m.chain.depth, rootRunId: m.chain.rootRunId });
    await this.outbox.writeOutbox(tx, { workspaceId: ws, id: r.run.id, tableId: r.run.table_id, rowId: r.run.row_id }, plans, chain);
  }

  /** The root the emitters render over: the run after the move, its row (every column: the engine's own evaluation), the move's facts. */
  async #root(tx: Transaction<DB>, m: MoveSpec, r: MoveResult): Promise<EngineRoot> {
    const ws = r.run.workspace_id;
    const wf = await tx.selectFrom('workflows').select('key').where('workspace_id', '=', ws).where('id', '=', r.run.workflow_id).executeTakeFirstOrThrow();
    return buildRoot({
      run: {
        id: r.run.id,
        runNo: Number(r.run.run_no),
        workflowKey: wf.key,
        state: m.to.key,
        status: r.run.status as never,
        context: (r.run.context ?? {}) as Record<string, unknown>,
        depth: r.run.depth,
        correlationKey: r.run.correlation_key,
        startedBy: r.run.started_by,
        startedByRoles: r.run.started_by_roles,
        parentRunId: r.run.parent_run_id,
      },
      actor: { id: m.actor.userId, kind: m.actor.kind, roles: m.actor.roles, attributes: m.actor.attributes },
      row: await this.#row(tx, r),
      input: m.input,
      now: await txNow(tx),
      ...(m.transition ? { transition: { key: m.transition.key, name: m.transition.name } } : {}),
      ...(m.from ? { from: { key: m.from.key, name: m.from.name } } : {}),
      to: { key: m.to.key, name: m.to.name },
    });
  }

  async #row(tx: Transaction<DB>, r: MoveResult): Promise<Record<string, CellValue> | null> {
    if (!r.run.table_id || !r.run.row_id) return null;
    const table = await this.catalog.load(tx, r.run.table_id, { workspaceId: r.run.workspace_id });
    const rec = (await selectRowById(table, r.run.row_id).execute(tx)).rows[0];
    if (!rec) return null;
    const columns: Record<string, 'edit'> = {};
    for (const key of table.columnsByKey.keys()) columns[key] = 'edit';
    return toRowDTO(table, rec, { actions: [], columns } as unknown as EffectiveAccess).values;
  }
}

