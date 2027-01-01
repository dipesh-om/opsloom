import { Logger } from '@nestjs/common';
import { renderInputs } from '@wb/forms/logic';
import type { ExecuteResult, PreCall } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { isObject } from '../../../../common/is-object';
import type { TenantContext } from '../../../../common/request-context';
import { passesChecked, renderMapping } from '../../templates';
import { assertTime, type PipelineContext, pipelineTimeout, remainingMs } from '../pipeline-context';
import { checkRoot } from './checks.stage';

/** Stage 4 never waits longer than this for one call (`PreCallSchema.timeoutMs` max; H5: the pipeline has 20 s in all). */
export const MAX_PRECALL_MS = 10_000;
/** Slack over `timeoutMs` for the executor to answer `ok: false, error: timeout` itself; after it the stage gives up on its own. */
const GRACE_MS = 500;
const DEFAULT_PRECALL_MS = 10_000;
const logger = new Logger('PreCalls');
/** What an executor may refuse with that keeps its own code (they are not "the pre-call failed"). */
const PASSTHROUGH = new Set(['circuit_open', 'rate_limited', 'quota_exceeded', 'pipeline_timeout']);

/** `422 precheck_failed` `{key, message}`; `reason` (why the call failed) is for the step only, the caller sees what the contract freezes. */
class PreCallFailure extends PlatformError {
  constructor(
    key: string,
    message: string,
    readonly reason: string,
  ) {
    super('precheck_failed', message, { key, message });
  }
}
/** The pre-call's own `message` is what the user reads; `reason` is what the timeline shows. */
const failure = (pre: Pick<PreCall, 'key' | 'message'>, reason: string, message: string = pre.message): PreCallFailure => new PreCallFailure(pre.key, message, reason);

/**
 * Pre-calls run as the workflow's service identity (02 §3 + Q7: the same shape row-target and webhook handlers use, so the
 * circuit breaker and rate buckets treat them as the workflow's); the human actor stays on `run_history`.
 */
const serviceCtx = (ctx: TenantContext, workflowId: string): TenantContext => ({ workspaceId: ctx.workspaceId, requestId: ctx.requestId, actor: { kind: 'workflow', userId: null, workflowId, roles: [], attributes: {} } });

/** What an executor's own error text may never reach: steps and the 422 carry a fixed reason class, the raw text only goes to the server log. */
function logRaw(p: PipelineContext, pre: Pick<PreCall, 'key'>, what: string): void {
  logger.warn(`pre-call '${pre.key}' of run ${p.run.id}: ${what.slice(0, 300)}`);
}

const aborted = (p: PipelineContext): PlatformError => pipelineTimeout(p, 'pre_calls');

/**
 * One call, bounded by `budgetMs` (+ grace, unless the pipeline's deadline is what bounds it: then the abort signal answers at
 * the deadline) and by the pipeline's abort signal.
 */
