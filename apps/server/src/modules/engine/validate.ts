import { randomUUID } from 'node:crypto';
import { renderText, unknownScopeOps, TEMPLATE_TOKEN } from '@wb/forms/logic';
import { renderMapping } from './templates';
import { buildRoot, defaultPayload, type EngineRoot } from './roots';
import { maskedIn } from './export-mask';
import { unknownLogicOpsV2 as unknownLogicOps } from '../../common/logic/legacy';
import { type ColumnDTO, type CommitEffect, isUuid, isWriteTarget, type NamedCheck, type Problem, type TransitionDTO, type TypeSchema, TypeSchemaSchema } from '@wb/types';
import { PlatformError } from '../../common/errors';
import { findRuleCall, RULE_IN_ACCESS_MESSAGE, scopeRefs } from '../access/scope/refs';
import { HUB_SCOPE_MESSAGE, hubScopeBadOps } from '../access/scope/hub-scope';
import { BlockedRequestError, checkUrl, type GuardOptions } from '../../common/http/ssrf';
import { effectExprs } from './effect-exprs';
import { checkEmitterPayload, type CheckEnv, checkPreCallInputs, checkPreCallMap, checkPreCallPass, checkTransitionMappings, checkWriteBack, writableColumnKeys } from './graph-check';
import { policyRoleProblems, policyTargetProblems } from './failure-policy';
import type { GraphSnapshot } from './graph.repo';
import { effectsProblems, type EffectsEnv } from './pipeline/effects/effects-validate';
import { startCheckProblems } from './pipeline/start-checks';
import { stateLockReadProblems, stateLockWriteBackProblems } from '../access/state-lock-reads';

/** The largest pre-call timeout a definition may declare (`PreCallSchema.timeoutMs` max). */
const MAX_PRECALL_TIMEOUT_MS = 10_000;

/**
 * What `validateGraph` needs besides the graph itself; `ValidateService` loads it. Everything that needs the database is
 * precomputed here so the check stays pure: `functionProblems` (from `FunctionsService.checkRef`) and `formProblems`
 * (a form without a published version) are appended to the report unchanged.
 */
export interface ValidateEnv {
  /** Keys of `workspace_roles`. */
  roles: Set<string>;
  /** Keys of `workspace_attributes`. */
  attributes: Set<string>;
  /** `<connector>.<operation>` → its facts. */
  operations: Map<string, { readOnly: boolean; inputSchema: TypeSchema | null; outputSchema: TypeSchema | null }>;
  /** Event type key → payload schema (null when none is declared). */
  eventTypes: Map<string, TypeSchema | null>;
  /** Live columns of the bound table; null for a standalone workflow. */
  tableColumns: ColumnDTO[] | null;
  /** `signal_transition_key` of the workflow's signal invokers. */
  signalKeys: string[];
  /** Workflow keys of an emitter cycle that leads back to this workflow (`po, vendor, po`); null when there is none. */
  loopPath: string[] | null;
  /** State keys the bound status column still holds in rows but the graph no longer has → row count. */
  heldStateKeys: Map<string, number>;
  /** State keys of the workflow's published version; null when it has none (drift of a draft's workflow is measured against it). */
  publishedStateKeys: string[] | null;
  /** Live tables of the workspace that an enabled `create_row`/`update_row` emitter names, by table key → all live columns (system ones included). A key that is absent names no live table. */
  tables: Map<string, ColumnDTO[]>;
  /** The SSRF guard's options (`guardOptionsFromEnv`): a webhook url is checked statically (scheme, literal host), never resolved. */
  guard: GuardOptions;
  /** (Task 12b) The tables and bound published workflows the graph's in-commit effects reach; absent = none loaded (no effect table resolves). */
  effects?: EffectsEnv;
  /** (Task 56) Rule transforms checked against the rules they run (`transformProblems`); absent = none loaded. */
  ruleProblems?: Problem[];
  functionProblems: Problem[];
  formProblems: Problem[];
  /** Keys of the bound table's live columns the saver cannot read (hidden or masked for them). Absent = not computed (no bound table). */
  unreadableColumns?: ReadonlySet<string>;
  /** The columns each state hides by a `hidden` state lock (the locked ones and the calculated ones reading them), by state key. Absent = not computed. */
  hiddenByState?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Per state key, the columns other workflows on the same table hide there. */
  hiddenElsewhere?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Columns a state lock hides in some state, on the table(s) a row invoker of this workflow watches (other than the bound one): a row-triggered run keeps the trigger row in `run.context.row`. */
  triggerHidden?: ReadonlySet<string>;
  /** The saver has no `manage` grant on the bound table: a connector write-back whose `config.inputs` send a state-hidden column is then an error (H-2026-12-16-EMITTER-REFUSE), not a warning. Absent = a manager (or not computed): warning only. */
  saverCannotManage?: boolean;
  /** The columns of `triggerHidden` that belong to a trigger table the saver has no `manage` grant on (per table, as wb#934 judges an invoker's source table): a write-back that sends one is an error. Absent = none. */
  triggerHiddenUnmanaged?: ReadonlySet<string>;
  /** The key of the bound-table column the workflow's `correlation_path` reads (`row.<key>`): the run's `correlationKey` is that cell, so a template that prints it prints the cell. Absent = none. */
  correlationColumn?: string;
  /**
   * (SP-CB-06) For the hub scopes: the bound table's columns that some role other than owner/admin can edit (`editable`), and the columns each state of the workflow
   * locks to read or hidden (`locked`, by state key). A column a hub scope reads must not be editable by those roles in the state the transition leaves, or an
   * actor could change the row to match their hub, fire, and change it back. Absent = not computed.
   */
  hubScopeColumns?: { editable: ReadonlySet<string>; manageEditable?: ReadonlySet<string>; locked: ReadonlyMap<string, ReadonlySet<string>> };
}

/** Fields every row root holds besides its columns (`baseRow` of the access module). */
const ROW_BASE_FIELDS: ReadonlySet<string> = new Set(['id', 'created_by', 'assignees', '_status']);

const err = (code: string, message: string, path?: string): Problem => ({ level: 'error', code, message, ...(path !== undefined ? { path } : {}) });
const warn = (code: string, message: string, path?: string): Problem => ({ level: 'warning', code, message, ...(path !== undefined ? { path } : {}) });

// -------------------------------------------------------------------------------------------------- JsonLogic

const ATTRIBUTE_PREFIX = 'actor.attributes.';

