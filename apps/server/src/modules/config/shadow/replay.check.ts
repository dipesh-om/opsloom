import { isDeepStrictEqual } from 'node:util';
import { buildRefGraph, type Change, type PackageModel } from '@wb/config-format';
import type { CheckFinding, PreCall, Transform, Verdict } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { evaluateSample, type SampleEvaluation } from '../../engine/engine.service';
import { shapeAnswer } from '../../engine/engine.service';
import { isRuleTransform } from '../../engine/engine.service';
import type { TransitionRow } from '../../engine/engine.service';
import { engineRuleRefs, transitionExprs, type EngineRuleEnv } from '../../engine/engine.service';
import { todayIn } from '../../rules/dto';
import { calleesOf } from '../../rules/rule-resolver';
import type { CheckInput, PlanCheck } from '../plan/checks';
import { REPLAY_MAX, replayLimit, replaySource, type ReplayCase } from './replay-source';
import { boundedBy, shadowBudget, withStatementTimeout } from './shadow-budget';
import { overlaySource, ruleOverlay } from './shadow-rules';
import { shadowSnapshot, type ShadowGraph } from './shadow-graph';

/** At most this many record keys per finding (the same cap as the data checks). */
const KEYS = 20;

const find = (verdict: Verdict, objectId: string, code: string, message: string, count?: number, recordKeys?: string[]): CheckFinding => ({
  check: 'replay',
  verdict,
  objectId,
  code,
  message,
  ...(count !== undefined ? { count } : {}),
  ...(recordKeys !== undefined && recordKeys.length > 0 ? { recordKeys: recordKeys.slice(0, KEYS) } : {}),
});

type Outcome =
  | { kind: 'same' }
  /** the stages that ran matched what happened, but a check or transform of the transition was not run by a replay (a function): not `same` */
  | { kind: 'partial' }
  | { kind: 'changed'; stage: string }
  | { kind: 'error'; code: string }
  | { kind: 'skipped_write_call' }
  | { kind: 'skipped_no_row' }
  | { kind: 'skipped_row_history' };

/**
 * The workflows a plan replays: each one it adds or changes, and each one that uses (through a rule that uses it, too) a function, a rule or a form it changes.
 * Keys of the desired package only: a removed workflow has nothing to replay on.
 */
export function workflowsToReplay(desired: PackageModel, changes: readonly Change[]): string[] {
  const out = new Set<string>();
  for (const c of changes) if (c.kind === 'workflow' && c.op !== 'remove' && desired.workflows[c.key]) out.add(c.key);
  const graph = buildRefGraph(desired);
  const seen = new Set<string>();
  const queue = changes.filter((c) => (c.kind === 'function' || c.kind === 'rule' || c.kind === 'form') && c.op !== 'add').map((c) => c.id);
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const user of graph.usedBy(id)) {
      if (user.startsWith('workflow:')) {
        const key = user.slice('workflow:'.length);
        if (desired.workflows[key]) out.add(key);
      } else if (/^(rule|function|form):/.test(user)) queue.push(user);
    }
  }
  // a rule called inside an expression (a check, a pre-call pass, an effect) is not an edge of the reference graph: the expressions are read for `{rule: [key, ...]}` calls
  const ruleKeys = new Set(changes.filter((c) => c.kind === 'rule' && c.op !== 'remove').map((c) => c.key));
  for (let grew = ruleKeys.size > 0; grew; ) {
    grew = false;
    for (const [k, r] of Object.entries(desired.rules)) {
      if (!ruleKeys.has(k) && calleesOf(r.rule.body).some((x) => ruleKeys.has(x.key))) {
        ruleKeys.add(k);
        grew = true;
      }
    }
  }
  if (ruleKeys.size > 0) {
    for (const [key, b] of Object.entries(desired.workflows)) {
      if (calleesOf([b.workflow.version, b.workflow.bindings, b.transitions]).some((x) => ruleKeys.has(x.key))) out.add(key);
    }
  }
  return [...out].sort();
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : null);
/** Equal values: numbers by value (a number and its text are the same, within rounding), everything else deeply. */
function sameValue(a: unknown, b: unknown): boolean {
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  const x = num(a);
  const y = num(b);
  if (x !== null && y !== null) return Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
  return isDeepStrictEqual(a, b);
}