async function callWithin(p: PipelineContext, run: () => Promise<ExecuteResult>, budgetMs: number, graceMs = GRACE_MS): Promise<ExecuteResult | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const guards: Promise<'timeout'>[] = [new Promise((resolve) => (timer = setTimeout(() => resolve('timeout'), budgetMs + graceMs)))];
    if (p.signal) {
      const signal = p.signal;
      guards.push(new Promise((_, reject) => signal.addEventListener('abort', (onAbort = () => reject(aborted(p))), { once: true })));
    }
    return await Promise.race([run(), ...guards]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) p.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Stage 4: the read-only pre-transition API checks, in order (R23). Per `PreCall`:
 * - the operation must exist and be `read_only`, checked here at run time whatever publish said (`422 precheck_failed`
 *   "operation is not read-only"); `requireReadOnly` goes to the executor too;
 * - `inputs` render over `{row, input, run, actor}` (the row with every column, like checks);
 * - reuse: a successful `pre_call` row of the same run, operation and rendered inputs younger than `maxAgeMinutes`
 *   (default 10) and not truncated answers instead of a new call (step message `reused`, that `callId`);
 * - else `execute` with `context: 'pre_call'`, `rowRef`, `runId` and `timeoutMs = min(timeoutMs, 10000)`;
 * - `pass` is evaluated over `{ok, status, body}`; a failed call, a timeout or a false `pass` is
 *   `422 precheck_failed` with details `{key, message}` (the pre-call's `message`);
 * - `calls[key]` = `map` (`$.path` values) over `{status, body}`.
 * One step per pre-call (`key`, `callId`); a transition without pre-calls records one `skipped` step.
 */
export async function preCallsStage(p: PipelineContext): Promise<void> {
  const pres = (p.transition.pre_calls ?? []) as PreCall[];
  if (pres.length === 0) {
    p.steps.push({ stage: 'pre_calls', status: 'skipped', durationMs: 0 });
    return;
  }
  const root = checkRoot(p);
  const template = { row: root.row, input: root.input, run: root.run, actor: root.actor };
  for (const pre of pres) {
    const t0 = Date.now();
    let callId: string | undefined;
    let note: string | undefined;
    try {
      if (p.signal?.aborted) throw aborted(p);
      assertTime(p, 'pre_calls');
      const op = await p.services.callLedger.operation(p.ctx, pre.operation);
      if (!op) throw failure(pre, `unknown operation '${pre.operation}'`, 'unknown operation');
      if (!op.readOnly) throw failure(pre, 'operation is not read-only', 'operation is not read-only');

      // `renderInputs` (the executor's own renderer): only `{{path}}` tokens; a literal such as "$.5 fee" stays text
      const inputs = (renderInputs(pre.inputs ?? {}, template) ?? {}) as Record<string, unknown>;
      const configured = Math.min(Number.isFinite(pre.timeoutMs) && pre.timeoutMs > 0 ? pre.timeoutMs : DEFAULT_PRECALL_MS, MAX_PRECALL_MS);
      // (Task 12c, H5) never longer than what is left of the pipeline's deadline; when that is what binds, running out is the
      // pipeline's timeout, not this call's
      const budget = Math.min(configured, Math.max(1, remainingMs(p)));
      const deadlineBound = budget < configured;
      const sctx = serviceCtx(p.ctx, p.version.workflow.id);
      let ok: boolean;
      let status: number | null;
      let body: unknown;
      let error: string | null = null;

      const reused = await p.services.callLedger.findReusable(sctx, { runId: p.run.id, operation: pre.operation, inputs, maxAgeMinutes: pre.maxAgeMinutes ?? 10 });
      if (reused) {
        ({ status, output: body } = reused);
        ok = true;
        callId = reused.callId;
        note = 'reused';
      } else {
        let res: ExecuteResult | 'timeout';
        try {
          res = await callWithin(
            p,
            () =>
              p.services.integrations.execute(sctx, {
                operation: pre.operation,
                inputs,
                context: 'pre_call',
                ...(p.table && p.run.row_id ? { rowRef: { tableId: p.table.table.id, rowId: p.run.row_id } } : {}),
                runId: p.run.id,
                timeoutMs: budget,
                requireReadOnly: true,
                ...(p.signal ? { signal: p.signal } : {}),
              }),
            budget,
            deadlineBound ? 0 : GRACE_MS,
          );
        } catch (err) {
          if (!(err instanceof PlatformError)) throw err;
          if (PASSTHROUGH.has(err.code)) throw err;
          // a refusal of the executor (bad request, forbidden, unknown operation): the pre-call did not pass
          logRaw(p, pre, `refused (${err.code}): ${err.message}`);
          if (isObject(err.details) && err.details.reason === 'connector_disabled') throw failure(pre, 'connector turned off', `${pre.message} (this connector is turned off)`);
          throw failure(pre, `refused (${err.code})`);
        }
        if (res === 'timeout') throw deadlineBound ? aborted(p) : failure(pre, 'timeout');
        ({ ok, status, output: body, error } = res);
        callId = res.call_id;
      }

      if (!ok) {
        if (deadlineBound && error !== null && /^timeout\b/i.test(error)) throw aborted(p);
        if (error) logRaw(p, pre, `call failed (status ${status ?? 'none'}): ${error}`);
        throw failure(pre, error !== null && /^timeout\b/i.test(error) ? 'timeout' : status !== null ? `upstream status ${status}` : 'the call failed');
      }
      let pass: boolean;
      try {
        const r = passesChecked(pre.pass, { ok, status, body }, p.ruleEnv);
        if (r.errored) throw new Error('the pass rule reported an evaluation error');
        pass = r.passed;
      } catch (err) {
        logRaw(p, pre, `pass rule error: ${err instanceof Error ? err.message : String(err)}`);
        throw failure(pre, 'the pass rule could not run');
      }
      if (!pass) throw failure(pre, 'pass rule false');
      // own property: a pre-call key like `__proto__` stays data
      Object.defineProperty(p.calls, pre.key, { value: renderMapping(pre.map ?? {}, { status, body }), enumerable: true, writable: true, configurable: true });
      // a dry run still makes the call (the checks after it need the answer). `readOnly` is what the operation DECLARES (the author
      // sets it, whatever the HTTP method): the step says so, it does not vouch for the upstream. Its ledger row is written as for a real run.
      if (p.request.dryRun === true) note = note ? `dry run: declared read-only call, ${note}` : 'dry run: declared read-only call';
      p.steps.push({ stage: 'pre_calls', key: pre.key, status: 'passed', ...(note ? { message: note } : {}), ...(callId ? { callId } : {}), durationMs: Date.now() - t0 });
    } catch (err) {
      // never the raw text of an unexpected error: it may come from an executor (the error itself is rethrown for the caller's handler)
      const why = err instanceof PreCallFailure ? err.reason : err instanceof PlatformError ? err.code : 'internal error';
      p.steps.push({ stage: 'pre_calls', key: pre.key, status: 'failed', message: why.slice(0, 500), ...(callId ? { callId } : {}), durationMs: Date.now() - t0 });
      throw err;
    }
  }
}