/** Every `var` path of a JsonLogic rule (`{var: 'a.b'}` and `{var: ['a.b', default]}`). */
function varPaths(rule: unknown, out: string[] = []): string[] {
  if (Array.isArray(rule)) {
    for (const r of rule) varPaths(r, out);
  } else if (rule !== null && typeof rule === 'object') {
    for (const [k, v] of Object.entries(rule)) {
      if (k === 'var') {
        const p = Array.isArray(v) ? v[0] : v;
        if (typeof p === 'string') out.push(p);
      }
      varPaths(v, out);
    }
  }
  return out;
}

/** Unknown operators and unknown `actor.attributes.*` of one rule. */
function checkRule(rule: unknown, path: string, env: ValidateEnv, out: Problem[], scope = false): void {
  if (rule === undefined || rule === null) return;
  const ops = scope ? unknownScopeOps(rule) : unknownLogicOps(rule);
  if (ops.length > 0) out.push(err('unknown_logic_op', `Unknown JSONLogic operator${ops.length > 1 ? 's' : ''}: ${ops.join(', ')}`, path));
  for (const attr of new Set(varPaths(rule).filter((p) => p.startsWith(ATTRIBUTE_PREFIX)).map((p) => p.slice(ATTRIBUTE_PREFIX.length).split('.')[0]))) {
    if (!env.attributes.has(attr)) out.push(err('unknown_attribute', `Unknown actor attribute '${attr}'`, path));
  }
}

/**
 * Every expression of an effect (`effectExprs`: its condition, `{expr}` values and fired inputs, a ledger_post's slots, and a
 * for_each's inner effect) is checked like any rule: known operators and attributes. The effect's own condition reports at the
 * effect's path, as it always has; every other expression at its own.
 */
function checkEffectExprs(eff: CommitEffect, path: string, env: ValidateEnv, out: Problem[]): void {
  for (const x of effectExprs(eff)) checkRule(x.expr, x.path === 'condition' ? path : `${path}.${x.path}`, env, out);
}

/** A rule transform's input sources (Track R Task 56): their expressions are checked like any rule; a source that reads a linked row is not supported yet. */
function checkRuleTransform(x: Extract<GraphSnapshot['transitions'][number]['transforms'][number], { rule: string }>, path: string, env: ValidateEnv, out: Problem[]): void {
  for (const [name, src] of Object.entries(x.inputs ?? {})) {
    const at = `${path}.inputs.${name}`;
    if ('link' in src) out.push(err('rule_input_unsupported', `Input '${name}' reads a linked row, which a transform cannot do yet`, at));
    else if ('previous' in src) out.push(err('rule_input_unsupported', `Input '${name}' reads a previous value, which only a table row check can do`, at));
    else if ('expr' in src) checkRule(src.expr, at, env, out);
  }
}

function checkChecks(checks: NamedCheck[], base: string, env: ValidateEnv, out: Problem[]): void {
  for (const c of checks) {
    const path = `${base}.${c.key}`;
    if ((c.rule === undefined) === (c.function === undefined)) out.push(err('check_shape', `Check '${c.key}' needs exactly one of rule or function`, path));
    checkRule(c.rule, path, env, out);
  }
}

// ------------------------------------------------------------------------------------------------- structure

function checkStructure(g: GraphSnapshot, out: Problem[]): void {
  const initial = g.states.find((s) => s.kind === 'initial');
  if (!initial) out.push(err('no_initial', 'The workflow needs an initial state'));
  // An `error` state ends a run like a `final` one: no exits, and it counts as an end.
  const isTerminal = (kind: string): boolean => kind === 'final' || kind === 'error';
  if (!g.states.some((s) => isTerminal(s.kind))) out.push(err('no_final', 'The workflow needs a final state'));

  const finals = new Set(g.states.filter((s) => isTerminal(s.kind)).map((s) => s.key));
  for (const t of g.transitions) {
    if (finals.has(t.fromStateKey)) out.push(err('final_has_exits', `Transition '${t.key}' leaves the final state '${t.fromStateKey}'`, `transitions.${t.key}`));
  }

  // A transition without a from state is available from every state.
  const hasExit = new Set<string>();
  let fromAnywhere = false;
  for (const t of g.transitions) {
    if (t.fromStateKey === '') fromAnywhere = true;
    else hasExit.add(t.fromStateKey);
  }
  if (initial) {
    const reached = new Set([initial.key]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const t of g.transitions) {
        if ((t.fromStateKey === '' || reached.has(t.fromStateKey)) && !reached.has(t.toStateKey)) {
          reached.add(t.toStateKey);
          grew = true;
        }
      }
    }
    for (const s of g.states) if (!reached.has(s.key)) out.push(warn('unreachable', `State '${s.key}' cannot be reached from the initial state`, `states.${s.key}`));
  }
  for (const s of g.states) {
    if (!isTerminal(s.kind) && !fromAnywhere && !hasExit.has(s.key)) out.push(warn('dead_end', `State '${s.key}' has no outgoing transition`, `states.${s.key}`));
  }
}

function checkSchemas(g: GraphSnapshot, out: Problem[]): void {
  const one = (schema: unknown, path: string): void => {
    if (schema === null || schema === undefined) return;
    const r = TypeSchemaSchema.safeParse(schema);
    if (!r.success) out.push(err('invalid_schema', `${path}: ${r.error.issues[0]?.message ?? 'not a valid schema'}`, path));
  };
  one(g.version.inputSchema, 'inputSchema');
  one(g.version.runVariablesSchema, 'runVariablesSchema');
  for (const t of g.transitions) one(t.inputSchema, `transitions.${t.key}.inputSchema`);
}

// ------------------------------------------------------------------------------------------------- mappings

const asProblems = (e: unknown, code: string, path: string): Problem[] => {
  if (e instanceof PlatformError && e.code === 'invalid_definition') {
    const problems = (e.details as { problems?: Problem[] } | undefined)?.problems;
    if (problems?.length) return problems.map((p) => ({ ...p, path: p.path ? `${path}.${p.path}` : path }));
  }
  return [err(code, e instanceof Error ? e.message : 'Invalid mapping', path)];
};

/**
 * Task 11 typing of a transition's stage 4 / 4b definitions (all `mapping_type` unless noted; only where schemas are known):
 * a pre-call's `inputs` against the operation's `input_schema`, its `map` and `pass` against the `output_schema`; a
 * transform's `{column}` target must be a writable column of the bound table (`unknown_column`, the rule stage 2 and publish
 * apply to `mappings`), so the stage that writes it at run time can never reach a status, system or unknown column.
 */