/** A pre-call is a write when its operation is not declared read-only in the desired package (an operation the package does not hold counts as a write). */
export function writesBeforeCommit(desired: PackageModel, pre: readonly PreCall[]): boolean {
  return pre.some((p) => {
    const dot = p.operation.indexOf('.');
    const op = dot < 0 ? undefined : desired.connectors[p.operation.slice(0, dot)]?.operations[p.operation.slice(dot + 1)];
    return op?.readOnly !== true;
  });
}

/** What a replayed move differs in, or undefined when it matches what happened. Stage names and the keys of config only: never a value. */
function compare(c: ReplayCase, ev: SampleEvaluation, t: TransitionRow, toState: string): string | undefined {
  const failed = ev.stages.find((s) => s.actual === 'failed');
  if (failed) return failed.stage;
  if (c.observed.toState !== null && c.observed.toState !== toState) return 'state';
  for (const x of (t.transforms ?? []) as Transform[]) {
    if (!isRuleTransform(x)) continue;
    for (const target of Object.values(x.map)) {
      if ('column' in target) {
        const want = Object.hasOwn(c.observed.columns, target.column) ? c.observed.columns[target.column] : c.rowSnapshot?.[target.column];
        if (!sameValue(ev.values.columns[target.column], want)) return 'values';
      } else if (Object.hasOwn(c.observed.context, target.run) && !sameValue(ev.values.context[target.run], c.observed.context[target.run])) return 'values';
    }
  }
  return undefined;
}

export const replayCheck: PlanCheck = {
  name: 'replay',
  async run(i: CheckInput): Promise<CheckFinding[]> {
    const keys = workflowsToReplay(i.desired, i.changes);
    if (keys.length === 0) return [];
    const n = replayLimit(i.replay);
    const overlay = ruleOverlay(i.desired, i.changes);
    const deadlineAt = Date.now() + boundedBy(i, shadowBudget.replayMs);
    return i.reader((tx) => withStatementTimeout(tx, boundedBy(i, shadowBudget.readMs), () => replay(i, tx, keys, n, overlay, deadlineAt)));
  },
};

