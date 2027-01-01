import { Injectable, type OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isUuid } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { failureOf, permanent } from '../automation/handlers/support';
import { isReconcile, type PerformContext } from '../../jobs/three-phase';
import { type EngineJobContext, type EnginePrepared, registerEngineHandler, type ThreePhaseHandler } from '../jobs/engine-job-runner';
import type { JobRow } from '../jobs/engine-jobs.service';
import { PipelineService } from './pipeline.service';
import { isObject } from '../../../common/is-object';

/**
 * The `fire_transition` job (Task 12): payload `{runId, key, input, trigger}`, written by the pipeline itself (the
 * `on_precheck_failure.fireTransition` fallback, `trigger: 'fallback'`; Task 16's timers add `trigger: 'timer'`). It fires
 * `key` through `PipelineService.fire` as the system, and the key IS the grant (`grantedKey`): the payload was written
 * from the transition's own configuration, in the ledger, by the engine.
 *
 * THREE-PHASE (Task 13b, H1): `prepare` validates the payload in the job transaction, `perform` runs `PipelineService.fire`
 * with NO transaction open (a fallback's pre-calls may run long; the job transaction no longer idles behind them), `finish`
 * records `{runId, fired}` as the job's result. `fire` opens its own connections (`withWorker`) and, given `job`, locks this
 * job's `jobs` row in ITS commit transaction and writes `jobs.result = {runId}` with the move (Rev 7b F4): a redelivery after
 * that commit finds the result and replays instead of firing again. The job is `idempotent: true` for that reason, so an
 * in-flight redelivery is re-run, not reconciled.
 *
 * The payload also carries `lockVersion` (the run's, as the failed fire saw it): `fire` refuses a run that has moved since
 * (`expectedLockVersion`), and for `trigger: 'fallback'` it re-derives the grant (some transition of the run's version must
 * name `key` as its `on_precheck_failure.fireTransition`), so a forged or stale payload fires nothing.
 *
 * A run that has moved on (`conflict`: the key is no longer available; `run_not_running`) is a finished fallback, not a
 * failure. Anything else follows the same permanent/retryable split as the other engine jobs.
 */
interface FireRequest {
  workspaceId: string;
  runId: string;
  key: string;
  input: Record<string, unknown>;
  trigger: 'fallback' | 'timer';
  expectedLockVersion?: number;
  /** A fallback's origin, for the move's step and audit: the transition that failed and the failure's code (both optional; an emitter's `on_failure` names neither). */
  fallbackOf?: { failedTransition?: string; code?: string };
  job: { id: string; idempotencyKey: string };
  finalAttempt: boolean;
}
type FirePrepared = EnginePrepared & { request: FireRequest };

@Injectable()
export class FireTransitionHandler implements ThreePhaseHandler, OnModuleInit {
  constructor(private readonly pipeline: PipelineService) {}

  onModuleInit(): void {
    registerEngineHandler('fire_transition', this);
  }

  async prepare(_tx: Transaction<DB>, job: JobRow): Promise<FirePrepared> {
    const p = job.payload;
    if (typeof p.runId !== 'string' || !isUuid(p.runId)) throw permanent('The fire_transition job names no run.');
    if (typeof p.key !== 'string' || p.key === '') throw permanent('The fire_transition job names no transition.');
    if (p.trigger !== 'fallback' && p.trigger !== 'timer') throw permanent(`The fire_transition job has an unknown trigger "${String(p.trigger)}".`);
    // a fallback is only valid for the run as it was when the failure happened (`lockVersion`, written by `applyPrecheckFailure`):
    // a redelivery or a late delivery after the run moved is `409 conflict` (fired:false); a payload without it is malformed
    let expectedLockVersion: number | undefined;
    if (p.lockVersion !== undefined) {
      if (typeof p.lockVersion !== 'number' || !Number.isInteger(p.lockVersion)) throw permanent('The fire_transition job has an invalid lockVersion.');
      expectedLockVersion = p.lockVersion;
    } else if (p.trigger === 'fallback') throw permanent('The fire_transition fallback job carries no lockVersion.');
    const input = isObject(p.input) ? p.input : {};
    const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' && v.length <= 200 ? v : undefined);
    const failedTransition = text(p.failedTransition);
    const failureCode = text(p.failureCode);
    const fallbackOf = p.trigger === 'fallback' ? { ...(failedTransition ? { failedTransition } : {}), ...(failureCode ? { code: failureCode } : {}) } : undefined;
    return {
      idempotencyKey: job.idempotencyKey,
      requestHash: createHash('sha256').update(JSON.stringify({ runId: p.runId, key: p.key, input, trigger: p.trigger, lockVersion: expectedLockVersion ?? null })).digest('hex'),
      idempotent: true,
      request: {
        workspaceId: job.workspaceId,
        runId: p.runId,
        key: p.key,
        input,
        trigger: p.trigger,
        ...(expectedLockVersion !== undefined ? { expectedLockVersion } : {}),
        ...(fallbackOf ? { fallbackOf } : {}),
        job: { id: job.id, idempotencyKey: job.idempotencyKey },
        finalAttempt: job.attempts + 1 >= job.maxAttempts,
      },
    };
  }

  /** NO transaction open: the fire commits on its own connections. */
  async perform(prepared: FirePrepared, pctx: PerformContext): Promise<Record<string, unknown>> {
    const r = prepared.request;
    const ctx: TenantContext = { workspaceId: r.workspaceId, requestId: pctx.requestId, actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
    try {
      const out = await this.pipeline.fire(ctx, r.runId, r.key, { input: r.input, confirmWarnings: true }, {
        trigger: r.trigger,
        grantedKey: r.key,
        job: r.job,
        ...(r.expectedLockVersion !== undefined ? { expectedLockVersion: r.expectedLockVersion } : {}),
        ...(r.fallbackOf ? { fallbackOf: r.fallbackOf } : {}),
        finalAttempt: r.finalAttempt,
      });
      return { runId: r.runId, fired: out.committed === true };
    } catch (err) {
      if (err instanceof PlatformError && (err.code === 'conflict' || err.code === 'run_not_running')) return { runId: r.runId, fired: false, skipped: err.code };
      throw failureOf(err);
    }
  }

  async finish(_tx: Transaction<DB>, _job: JobRow, performed: unknown, _ctx: EngineJobContext): Promise<Record<string, unknown>> {
    // an idempotent kind is never reconciled; be explicit if the runner ever hands one over
    if (isReconcile(performed)) return { reconciled: true };
    return isObject(performed) ? performed : {};
  }
}