function checkStageSeams(t: GraphSnapshot['transitions'][number], cenv: CheckEnv, env: ValidateEnv, out: Problem[]): void {
  for (const p of t.preCalls) {
    const op = env.operations.get(p.operation);
    if (!op) continue;
    const at = `transitions.${t.key}.preCalls.${p.key}`;
    const boundary = `precall:${t.key}.${p.key}`;
    try {
      for (const i of checkPreCallInputs(cenv, `${boundary} inputs`, p.inputs, op.inputSchema, t.inputSchema)) out.push(warn('mapping_nullable', `${i.path}: ${i.message}`, `${at}.inputs`));
    } catch (e) {
      out.push(...asProblems(e, 'mapping_type', `${at}.inputs`));
    }
    try {
      checkPreCallMap(`${boundary} map`, p.map, op.outputSchema);
    } catch (e) {
      out.push(...asProblems(e, 'mapping_type', `${at}.map`));
    }
    for (const issue of checkPreCallPass(`${boundary} pass`, varPaths(p.pass), op.outputSchema)) out.push(err('mapping_type', issue.message, `${at}.pass`));
  }
  const writable = cenv.columns ? writableColumnKeys(cenv.columns) : null;
  for (const x of t.transforms) {
    for (const [field, target] of Object.entries(x.map)) {
      if (!('column' in target) || (writable?.has(target.column) ?? false)) continue;
      const why = writable ? `'${target.column}' is not a writable column of the bound table` : `the workflow has no bound table for column '${target.column}'`;
      out.push(err('unknown_column', why, `transitions.${t.key}.transforms.${x.key}.map.${field}`));
    }
  }
}

function checkMappings(g: GraphSnapshot, env: ValidateEnv, out: Problem[]): void {
  const cenv: CheckEnv = { columns: env.tableColumns, runVariables: g.version.runVariablesSchema };
  for (const t of g.transitions) {
    try {
      checkTransitionMappings(cenv, t.key, t.inputSchema, t.mappings);
    } catch (e) {
      out.push(...asProblems(e, 'mapping_type', `transitions.${t.key}.mappings`));
    }
  }
  const inputOf = new Map(g.transitions.map((t) => [t.key, t.inputSchema]));
  for (const t of g.transitions) checkStageSeams(t, cenv, env, out);
  for (const e of g.emitters) {
    if (!e.enabled) continue;
    const boundary = `emitter:${e.id}`;
    try {
      checkWriteBack(cenv, boundary, e.writeBack);
    } catch (x) {
      out.push(...asProblems(x, 'mapping_type', `emitters.${e.id}`));
    }
    if (e.target !== 'event' || typeof e.config.eventType !== 'string' || !env.eventTypes.has(e.config.eventType)) continue;
    try {
      checkEmitterPayload(cenv, boundary, e.payloadMapping, env.eventTypes.get(e.config.eventType) ?? null, {
        transitionInput: e.transitionKey ? (inputOf.get(e.transitionKey) ?? null) : null,
      });
    } catch (x) {
      out.push(...asProblems(x, 'mapping_type', `emitters.${e.id}.payloadMapping`));
    }
  }
}

// ------------------------------------------------------------------------------------- emitter targets

/** `config.to.kind` of a `notify` emitter (the same set the handler accepts). */
export const NOTIFY_KINDS: ReadonlySet<string> = new Set(['starter', 'admins', 'members', 'role', 'user', 'column']);

const COLUMN_REF = /\brow\.([A-Za-z0-9_]+)/g;

/**
 * Columns a notify template (`{{path}}` tokens) reads that the saver cannot read: `row.<key>` anywhere in the path
 * (`row.x`, `run.context.row.x`, `payload.row.x`), and `payload.<k>` where the emitter's payload mapping reads such a column into `k`.
 */
function unreadableRefs(template: string, mapping: Record<string, unknown>, unreadable: ReadonlySet<string>): string[] {
  const tainted = new Map<string, string>();
  for (const [k, v] of Object.entries(mapping)) for (const m of JSON.stringify(v).matchAll(COLUMN_REF)) if (unreadable.has(m[1]!)) tainted.set(k, m[1]!);
  const out = new Set<string>();
  for (const t of template.matchAll(/\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}/g)) {
    const path = t[1]!.split('.');
    for (let i = 0; i < path.length - 1; i++) if (path[i] === 'row' && unreadable.has(path[i + 1]!)) out.add(path[i + 1]!);
    if (path[0] === 'payload' && path[1] !== undefined && tainted.has(path[1])) out.add(tainted.get(path[1])!);
  }
  return [...out];
}

/**
 * In-app templates over a table that hides a column somewhere: the tokens that would render a CONTAINER holding the whole row (every column, the hidden ones too).
 * `{{row}}`, `{{payload}}`, `{{$}}`, `{{run}}`, `{{run.context}}`, `{{run.context.row}}` (a row-triggered run keeps the trigger row there), and `{{payload.k}}` /
 * `{{payload.k.<col>}}` where the payload mapping copies one of them under `k` (`k: "$.row"`). A single column (`row.<col>`) is judged by `unreadableRefs`.
 * (`{{row[x]}}` is no token, `{{ROW.x}}` resolves to nothing: the renderer's own rules, so neither is refused.)
 */