async function replay(i: CheckInput, tx: Parameters<Parameters<CheckInput['reader']>[0]>[0], keys: string[], n: number, overlay: ReturnType<typeof ruleOverlay>, deadlineAt: number): Promise<CheckFinding[]> {
  const ws = i.ctx.workspaceId;
  const out: CheckFinding[] = [];
  if (i.replay !== undefined && Number.isFinite(i.replay) && i.replay > REPLAY_MAX) out.push(find('safe', 'package', 'replay_capped', `--replay ${REPLAY_MAX + 1} or more was lowered to the maximum of ${REPLAY_MAX} moves per workflow`));
  const tz = (await sql<{ tz: string | null }>`select settings ->> 'timezone' tz from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.tz ?? null;
  const ids = async (table: 'forms' | 'functions' | 'data_tables'): Promise<Map<string, string>> =>
    new Map((await sql<{ key: string; id: string }>`select key, id from ${sql.table(`public.${table}`)} where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((r) => [r.key, r.id]));
  const lookups = { formIds: await ids('forms'), functions: await ids('functions'), tables: await ids('data_tables') };
  const live = new Map((await sql<{ key: string; id: string }>`select key, id from public.workflows where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((r) => [r.key, r.id]));
  const renamedFrom = new Map(i.changes.filter((c) => c.kind === 'workflow' && c.op === 'rename' && c.fromKey !== undefined).map((c) => [c.key, c.fromKey!]));

  for (const key of keys) {
    const objectId = `workflow:${key}`;
    const workflowId = live.get(renamedFrom.get(key) ?? key);
    // a workflow the workspace does not hold yet has no history to replay
    if (workflowId === undefined) continue;
    const graph: ShadowGraph | undefined = shadowSnapshot(i.desired, key, lookups);
    if (!graph) {
      out.push(find('blocks', objectId, 'could_not_check', 'The replay could not run: the package holds no readable graph for this workflow'));
      continue;
    }
    // the budget is spent: this workflow is not read at all, and says so (a workflow nobody judged must not look like one with no history)
    if (Date.now() > deadlineAt) {
      out.push(notJudged(objectId, null));
      continue;
    }
    const source = await replaySource(tx, ws, workflowId, n, { deadlineAt, readMs: boundedBy(i, shadowBudget.readMs) });
    let reached = 0;
    const outcomes: { c: ReplayCase; o: Outcome }[] = [];
    const envs = new Map<string, EngineRuleEnv | undefined>();
    const write = new Map<string, boolean>();
    for (const c of source.cases) {
      if (Date.now() > deadlineAt) break;
      reached++;
      const t = graph.transitions.get(c.transitionKey);
      if (!t) {
        outcomes.push({ c, o: { kind: 'changed', stage: 'removed' } });
        continue;
      }
      if (c.rowMissing) {
        outcomes.push({ c, o: { kind: 'skipped_no_row' } });
        continue;
      }
      if (c.rowIncomplete) {
        outcomes.push({ c, o: { kind: 'skipped_row_history' } });
        continue;
      }
      if (!write.has(t.key)) write.set(t.key, writesBeforeCommit(i.desired, (t.pre_calls ?? []) as PreCall[]));
      // a write before the commit is never run, and the recorded answer of one is not what the new graph would see: the whole case is left out
      if (write.get(t.key)) {
        outcomes.push({ c, o: { kind: 'skipped_write_call' } });
        continue;
      }
      try {
        const asOf = todayIn(tz, new Date(c.at));
        const envKey = `${t.key}|${asOf}`;
        if (!envs.has(envKey)) {
          const refs = engineRuleRefs(transitionExprs(t));
          envs.set(
            envKey,
            refs.length === 0 && overlay.size === 0
              ? undefined
              : { rules: await overlaySource(tx, ws, overlay, refs, asOf), asOf, tz, sourceAt: (r, d) => overlaySource(tx, ws, overlay, r, d) },
          );
        }
        const recorded: Record<string, unknown> = {};
        for (const p of (t.pre_calls ?? []) as PreCall[]) {
          const got = c.recordedCalls[p.key];
          const shaped = got ? shapeAnswer(p.map ?? {}, got) : null;
          if (shaped !== null) recorded[p.key] = shaped;
        }
        const env = envs.get(envKey);
        const ev = await evaluateSample({
          workspaceId: ws,
          version: graph.version,
          transition: t as TransitionRow,
          rowSnapshot: c.rowSnapshot,
          input: c.input,
          // the move is judged as the owner of the workspace: what the replay asks is what the graph does, not who was allowed (the attributes are the recorded person's)
          actor: { ...(c.actor.id ? { id: c.actor.id } : {}), roles: ['owner'], attributes: c.actor.attributes },
          recordedCalls: recorded,
          ...(env ? { ruleEnv: env } : {}),
        });
        const toState = graph.version.transitions.find((x) => x.key === t.key)?.toStateKey ?? '';
        // a stage that could not be evaluated is an error (blocks); a stage that answered otherwise is a change (warns)
        if (ev.errors.length > 0) {
          outcomes.push({ c, o: { kind: 'error', code: [...new Set(ev.errors.map((e) => e.code))].sort().join('+') } });
          continue;
        }
        const diff = compare(c, ev, t as TransitionRow, toState);
        // a function check or transform is not run by a replay (and a check that reads a call nobody recorded is not either): what matched was judged in part
        const unrun = ev.stages.some((x) => (x.stage === 'checks' || x.stage === 'transforms') && x.keys.some((k) => k.startsWith('skipped:')));
        outcomes.push({ c, o: diff !== undefined ? { kind: 'changed', stage: diff } : unrun ? { kind: 'partial' } : { kind: 'same' } });
      } catch (err) {
        // the code only: the message of an error can quote a value of the row
        outcomes.push({ c, o: { kind: 'error', code: err instanceof PlatformError ? err.code : 'internal' } });
      }
    }
    out.push(...summarize(objectId, outcomes));
    // cases the history held that were not judged (the time ran out while reading or while evaluating)
    if (reached < source.planned) out.push(notJudged(objectId, source.planned - reached));
  }
  return out;
}

/** A workflow, or the rest of one, that the time limit kept from being judged: never `safe`, whatever the cases that were judged say. */
const notJudged = (objectId: string, count: number | null): CheckFinding =>
  find('warns', objectId, 'replay_not_judged', count === null ? 'The replay reached its time limit before this workflow was read: none of its moves were judged' : `${count} moves were not judged: the replay reached its time limit`, count ?? undefined);

const assertNever = (x: never): never => {
  throw new Error(`unhandled replay outcome: ${JSON.stringify(x)}`);
};

function summarize(objectId: string, rows: { c: ReplayCase; o: Outcome }[]): CheckFinding[] {
  const out: CheckFinding[] = [];
  const same: ReplayCase[] = [];
  const partial: ReplayCase[] = [];
  const changed: { c: ReplayCase; stage: string }[] = [];
  const errors: { c: ReplayCase; code: string }[] = [];
  let writeCall = 0;
  let noHistory = 0;
  let noRow = 0;
  for (const { c, o } of rows) {
    switch (o.kind) {
      case 'same':
        same.push(c);
        break;
      case 'partial':
        partial.push(c);
        break;
      case 'changed':
        changed.push({ c, stage: o.stage });
        break;
      case 'error':
        errors.push({ c, code: o.code });
        break;
      case 'skipped_write_call':
        writeCall++;
        break;
      case 'skipped_no_row':
        noRow++;
        break;
      case 'skipped_row_history':
        noHistory++;
        break;
      default:
        return assertNever(o);
    }
  }
  if (same.length > 0) out.push(find('safe', objectId, 'replay_same', `${same.length} of ${rows.length} replayed moves end as they did`, same.length));
  if (partial.length > 0) out.push(find('warns', objectId, 'replay_partial', `${partial.length} of ${rows.length} replayed moves were judged in part only: a function check or transform of the transition (or a check on a call nobody recorded) is not run by a replay`, partial.length, partial.map((r) => r.recordKey)));
  if (changed.length > 0) {
    const stages = new Map<string, number>();
    for (const r of changed) stages.set(r.stage, (stages.get(r.stage) ?? 0) + 1);
    const by = [...stages.entries()].sort().map(([s, k]) => `${s} ${k}`).join(', ');
    out.push(find('warns', objectId, 'replay_changed', `${changed.length} of ${rows.length} replayed moves would end differently (${by})`, changed.length, changed.map((r) => r.c.recordKey)));
  }
  if (errors.length > 0) {
    const codes = [...new Set(errors.map((r) => r.code))].sort().join(', ');
    out.push(find('blocks', objectId, 'replay_errors', `${errors.length} of ${rows.length} replayed moves could not be judged on the new graph (${codes})`, errors.length, errors.map((r) => r.c.recordKey)));
  }
  // a move that was not replayed was not judged: never `safe`
  if (writeCall > 0) out.push(find('warns', objectId, 'replay_skipped_write_call', `${writeCall} moves were not replayed: the transition calls an operation that is not declared read-only before the commit, and a replay never calls out`, writeCall));
  if (noHistory > 0) out.push(find('warns', objectId, 'replay_skipped_row_history', `${noHistory} moves were not replayed: the record they moved changed too often afterwards to be rebuilt as it was`, noHistory));
  if (noRow > 0) out.push(find('warns', objectId, 'replay_skipped_no_row', `${noRow} moves were not replayed: the record they moved can no longer be read`, noRow));
  return out;
}
