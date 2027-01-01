import { Injectable } from '@nestjs/common';
import type { TenantContext } from '../../../common/request-context';
import { PlatformError } from '../../../common/errors';
import { PipelineService } from '../pipeline/pipeline.service';

/** What the `invoke` handler asks the pipeline to fire for a signal (Task 8). */
export interface SignalFireRequest {
  runId: string;
  /** The invoker's configured `signal_transition_key`, already checked against the run's pinned version and current state. Never taken from the payload. */
  transitionKey: string;
  /** `renderMapping(input_mapping, {payload})`. */
  input: Record<string, unknown>;
  /**
   * The INBOUND chain: the invoke job's `depth` and root. `applyMove`'s outbox adds one (`chainFor`), so what the signal's
   * own emitters write is `max(run.depth, chain.depth) + 1` (the loop guard keeps counting across signals).
   */
  chain: { depth: number; rootRunId: string };
  /** The job that carries the signal: the pipeline commit records `jobs.result = {runId}` for it (Rev 7b F4, Task 12c), so a redelivery replays. */
  job: { id: string; idempotencyKey: string };
  /** The invoke job is on its last attempt: only then does a RETRYABLE failure apply the transition's `on_precheck_failure` (a permanent one applies at once). */
  finalAttempt?: boolean;
}

/**
 * The `invoke` handler's signal mode fires through `PipelineService.fire` with trigger `signal`.
 *
 * The pipeline, not the handler, is the last line of defence (non-user actors pass `transitionAccess` outright), so the rules are
 * the pipeline's, applied to the one key of the request:
 * - the key is the request's (the handler takes it from the invoker's `signal_transition_key`, never from the payload);
 *   `mayFire('signal')` lets through exactly that transition (`grantedKey`), and a non-user actor is required;
 * - it must exist in the run's pinned version (`404 not_found`, permanent for the job) and be available from the run's
 *   CURRENT state (`409 conflict`; `run_not_running` for a closed run): both retry the invoke job, which then waits for the state;
 * - `job` makes the commit lock the `jobs` row and re-check `result` (a recorded `runId` is "already fired": nothing moves),
 *   and the commit writes `jobs.result = {runId}` with the move (Rev 7b F4).
 * The signal's own stage failures (`checks_failed`, `precheck_failed`, `function_*`) leave the run where it is and apply the
 * transition's `on_precheck_failure` (`PipelineService.fire`), then fail the job.
 *
 * (Rev 8) The invoke job is `idempotent: true`, so the runner may deliver it again while a first delivery is still inside `fire`: the
 * commit re-checks `jobs.result` under the row lock, and the handler's own pre-check is only an optimisation.
 */
@Injectable()
export class SignalFireAdapter {
  constructor(private readonly pipeline: PipelineService) {}

  async fire(ctx: TenantContext, req: SignalFireRequest): Promise<{ runId: string }> {
    if (ctx.actor.kind === 'user') throw new PlatformError('internal', 'A signal is fired by the engine, not by a user identity');
    if (req.transitionKey === '') throw new PlatformError('internal', 'A signal names no transition');
    const r = await this.pipeline.fire(
      ctx,
      req.runId,
      req.transitionKey,
      { input: req.input, confirmWarnings: true },
      { trigger: 'signal', grantedKey: req.transitionKey, chain: req.chain, job: req.job, ...(req.finalAttempt !== undefined ? { finalAttempt: req.finalAttempt } : {}) },
    );
    return { runId: r.run.id };
  }
}