function containerRefs(template: string, mapping: Record<string, unknown>, unreadable: ReadonlySet<string>, hasTransforms = false, triggerHidden: ReadonlySet<string> = new Set()): string[] {
  const segsOf = (path: string): string[] => (path === '$' || path === '' ? [] : path.replace(/^\$\./, '').split('.'));
  // the path a payload mapping value copies, when it is exactly one `$.path` / `{{path}}`
  const copied = (v: unknown): string[] | null => {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    const one = /^\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}$/.exec(t);
    if (one) return segsOf(one[1]!);
    return t === '$' || t.startsWith('$.') ? segsOf(t) : null;
  };
  const holdsContainer = (v: unknown): boolean => {
    const c = copied(v);
    if (c !== null) return carries(c);
    if (Array.isArray(v)) return v.some(holdsContainer);
    if (v !== null && typeof v === 'object') return Object.values(v as Record<string, unknown>).some(holdsContainer);
    return false;
  };
  // does the value at this path (against the root, before the payload exists) hold the whole row?
  const carries = (p: string[]): boolean =>
    p.length === 0 || (p[0] === 'row' && p.length === 1) || (p[0] === 'run' && (p.length === 1 || (p[1] === 'context' && (p.length === 2 || (p[2] === 'row' && p.length === 3)))));
  // a column the viewer may not see, read through a container path (`row.<col>`, `run.context.row.<col>`)
  const hiddenCol = (p: string[]): boolean => (p[0] === 'row' && p.length >= 2 && unreadable.has(p[1]!)) || (p[0] === 'run' && p[1] === 'context' && p[2] === 'row' && p.length >= 4 && (unreadable.has(p[3]!) || triggerHidden.has(p[3]!)));
  const out = new Set<string>();
  const empty = Object.keys(mapping).length === 0;
  for (const t of template.matchAll(new RegExp(TEMPLATE_TOKEN))) {
    const raw = t[2]!;
    const segs = segsOf(raw);
    if (segs[0] !== 'payload') {
      if (carries(segs)) out.add(raw);
      // what an effect, a transform or a call returned can hold any cell (and a transform writes context variables): nothing says which, so none is templated here (email refuses the same)
      else if (['effects', 'transforms', 'calls'].includes(segs[0]!) || (hasTransforms && segs[0] === 'run' && segs[1] === 'context' && segs[2] !== undefined && segs[2] !== 'row')) out.add(raw);
      continue;
    }
    if (segs.length === 1) out.add(raw);
    else if (empty) {
      // the default payload is the run context, plus the bound row under `row`
      if (segs[1] === 'row' ? segs.length === 2 || hiddenCol(segs.slice(1)) : segs[1] === 'context' && segs.length === 2) out.add(raw);
    } else if (Object.prototype.hasOwnProperty.call(mapping, segs[1]!)) {
      const v = mapping[segs[1]!];
      const c = copied(v);
      if (c !== null) {
        const via = [...c, ...segs.slice(2)];
        if (carries(via) || hiddenCol(via)) out.add(raw);
      } else if (segs.length === 2 && holdsContainer(v)) out.add(raw);
    }
  }
  return [...out];
}

/**
 * The catch-all behind `containerRefs`: render the texts through the engine's own renderers (`renderMapping` for the payload, `renderText` for the message) over a
 * synthetic root in which every hidden or masked column of the row, and of a row-triggered run's `context.row`, holds a unique canary, and report the columns whose
 * canary shows up in the message. Form-agnostic: nested, array and interpolated mappings, any container path and any future form are caught the same way.
 */
function canaryLeaks(texts: string[], mapping: Record<string, unknown>, live: ReadonlySet<string> | null, unreadable: ReadonlySet<string>, triggerHidden: ReadonlySet<string> = new Set(), correlationColumn?: string): string[] {
  const tag = randomUUID().slice(0, 8);
  const canary = (k: string): string => `CANARY_${k}_${tag}`;
  const root = canaryRoot(live, unreadable, triggerHidden, canary, correlationColumn);
  const payload = Object.keys(mapping).length === 0 ? defaultPayload(root) : renderMapping(mapping, root);
  const shown = texts.map((t) => renderText(t, { ...root, payload })).join('\n');
  return [...new Set([...unreadable, ...triggerHidden])].filter((k) => shown.includes(canary(k)));
}

/**
 * The hidden columns a connector emitter's `config.inputs` send to the provider, found the way `planEmitters` builds them: the payload is `defaultPayload` for an empty
 * `payloadMapping` and `renderMapping` of it otherwise, and the inputs are rendered over `{...root, payload}` (so `{{row.x}}`, `$.payload.r`, `$.row`, `$.run.context`
 * and a copied, nested or interpolated value all count). A render that fails at runtime fails the same way here and finds nothing.
 */
export function connectorInputLeaks(e: { payloadMapping: Record<string, unknown>; config: Record<string, unknown> }, live: ReadonlySet<string> | null, hidden: ReadonlySet<string>, triggerHidden: ReadonlySet<string>, correlationColumn?: string): string[] {
  const tag = randomUUID().slice(0, 8);
  const canary = (k: string): string => `CANARY_${k}_${tag}`;
  try {
    const root = canaryRoot(live, hidden, triggerHidden, canary, correlationColumn);
    const payload = Object.keys(e.payloadMapping).length === 0 ? defaultPayload(root) : renderMapping(e.payloadMapping, root);
    const inputs = e.config.inputs;
    const shown = JSON.stringify(renderMapping(inputs !== null && typeof inputs === 'object' && !Array.isArray(inputs) ? (inputs as Record<string, unknown>) : {}, { ...root, payload }) ?? null);
    return [...new Set([...hidden, ...triggerHidden])].filter((k) => shown.includes(canary(k)));
  } catch {
    return [];
  }
}

/**
 * The root a notify renders over at runtime, built by the engine's own `buildRoot` (so it has every key the runtime root has) and filled with canaries: the bound
 * row (`null` for a workflow with no binding, as at runtime), and the trigger payload a row invoker with an EMPTY input mapping hands the run: it is the run's `input`
 * and its context (`row`, `rowId`, `tableId`, `origin`, `changedColumns`), the trigger row holding a canary in every hidden column. The payload is then `defaultPayload` /
 * `renderMapping`, exactly as `planEmitters` makes it.
 */
/** The bound-table column a workflow's `correlation_path` reads (`row.<key>` or `$.row.<key>`); other forms (`input.row.x`, a literal) name no column. */
export function correlationColumnOf(path: string | null | undefined): string | undefined {
  return /^(?:\$\.)?row\.([^.\s]+)/.exec((path ?? '').trim())?.[1];
}

export function canaryRoot(live: ReadonlySet<string> | null, unreadable: ReadonlySet<string>, triggerHidden: ReadonlySet<string>, canary: (k: string) => string, correlationColumn?: string): EngineRoot {
  // the bound row holds a canary only in its OWN unreadable columns; a column hidden on a trigger table is a canary in the trigger row alone (a same-named bound column is readable)
  const cell = (k: string): string => (unreadable.has(k) ? canary(k) : 'ok');
  const row: Record<string, string> = {};
  for (const k of new Set([...(live ?? []), ...unreadable])) row[k] = cell(k);
  const trigger: Record<string, string> = { ...row };
  for (const k of triggerHidden) trigger[k] = canary(k);
  const context = { row: trigger, rowId: 'row-id', tableId: 'table-id', origin: 'api', changedColumns: [] as string[] };
  return buildRoot({
    row: live === null ? null : (row as EngineRoot['row']),
    run: { id: 'run-id', runNo: 1, workflowKey: 'wf', state: 'start', status: 'running' as never, context, depth: 0, correlationKey: correlationColumn !== undefined && (unreadable.has(correlationColumn) || triggerHidden.has(correlationColumn)) ? canary(correlationColumn) : null, startedBy: 'user-id', startedByRoles: [], parentRunId: null },
    actor: { id: 'actor-id', kind: 'user', roles: [], attributes: {} },
    input: context,
    now: '2000-01-01T00:00:00.000Z',
    to: { key: 'start', name: 'start' },
    effects: {},
    transforms: {},
  });
}

