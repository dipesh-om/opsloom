import { executeFunction, type FunctionHost } from '@wb/functions';
import type { CheckFinding, Verdict } from '@wb/types';
import type { CheckInput, PlanCheck } from '../plan/checks';
import { shadowBudget } from './shadow-budget';
import { functionHost } from './shadow-runtime';

/** The most inputs one function is run on. */
export const RERUN_INPUTS = 50;

const find = (verdict: Verdict, objectId: string, code: string, message: string, count?: number): CheckFinding => ({ check: 'functions_rerun', verdict, objectId, code, message, ...(count !== undefined ? { count } : {}) });

interface FnBundle {
  meta: { inputSchema: unknown; outputSchema: unknown };
  code: string;
  tests?: { tests?: { input?: unknown }[] };
}

const inputsOf = (b: FnBundle | undefined): unknown[] => (b?.tests?.tests ?? []).map((t) => t.input ?? {});

/** Same value, whatever the key order of its objects. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
}

/**
 * Each function a plan changes, run again on the inputs its tests hold (the engine does not record what a function was called with, so the tests of the
 * current and the desired bundle are the inputs there are), once with the code in force and once with the code the package holds. The findings are counts:
 * same, changed, and inputs the new code fails on. No input, output or error message is in a finding (a function's own message can quote its input).
 */
export const functionsRerunCheck: PlanCheck = {
  name: 'functions_rerun',
  async run(i: CheckInput): Promise<CheckFinding[]> {
    const changed = i.changes.filter((c) => c.kind === 'function' && c.op === 'change');
    if (changed.length === 0) return [];
    const host: FunctionHost | null = functionHost();
    const out: CheckFinding[] = [];
    const now = new Date().toISOString();
    // the runs queue on the pool every function call of the server uses: the plan as a whole gets one budget
    const deadline = Date.now() + shadowBudget.rerunMs;
    for (const c of changed) {
      const was = (i.current.functions as Record<string, FnBundle | undefined>)[c.key];
      const will = (i.desired.functions as Record<string, FnBundle | undefined>)[c.key];
      // a function the plan changes that one side does not hold cannot be compared: never skipped in silence
      if (!was || !will) {
        out.push(find('blocks', c.id, 'could_not_check', 'The function could not be run again: the current package or the desired one holds no code for it'));
        continue;
      }
      if (!host) {
        out.push(find('blocks', c.id, 'could_not_check', 'The function sandbox is not available: the function could not be run again'));
        continue;
      }
      const seen = new Set<string>();
      const inputs: unknown[] = [];
      for (const x of [...inputsOf(will), ...inputsOf(was)]) {
        const k = canon(x);
        if (!seen.has(k) && inputs.length < RERUN_INPUTS) {
          seen.add(k);
          inputs.push(x);
        }
      }
      if (inputs.length === 0) {
        out.push(find('warns', c.id, 'function_rerun_no_inputs', 'The function holds no test to take an input from: it was not run again, so its change was not judged'));
        continue;
      }
      let same = 0;
      let differ = 0;
      let errors = 0;
      let bothFail = 0;
      let ran = 0;
      for (const input of inputs) {
        if (Date.now() > deadline) break;
        ran++;
        const run = (f: FnBundle) => executeFunction({ functionKey: c.key, code: f.code, input, inputSchema: f.meta.inputSchema as never, outputSchema: f.meta.outputSchema as never, now }, host);
        const a = await run(was);
        const b = await run(will);
        if (!b.ok) {
          // an input the old code failed on too is not the change's doing
          if (a.ok) errors++;
          else bothFail++;
        } else if (!a.ok || canon(a.output) !== canon(b.output)) differ++;
        else same++;
      }
      // the time ran out: nothing ran is a block (fail closed); a part is a warning, with the counts of what did run below
      if (ran < inputs.length) {
        if (ran === 0) {
          out.push(find('blocks', c.id, 'could_not_check', `The time limit was reached before the function was run: ${inputs.length} inputs were not run`, inputs.length));
          continue;
        }
        out.push(find('warns', c.id, 'function_rerun_partial', `The time limit was reached: ${inputs.length - ran} of ${inputs.length} inputs were not run`, inputs.length - ran));
      }
      if (errors > 0) out.push(find('blocks', c.id, 'function_rerun_errors', `The new code fails on ${errors} of ${inputs.length} inputs the current code runs`, errors));
      if (differ > 0) out.push(find('warns', c.id, 'function_rerun_changed', `The new code returns another result for ${differ} of ${inputs.length} inputs`, differ));
      if (same > 0) out.push(find('safe', c.id, 'function_rerun_same', `The new code returns the same result for ${same} of ${inputs.length} inputs`, same));
      if (bothFail > 0) out.push(find('safe', c.id, 'function_rerun_failing_before', `${bothFail} inputs fail with the current code too`, bothFail));
    }
    return out;
  },
};
