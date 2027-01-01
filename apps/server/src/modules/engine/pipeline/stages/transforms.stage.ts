import type { FunctionTransform, MappingTarget, RowValuesInput, Transform } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { invalidDefinition, writableColumnKeys } from '../../graph-check';
import { assertTime, type PipelineContext, withinDeadline } from '../pipeline-context';
import { functionEnv } from './checks.stage';
import { assertRunVariables, setPath } from './input.stage';
import { isRuleTransform, runRuleTransform } from './rule-transform';
import { isObject } from '../../../../common/is-object';

/** A function's own `message` reaches users and the timeline: capped like a function check's. */
const MESSAGE_CAP = 500;


/**
 * Stage 4b: the transforms, in order (R24): a function transform runs as described here; a rule transform (Track R Task 56,
 * `rule-transform.ts`) runs its rule over inputs it maps and fails with 422 `rule_error` `{transform, errors}`; the output of
 * either is `transforms.<key>` for the effects. Per `Transform`: `FunctionsService.invoke(ctx, function,
 * {context: 'transform', env, runId, rowRef})` where `env` is what checks get: `row` (by reference), `run`, the input
 * (as `form`), `calls` (the pre-call outputs) and `readAs` (`transition.read_as`). Under `dryRun` no `function_results` row
 * is written (`audit: false`). A function failure is `422` with the function's own code (`function_error`,
 * `function_timeout`, `type_mismatch`).
 *
 * The output (an object) is mapped by `map` (output field → `{column}` or `{run: path}`) into `p.values.columns` /
 * `p.values.context`. A mapped output ALWAYS replaces what stage 2 put at the same target (and a mapped column or `{run: path}` target is cleared of the caller's
 * value even when the function returns none): a browser-supplied input field of the same name (or mapped to the same column)
 * never overrides a transform. A `{column}` target must be a writable column of
 * the bound table (the publish/stage-2 rule: `writableColumnKeys`, never a status, system, computed or unknown column), else
 * `422 invalid_definition` `unknown_column`, checked before anything is written. After the last transform the run context
 * is checked against `run_variables_schema` again. One step per transform (`key`); none records one `skipped` step.
 */
export async function transformsStage(p: PipelineContext): Promise<void> {
  const list = (p.transition.transforms ?? []) as Transform[];
  if (list.length === 0) {
    p.steps.push({ stage: 'transforms', status: 'skipped', durationMs: 0 });
    return;
  }
  const writable = p.table ? writableColumnKeys([...p.table.columnsByKey.values()]) : new Set<string>();
  // the columns are checked up front: a bad definition fails closed before any function runs
  for (const x of list) {
    for (const [field, target] of Object.entries(x.map ?? {})) {
      if ('column' in target && !writable.has(target.column)) {
        const t0 = Date.now();
        const err = invalidDefinition([{ level: 'error', code: 'unknown_column', message: `'${target.column}' is not a writable column of the bound table`, path: `transforms.${x.key}.map.${field}` }]);
        p.steps.push({ stage: 'transforms', key: x.key, status: 'failed', message: err.message, durationMs: Date.now() - t0 });
        throw err;
      }
    }
  }

  // a column a transform maps is the engine's: whatever the caller's input put there is dropped, even if the function
  // returns no value for it
  for (const x of list) {
    for (const target of Object.values(x.map ?? {})) {
      if ('column' in target) delete (p.values.columns as Record<string, unknown>)[target.column];
      else deletePath(p.values.context, target.run);
    }
  }

  for (const x of list) {
    const t0 = Date.now();
    try {
      assertTime(p, 'transforms');
      const output = isRuleTransform(x) ? await runRuleTransform(p, x) : await run(p, x);
      // `transforms.<key>.<field>` for the expressions of the effects (the whole output, mapped or not)
      p.transformOutputs = { ...(p.transformOutputs ?? {}), [x.key]: output };
      if (p.observe) p.observe.transforms = p.transformOutputs;
      apply(p, x, output);
      p.steps.push({ stage: 'transforms', key: x.key, status: 'passed', durationMs: Date.now() - t0 });
    } catch (err) {
      p.steps.push({ stage: 'transforms', key: x.key, status: 'failed', message: (err instanceof Error ? err.message : String(err)).slice(0, MESSAGE_CAP), durationMs: Date.now() - t0 });
      throw err;
    }
  }
  assertRunVariables(p);
}

/** Removes the value at a dotted run-context path (nothing when a segment is missing); the counterpart of `setPath`. */
function deletePath(root: Record<string, unknown>, path: string): void {
  const segs = path.replace(/^\$\./, '').replace(/^(run|context)\./, '').split('.').filter((s) => s !== '');
  let cur: unknown = root;
  for (const seg of segs.slice(0, -1)) {
    if (!isObject(cur) || !Object.hasOwn(cur, seg)) return;
    cur = cur[seg];
  }
  const last = segs.at(-1);
  if (last !== undefined && isObject(cur)) delete cur[last];
}

async function run(p: PipelineContext, x: FunctionTransform): Promise<Record<string, unknown>> {
  let res;
  try {
    // (Task 12c) the function's own limit is L's; the pipeline's deadline bounds the wait on top of it
    res = await withinDeadline(p, 'transforms', () =>
      p.services.functions.invoke(p.ctx, x.function, {
        context: 'transform',
        env: functionEnv(p),
        runId: p.run.id,
        // a dry run leaves no `function_results` audit row (it writes nothing)
        ...(p.request.dryRun === true ? { audit: false } : {}),
        ...(p.table && p.run.row_id ? { rowRef: { tableId: p.table.table.id, rowId: p.run.row_id } } : {}),
      }),
    );
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    if (err.code === 'pipeline_timeout') throw err;
    // the function's own timeout and type mismatch keep their codes
    if (err.code === 'function_timeout' || err.code === 'type_mismatch') throw err;
    // a hidden-column binding error would name the column: the caller may not see it
    if (err.code === 'hidden_column') throw new PlatformError('function_error', `Transform "${x.key}" could not run: a bound column is not available`);
    // every other refusal of FunctionsService.invoke (unpublished, unknown, forbidden, ...) is "the transform could not run"
    throw new PlatformError('function_error', `Transform "${x.key}" could not run: ${err.message}`.slice(0, MESSAGE_CAP), { transform: x.key });
  }
  if (!res.ok) {
    const e = res.error ?? { code: 'function_error' as const, message: 'the function failed' };
    throw new PlatformError(e.code, `Transform "${x.key}": ${e.message}`.slice(0, MESSAGE_CAP), { transform: x.key });
  }
  if (!isObject(res.output)) throw new PlatformError('type_mismatch', `Transform "${x.key}" must return an object`, { boundary: `transform:${x.key}`, issues: [{ path: '', expected: 'object', message: 'must return an object' }] });
  return res.output;
}

/** Writes the mapped output fields over `p.values` (an absent field writes nothing; a present `null` does). */
function apply(p: PipelineContext, x: Transform, output: Record<string, unknown>): void {
  const columns = p.values.columns as Record<string, unknown>;
  for (const [field, target] of Object.entries(x.map ?? {}) as [string, MappingTarget][]) {
    if (!Object.hasOwn(output, field) || output[field] === undefined) continue;
    if ('column' in target) Object.defineProperty(columns, target.column, { value: output[field], enumerable: true, writable: true, configurable: true });
    else setPath(p.values.context, target.run, output[field]);
  }
  p.values = { columns: columns as RowValuesInput, context: p.values.context };
}