/**
 * Email is a closed channel: a message leaves the workspace, so a template may read only what the saver can read in clear.
 * Allowed tokens: `row.<key>` (a live, readable column) and `payload.<k>` where the emitter's payload mapping defines `k` as a scalar,
 * or as text whose every `$.`/`{{ }}` reference is such a `row.<key>`. Everything else is refused, notably the containers (`row`, `payload`,
 * `run`, `run.context`, `effects`, `transforms`, `calls`) and a mapping that copies one, because they carry the whole row (hidden and masked columns too).
 * Access changes after publish are not re-checked at render: a column hidden later needs a re-publish (documented in engine.md).
 */
export function emailTemplateProblems(template: string, mapping: Record<string, unknown>, live: ReadonlySet<string> | null, unreadable: ReadonlySet<string>, byState: ReadonlySet<string> = new Set()): string[] {
  const rowRef = (path: string): string | null => {
    const seg = path.split('.');
    if (seg[0] !== 'row') return `'${path}' is not allowed in an email (only row.<column> and payload fields)`;
    if (seg.length !== 2 || seg[1] === '') return `'${path}' would carry the whole row or a nested value; name one column as row.<column>`;
    if (live === null || !live.has(seg[1]!)) return `'${path}' is not a column of the bound table`;
    if (byState.has(seg[1]!)) return `column '${seg[1]}' is hidden by a workflow state; a message must not carry a value a reader may not see`;
    if (unreadable.has(seg[1]!)) return `column '${seg[1]}' is hidden or masked for you; a message must not carry a value you cannot read`;
    return null;
  };
  const tokens = (text: string): string[] => [...text.matchAll(new RegExp(TEMPLATE_TOKEN))].map((m) => m[2]!);
  // what the renderer would leave as it is: a stray '{{' is never part of a token it replaces, so it is refused (no second reading of the text)
  const stray = (text: string): boolean => text.replace(new RegExp(TEMPLATE_TOKEN), '').includes('{{');
  const refs = (text: string): string[] => [...tokens(text), ...[...text.matchAll(/\$\.([A-Za-z0-9_.]+)/g)].map((m) => m[1]!)];
  const bad = new Set<string>();
  for (const k of Object.keys(mapping)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) bad.add(`payload mapping key '${k}' must be a plain identifier`);
  const payloadField = (k: string): string | null => {
    if (!Object.prototype.hasOwnProperty.call(mapping, k)) return `'payload.${k}' is not a field of the payload mapping`;
    const v = mapping[k];
    if (v === null || typeof v === 'number' || typeof v === 'boolean') return null;
    if (typeof v !== 'string') return `payload field '${k}' is an object or list, which email does not accept`;
    if (stray(v)) return `payload field '${k}' has a '{{' that is not a token`;
    for (const r of refs(v)) {
      const p = rowRef(r);
      if (p !== null) return `payload field '${k}': ${p}`;
    }
    return null;
  };
  if (stray(template)) bad.add("a '{{' that is not a complete {{path}} token");
  for (const path of tokens(template)) {
    if (path.startsWith('payload.')) {
      const seg = path.split('.');
      const p = seg.length === 2 ? payloadField(seg[1]!) : `'${path}' reads inside a payload field; name the field only`;
      if (p !== null) bad.add(p);
    } else {
      const p = rowRef(path);
      if (p !== null) bad.add(p);
    }
  }
  return [...bad];
}

/** `config.channel` of a `notify` emitter: `in_app` (the default) or `email`. `sms`/`whatsapp` need a member phone number, which does not exist. */
export const NOTIFY_CHANNELS: ReadonlySet<string> = new Set(['in_app', 'email']);

const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * Publish-time shape of the webhook, notify, create_row and update_row targets (cheap and pure; the handlers keep the same
 * checks at run time as a backstop). Codes: `emitter_config` (a missing or malformed setting), `emitter_unknown_table`,
 * `emitter_unknown_column`, `emitter_column_not_writable` (a status or system column in a row-target mapping).
 */
function checkEmitterTarget(e: GraphSnapshot['emitters'][number], env: ValidateEnv, out: Problem[], hasTransforms = false): void {
  const at = `emitters.${e.id}.config`;
  const c = e.config;
  switch (e.target) {
    case 'webhook': {
      const url = str(c.url);
      if (url === '') {
        out.push(err('emitter_config', 'A webhook emitter needs config.url', `${at}.url`));
        break;
      }
      try {
        checkUrl(url, env.guard);
      } catch (x) {
        if (!(x instanceof BlockedRequestError)) throw x;
        out.push(err('emitter_config', `Webhook url is not allowed: ${x.message}`, `${at}.url`));
      }
      break;
    }
    case 'notify': {
      const to = obj(c.to);
      const kind = str(to?.kind);
      const value = str(to?.value);
      if (!NOTIFY_KINDS.has(kind)) out.push(err('emitter_config', `notify config.to.kind must be one of ${[...NOTIFY_KINDS].join(', ')}`, `${at}.to.kind`));
      else if ((kind === 'role' || kind === 'user' || kind === 'column') && value === '') out.push(err('emitter_config', `notify to '${kind}' needs config.to.value`, `${at}.to.value`));
      else if (kind === 'user' && !isUuid(value)) out.push(err('emitter_config', `notify to 'user' needs a user id, got '${value}'`, `${at}.to.value`));
      else if (kind === 'role' && !env.roles.has(value)) out.push(err('unknown_role', `Unknown role '${value}'`, `${at}.to.value`));
      else if (kind === 'column') {
        const col = env.tableColumns?.find((x) => x.key === value && x.deletedAt === null);
        if (!env.tableColumns) out.push(err('emitter_config', `notify to 'column' needs a workflow bound to a table`, `${at}.to.kind`));
        else if (!col || col.type !== 'member') out.push(err('emitter_config', `'${value}' is not a member column of the bound table`, `${at}.to.value`));
      }
      if (str(c.title) === '') out.push(err('emitter_config', 'A notify emitter needs a non-empty config.title', `${at}.title`));
      // the title and body are rendered over the whole row and sent on: a designer cannot template a column she cannot read herself
      // a column a state lock hides in ANY state (this workflow's or another one bound to the table) is unreadable too: the text is rendered once at commit, from the whole row,
      // and sent to recipients who may be locked out of it in that state
      const unreadable = new Set<string>(env.unreadableColumns ?? []);
      const byState = new Set<string>();
      for (const m of [env.hiddenByState, env.hiddenElsewhere]) for (const keys of m?.values() ?? []) for (const k of keys) { unreadable.add(k); byState.add(k); }
      const live = env.tableColumns ? new Set(env.tableColumns.filter((x) => x.deletedAt === null).map((x) => x.key)) : null;
      const trig = new Set<string>(env.triggerHidden ?? []);
      for (const f of ['title', 'body'] as const) {
        const text = typeof c[f] === 'string' ? c[f] : '';
        if (c.channel === 'email') {
          for (const why of emailTemplateProblems(text, e.payloadMapping, live, unreadable, byState)) out.push(err('emitter_config', `notify ${f}: ${why}`, `${at}.${f}`));
        } else if (unreadable.size > 0 || trig.size > 0) {
          for (const col of unreadableRefs(text, e.payloadMapping, unreadable))
            out.push(err('emitter_config', `notify ${f} reads column '${col}', which is ${byState.has(col) ? 'hidden by a workflow state' : 'hidden or masked for you'}; a message must not carry a value a reader may not see`, `${at}.${f}`));
          for (const tok of containerRefs(text, e.payloadMapping, unreadable, hasTransforms, trig))
            out.push(err('emitter_config', `notify ${f} reads '{{${tok}}}', which carries the whole row or a column hidden by a workflow state, or masked or hidden for you; name one readable column as {{row.<column>}}`, `${at}.${f}`));
          // nothing above matched: the catch-all render (a nested, array or interpolated payload mapping, or a form not listed above)
          if (!out.some((p) => p.path === `${at}.${f}`))
            for (const col of canaryLeaks([text], e.payloadMapping, live, unreadable, trig, env.correlationColumn))
              out.push(err('emitter_config', `notify ${f} would render column '${col}', which is ${byState.has(col) || trig.has(col) ? 'hidden by a workflow state' : 'hidden or masked for you'}, through a copied, nested or interpolated value; name one readable column as {{row.<column>}}`, `${at}.${f}`));
        }
      }
      if (c.channel !== undefined && (typeof c.channel !== 'string' || !NOTIFY_CHANNELS.has(c.channel)))
        out.push(err('emitter_config', `notify config.channel must be one of ${[...NOTIFY_CHANNELS].join(', ')} (members have no phone number, so sms and whatsapp are not available)`, `${at}.channel`));
      break;
    }
    case 'create_row':
    case 'update_row': {
      const key = str(c.table);
      if (key === '') {
        out.push(err('emitter_config', `A ${e.target} emitter needs config.table`, `${at}.table`));
      } else {
        const cols = env.tables.get(key);
        const mapping = c.mapping === undefined ? {} : obj(c.mapping);
        if (mapping === null) out.push(err('emitter_config', `${e.target} config.mapping must be an object`, `${at}.mapping`));
        if (!cols) out.push(err('emitter_unknown_table', `No live table with key '${key}'`, `${at}.table`));
        else if (mapping) {
          for (const k of Object.keys(mapping)) {
            const col = cols.find((x) => x.key === k && x.deletedAt === null);
            if (!col) out.push(err('emitter_unknown_column', `Table '${key}' has no column '${k}'`, `${at}.mapping.${k}`));
            else if (!isWriteTarget(col)) out.push(err('emitter_column_not_writable', `Column '${k}' is ${col.isSystem ? 'a system column' : col.type === 'code_sequence' ? 'a code sequence column, assigned by the database' : 'a status column, written only by the workflow'}`, `${at}.mapping.${k}`));
          }
        }
      }
      if (e.target === 'update_row' && str(c.rowRef) === '') out.push(err('emitter_config', 'An update_row emitter needs config.rowRef', `${at}.rowRef`));
      break;
    }
    default:
  }
}

// ---------------------------------------------------------------------------------------------- read_as / status

function readTables(refs: { bindings: { table?: string; tables?: string[] }[] }[]): string[] {
  const out = new Set<string>();
  for (const r of refs) for (const b of r.bindings) for (const t of [b.table, ...(b.tables ?? [])]) if (t) out.add(t);
  return [...out].sort();
}

function checkStatusSync(g: GraphSnapshot, env: ValidateEnv, out: Problem[]): void {
  const keys = new Set(g.states.map((s) => s.key));
  for (const [key, n] of env.heldStateKeys) {
    if (!keys.has(key)) out.push(err('status_state_in_use', `State '${key}' is not in the graph but ${n} ${n === 1 ? 'row still holds' : 'rows still hold'} it`, `states.${key}`));
  }
  // A published version is compared with its own states; a draft with the workflow's published version (the draft syncs
  // the column only when it is published). An archived or retired version says nothing about the column.
  const expected = g.version.status === 'published' ? [...keys] : g.version.status === 'draft' ? env.publishedStateKeys : null;
  if (g.binding && expected && env.tableColumns) {
    const col = env.tableColumns.find((c) => c.id === g.binding?.statusColumnId);
    if (col) {
      const options = new Set(((col.options as { choices?: { value: string }[] } | null)?.choices ?? []).map((c) => c.value));
      const same = options.size === expected.length && expected.every((k) => options.has(k));
      if (!same) out.push(warn('status_options_drift', `The options of status column '${col.key}' differ from the states of the published version`, `binding.statusColumnId`));
    }
  }
}

// ------------------------------------------------------------------------------------------------------ start checks

/**
 * (Task 12b) `start_check_calls` (a start has no pre-calls) for the binding's and the version's start checks, and
 * `start_checks_bound` / `start_effects_bound`: a BOUND workflow's start checks and start effects live on the binding, so a
 * version that has its own would never be evaluated; `on_create_input`: an `on_create` start has no input, so a start form or a
 * required input field could never be filled.
 */
function checkStartPlacement(g: GraphSnapshot, out: Problem[]): void {
  for (const [checks, base] of [
    [g.version.startChecks ?? [], 'startChecks'],
    [g.binding?.startChecks ?? [], 'binding.startChecks'],
  ] as const) {
    out.push(...startCheckProblems(checks, base).filter((p) => p.code === 'start_check_calls'));
  }
  if (g.binding) {
    if ((g.version.startChecks ?? []).length > 0) out.push(err('start_checks_bound', 'This workflow is bound to a table: its start checks belong on the binding, not on the version', 'startChecks'));
    if ((g.version.startEffects ?? []).length > 0) out.push(err('start_effects_bound', 'This workflow is bound to a table: its start effects belong on the binding, not on the version', 'startEffects'));
    // (Review S4) an `on_create` start has no input: nobody is there to fill a start form or a required input field
    if (g.binding.startPolicy === 'on_create') {
      const required = (g.version.inputSchema as { required?: unknown } | null)?.required;
      if (g.version.startFormId || g.version.startFormVersionId) {
        out.push(err('on_create_input', 'This workflow starts on row creation, which has no input, but it has a start form', 'binding.startPolicy'));
      } else if (Array.isArray(required) && required.length > 0) {
        out.push(err('on_create_input', `This workflow starts on row creation, which has no input, but its input schema requires ${required.map(String).join(', ')}`, 'binding.startPolicy'));
      }
    }
  }
}

/**
 * `masked_value`: an imported workflow carries '•••' where its export masked a secret (URL token, header, key). Left in a
 * pre-call input, effect value, check or enabled emitter it would run as a real value, so publish is blocked until the
 * author fills it in. A disabled emitter only warns (it does not run).
 */
function checkMaskedValues(g: GraphSnapshot, out: Problem[]): void {
  const report = (paths: string[], at: string, level: 'error' | 'warning'): void => {
    for (const p of paths) out.push({ level, code: 'masked_value', message: `'${at}.${p}' still holds a masked value (•••) from an export; fill it in`, path: `${at}.${p}` });
  };
  for (const t of g.transitions) {
    report(maskedIn({ checks: t.checks, preCalls: t.preCalls, transforms: t.transforms, mappings: t.mappings, commitEffects: t.commitEffects, condition: t.condition, hubScope: t.hubScope }), `transitions.${t.key}`, 'error');
  }
  report(maskedIn({ startChecks: g.version.startChecks ?? [], startEffects: g.version.startEffects ?? [] }), 'version', 'error');
  for (const e of g.emitters) {
    report(maskedIn({ config: e.config, payloadMapping: e.payloadMapping, writeBack: e.writeBack, condition: e.condition, transform: e.transform, retry: e.retry, onFailure: e.onFailure }), `emitters.${e.id}`, e.enabled ? 'error' : 'warning');
  }
}

// ------------------------------------------------------------------------------------------------------ main

/**
 * Design-time problems of a version's graph (Track D Task 4). Pure: the database facts are in `env`. The report is `ok`
 * when no problem has level `error` (`ValidateService.report`).
 */
/** A hub scope reads columns of the bound table, and none of them may be one an actor of a role other than owner/admin can edit (unless the state the transition leaves locks it). */
function checkHubScopeColumns(t: TransitionDTO, path: string, env: ValidateEnv, out: Problem[]): void {
  const cols = new Set<string>();
  for (const v of scopeRefs(t.hubScope).rowVars) {
    const c = v.slice('row.'.length).split('.')[0];
    if (c && !ROW_BASE_FIELDS.has(c)) cols.add(c);
  }
  const live = env.tableColumns ? new Set(env.tableColumns.filter((x) => x.deletedAt === null).map((x) => x.key)) : null;
  for (const c of [...cols].sort()) {
    if (live === null || !live.has(c)) {
      out.push(err('hub_scope_unknown_column', `The hub scope reads row.${c}, which is not a column of the bound table, so nobody could pass it`, path));
      continue;
    }
    const h = env.hubScopeColumns;
    if (h && h.editable.has(c) && !(t.fromStateKey && h.locked.get(t.fromStateKey)?.has(c) && !h.manageEditable?.has(c))) {
      out.push(err('hub_scope_column_editable', `The hub scope reads row.${c}, which a role can edit: lock it to read in "${t.fromStateKey ?? 'the start'}" or make it read-only for every role but owner/admin, so no one can change the row to match their hub`, path));
    }
  }
}

export function validateGraph(g: GraphSnapshot, env: ValidateEnv): Problem[] {
  const out: Problem[] = [];
  checkStructure(g, out);
  checkSchemas(g, out);

  for (const key of env.signalKeys) {
    if (!g.transitions.some((t) => t.key === key)) out.push(err('signal_missing_transition', `A signal invoker names transition '${key}', which this version does not have`, `signal.${key}`));
  }
  if (env.loopPath) out.push(warn('emitter_loop', `Emitters can start this workflow again: ${env.loopPath.join(' → ')}`, 'emitters'));

  const roleCheck = (roles: string[], path: string): void => {
    for (const r of roles) if (!env.roles.has(r)) out.push(err('unknown_role', `Unknown role '${r}'`, path));
  };
  for (const t of g.transitions) {
    const at = `transitions.${t.key}`;
    roleCheck(t.allowedRoles, `${at}.allowedRoles`);
    roleCheck(t.escalationRoles, `${at}.escalationRoles`);
    out.push(...policyRoleProblems(t.onPrecheckFailure, env.roles, `${at}.onPrecheckFailure.notify`));
    out.push(...policyTargetProblems(t.onPrecheckFailure, t, g.transitions, `${at}.onPrecheckFailure.fireTransition`));
    // an access condition is evaluated by the access module, which has no rules (Track R Task 56)
    if (findRuleCall(t.condition) !== null) out.push(err('invalid_definition', RULE_IN_ACCESS_MESSAGE, `${at}.condition`));
    checkRule(t.condition, `${at}.condition`, env, out, true); // an access condition: evalScope (json-logic-js), the old allowlist
    if (findRuleCall(t.hubScope) !== null) out.push(err('invalid_definition', RULE_IN_ACCESS_MESSAGE, `${at}.hubScope`));
    checkRule(t.hubScope, `${at}.hubScope`, env, out, true); // evaluated by the access module like the condition
    if (hubScopeBadOps(t.hubScope).length > 0) out.push(err('invalid_definition', HUB_SCOPE_MESSAGE, `${at}.hubScope`));
    if (t.hubScope != null) checkHubScopeColumns(t, `${at}.hubScope`, env, out);
    checkChecks(t.checks, `${at}.checks`, env, out);
    for (const p of t.preCalls) {
      const path = `${at}.preCalls.${p.key}`;
      const op = env.operations.get(p.operation);
      if (!op) out.push(err('unknown_operation', `Unknown connector operation '${p.operation}'`, path));
      else if (!op.readOnly) out.push(err('precall_not_read_only', `'${p.operation}' is not read-only, so it cannot run before the commit`, path));
      if (p.timeoutMs > MAX_PRECALL_TIMEOUT_MS) out.push(err('precall_timeout', `Pre-call timeout ${p.timeoutMs} ms is above ${MAX_PRECALL_TIMEOUT_MS} ms`, path));
      checkRule(p.pass, `${path}.pass`, env, out);
    }
    for (const eff of t.commitEffects) {
      checkEffectExprs(eff, `${at}.commitEffects.${eff.key}`, env, out);
    }
    for (const x of t.transforms) if ('rule' in x) checkRuleTransform(x, `${at}.transforms.${x.key}`, env, out);
    if (t.readAs === 'workflow') {
      const tables = readTables([...t.checks.flatMap((c) => (c.function ? [c.function] : [])), ...t.transforms.flatMap((x) => ('function' in x ? [x.function] : []))]);
      if (tables.length > 0) out.push(warn('read_as_tables', `Transition '${t.key}' reads as the workflow and reads tables: ${tables.join(', ')}`, at));
    }
  }
  if (env.hiddenByState) {
    const startChecks = [{ path: 'startChecks', checks: g.version.startChecks ?? [] }, { path: 'binding.startChecks', checks: g.binding?.startChecks ?? [] }];
    out.push(...stateLockReadProblems(g.transitions, env.hiddenByState, { ...(env.hiddenElsewhere ? { elsewhere: env.hiddenElsewhere } : {}), startChecks }));
  }
  // the connector write-back copy: also for an UNBOUND workflow and for columns hidden only on a table a row invoker watches (ACCESS-LOCK-HIDDEN-EMITTER-UNBOUND-TRIGGER)
  if (env.hiddenByState || env.triggerHidden) {
    const byState = env.hiddenByState ?? new Map<string, ReadonlySet<string>>();
    const boundHidden = new Set([...byState.values(), ...(env.hiddenElsewhere?.values() ?? [])].flatMap((s) => [...s]));
    const live = env.tableColumns ? new Set(env.tableColumns.filter((x) => x.deletedAt === null).map((x) => x.key)) : null;
    const leaked = new Map<string, string[]>();
    const sent = (e: GraphSnapshot['emitters'][number], hidden: ReadonlySet<string>): string[] => {
      const cols = connectorInputLeaks(e, live, hidden, env.triggerHidden ?? new Set(), env.correlationColumn);
      leaked.set(e.id, cols);
      return cols;
    };
    for (const p of stateLockWriteBackProblems(g.emitters, byState, env.hiddenElsewhere, sent, env.triggerHidden)) {
      // a saver without `manage` on the table the column comes from is refused (as wb#934 refuses an invoker mapping): the same finding, as an error; a manager keeps the warning.
      // A bound-table column is judged on the bound table, a column of a trigger table on that table (`triggerHiddenUnmanaged`)
      const cols = p.code === 'state_lock_writeback_copy' ? (leaked.get(p.path?.split('.')[1] ?? '') ?? []) : [];
      const refused = cols.some((c) => (env.saverCannotManage === true && boundHidden.has(c)) || (env.triggerHiddenUnmanaged?.has(c) ?? false));
      if (refused) out.push(err('emitter_config', `${p.message} Send readable columns only, or ask someone with the manage grant on the table the column belongs to to save it.`, p.path));
      else out.push(p);
    }
  }
  for (const t of g.timers) roleCheck(t.roles, `timers.${t.key}.roles`);
  for (const st of g.states) {
    const rule = st.assigneeRule;
    if (!rule) continue;
    const at = `states.${st.key}.assigneeRule`;
    if (st.kind === 'final' || st.kind === 'error') out.push(err('invalid_definition', `A ${st.kind} state cannot have an assignee rule: nobody works on a run there`, at));
    if (rule.kind === 'round_robin') out.push(err('invalid_definition', 'The round_robin assignee rule is not available yet', `${at}.kind`));
    if (rule.kind !== 'column' && rule.roleKey !== undefined) roleCheck([rule.roleKey], `${at}.roleKey`);
    if (rule.onEmpty.kind === 'role') roleCheck([rule.onEmpty.roleKey], `${at}.onEmpty.roleKey`);
    if (rule.kind === 'column' && rule.columnKey !== undefined) {
      const col = env.tableColumns?.find((x) => x.key === rule.columnKey && x.deletedAt === null);
      if (!env.tableColumns) out.push(err('invalid_definition', 'A column assignee rule needs a workflow bound to a table', `${at}.kind`));
      else if (!col || col.type !== 'member') out.push(err('invalid_definition', `'${rule.columnKey}' is not a member column of the bound table`, `${at}.columnKey`));
    }
  }
  for (const e of g.emitters) {
    const at = `emitters.${e.id}`;
    checkRule(e.condition, `${at}.condition`, env, out);
    const level = e.enabled ? 'error' : 'warning';
    out.push(...policyRoleProblems(e.onFailure, env.roles, `${at}.onFailure.notify`, level));
    out.push(...policyTargetProblems(e.onFailure, null, g.transitions, `${at}.onFailure.fireTransition`, level));
    if (!e.enabled) continue;
    const operation = typeof e.config.operation === 'string' ? e.config.operation : null;
    if (e.target === 'connector' && operation && !env.operations.has(operation)) out.push(err('unknown_operation', `Unknown connector operation '${operation}'`, `${at}.config.operation`));
    const eventType = typeof e.config.eventType === 'string' ? e.config.eventType : null;
    if (e.target === 'event' && eventType && !env.eventTypes.has(eventType)) out.push(err('unknown_event_type', `Unknown event type '${eventType}'`, `${at}.config.eventType`));
    checkEmitterTarget(e, env, out, g.transitions.some((t) => t.transforms.length > 0));
  }
  checkRule(g.binding?.startCondition, 'binding.startCondition', env, out);
  checkChecks(g.version.startChecks ?? [], 'startChecks', env, out);
  checkChecks(g.binding?.startChecks ?? [], 'binding.startChecks', env, out);
  for (const eff of g.binding ? (g.binding.startEffects ?? []) : (g.version.startEffects ?? [])) {
    checkEffectExprs(eff, `startEffects.${eff.key}`, env, out);
  }
  checkStartPlacement(g, out);
  checkMaskedValues(g, out);

  checkMappings(g, env, out);
  out.push(...effectsProblems(g, env.effects));
  checkStatusSync(g, env, out);
  out.push(...env.formProblems, ...env.functionProblems, ...(env.ruleProblems ?? []));
  return out;
}
