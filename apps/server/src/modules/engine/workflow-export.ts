// Workflow export/import (SP-T4): a version's graph as one JSON document that refers to everything by KEY, so it moves
// between workspaces. No workspace, no publish metadata; forms, functions (`functionId`) and tables (`commitEffects[].table`)
// hold the KEY in the document; secrets are masked (`export-mask.ts`). Ids that sit inside free-form bags (config, inputs,
// values) cannot be resolved here: import lists them (`foreignIds`).
// Import goes back through `docToRows` into `GraphRepo.insertDraft`, which already unpins function versions and drops role keys.

import {
  AssigneeRuleSchema,
  type AssigneeRule,
  CommitEffectSchema,
  EmitOnEnum,
  EmitterTargetEnum,
  InvokerKindEnum,
  InvokerModeEnum,
  JsonLogicSchema,
  MappingTargetSchema,
  NamedCheckSchema,
  PostActionSchema,
  PreCallSchema,
  StateKindEnum,
  StateTimerSchema,
  TransformSchema,
  WORKFLOW_SAMPLES_MAX,
  WorkflowSampleExpectedSchema,
} from '@wb/types';
import { z } from 'zod';
import type { GraphRows } from './graph.repo';
import { PlatformError } from '../../common/errors';
import { maskDeep, maskedIn, uuidsIn } from './export-mask';

/** Import writes one row per item (states 200, transitions 500, emitters 200, timers 200, plus their children) in one transaction. */
const MAX_STATES = 200;
const MAX_TRANSITIONS = 500;
const MAX_EMITTERS = 200;
const MAX_TIMERS = 200;
/** Free-form JSON (config, mappings, rules) nests at most this deep; `maskDeep` collapses anything below its own limit. */
const MAX_DOC_DEPTH = 24;
export const MAX_SCHEMA_DEPTH = 100;
const keyStr = z.string().min(1).max(200);
type Json = unknown;
const jsonVal = z.unknown();
const MAX_COMMIT_EFFECTS = 10;
const obj = z.record(z.string(), z.unknown());
const rule = JsonLogicSchema.nullable();

const StateDoc = z.strictObject({
  key: keyStr,
  name: z.string().min(1),
  kind: StateKindEnum,
  position: jsonVal.nullable(),
  waitsForSignal: z.boolean(),
  color: z.string().nullable(),
  /** R9: absent in documents exported before it. */
  assigneeRule: AssigneeRuleSchema.nullable().default(null),
});
const TransitionDoc = z.strictObject({
  key: keyStr,
  name: z.string().min(1),
  fromStateKey: keyStr.nullable(),
  toStateKey: keyStr,
  formKey: z.string().nullable(),
  inputSchema: jsonVal.nullable(),
  isAutomatic: z.boolean(),
  priority: z.number().int().min(0),
  checks: z.array(NamedCheckSchema),
  preCalls: z.array(PreCallSchema),
  transforms: z.array(TransformSchema),
  mappings: z.record(z.string(), MappingTargetSchema),
  allowedRoles: z.array(z.string()),
  condition: rule,
  /** SP-CB-06; a document from before it holds none. */
  hubScope: rule.default(null),
  requireAssignee: z.boolean(),
  fourEyes: jsonVal.nullable(),
  escalateAfterHours: z.number().int().nullable(),
  escalationRoles: z.array(z.string()),
  onPrecheckFailure: z.object({ notify: z.array(z.string()).optional(), fireTransition: z.string().optional() }).nullable(),
  readAs: z.enum(['actor', 'workflow']),
  commitEffects: z.array(CommitEffectSchema).max(MAX_COMMIT_EFFECTS),
  systemOnly: z.boolean(),
  /** A document from before the bulk-capable switch holds none. */
  bulkCapable: z.boolean().default(false),
  optional: z.boolean().default(false),
});
const EmitterDoc = z.strictObject({
  emitOn: EmitOnEnum,
  stateKey: keyStr.nullable(),
  transitionKey: keyStr.nullable(),
  target: EmitterTargetEnum,
  config: obj,
  condition: rule,
  payloadMapping: obj.nullable(),
  retry: PostActionSchema.shape.retry,
  onFailure: PostActionSchema.shape.onFailure,
  writeBack: PostActionSchema.shape.writeBack,
  transform: PostActionSchema.shape.transform,
  enabled: z.boolean(),
  position: z.number().int(),
});
const TimerDoc = z.strictObject({
  key: keyStr.refine((k) => !k.startsWith('escalate:'), "timer keys starting with 'escalate:' are reserved"),
  stateKey: keyStr,
  afterMinutes: z.number().int().positive(),
  businessHours: z.boolean(),
  action: StateTimerSchema.shape.action,
  transitionKey: z.string().nullable(),
  roles: z.array(z.string()),
  channel: StateTimerSchema.shape.channel,
});

/** Nesting depth of a JSON value (iterative: a hostile document must not blow the stack). */
export function jsonDepth(root: unknown): number {
  let max = 0;
  const stack: [unknown, number][] = [[root, 1]];
  while (stack.length > 0) {
    const [v, d] = stack.pop()!;
    if (v === null || typeof v !== 'object') continue;
    max = Math.max(max, d);
    if (max > 1000) return max; // far past any cap; stop walking
    for (const x of Array.isArray(v) ? v : Object.values(v)) stack.push([x, d + 1]);
  }
  return max;
}

// formatVersion 2 (config as code): what a workflow carries besides its graph. All optional, all by KEY (no ids, timestamps or
// editor names). Import of these is not done yet: `docToRows` ignores them and creates only what v1 did.
const MAX_INVOKERS = 100;
const MAX_ACCESS = 200;
const MAX_STATE_LOCKS = 2000;
const UUID_IN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** Every quantifier is bounded (RFC 5321 limits), so a scan is linear in the string length, never quadratic. */
const EMAIL_IN = /[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{1,63}/;
const hasEmail = (t: string): boolean => t.indexOf('@') >= 0 && EMAIL_IN.test(t);
/** Longest string (or key) a sample or an invoker config may carry; the schema and the exporter refuse longer ones. */
export const MAX_FREE_STRING = 10_000;
export const MAX_FREE_KEY = 200;
/** Date / time and reference shapes are not phone numbers: `2026-10-16 10:00:00`, `16-10-2026 10:30`, `INV-2026-10-0001`. */
const DATE_LIKE = /\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}[-/.]\d{1,2}[-/.]\d{4}(?: \d{1,2}:\d{2}(?::\d{2})?)?/g;
const REF_LIKE = /[A-Za-z]{1,12}[-_/#]?\d[\d\-_/]{0,40}/g;
const PHONE_IN = /\+?\d[\d\s().-]{7,20}\d/g;
/** Unix seconds / milliseconds written as a bare number. */
const EPOCH = /^1(?:\d{9}|\d{12})$/;
/**
 * An amount (`18500000.00`, `-1850000000.5`) is money, not a phone number: one or two decimals, not joined to other digits by a
 * separator, and a whole part that is not shaped like an Indian mobile number (so `9000000008.0`, `98765.43210`, `+91 98765.43210`
 * and `555.123.4567` stay phone numbers). This runs in every personal-data scan of a config export, not only in tests.
 */
const DECIMAL_AMOUNT = /(?<![\d.+][\s().-]?)(?!(?:91|0)?[6-9]\d{9}\.)\d+\.\d{1,2}(?![\d.])/g;
const hasPhone = (t: string): boolean =>
  (t.replace(DATE_LIKE, ' ').replace(REF_LIKE, ' ').replace(DECIMAL_AMOUNT, ' ').match(PHONE_IN) ?? []).some((m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 10 && !(digits === m && EPOCH.test(m));
  });
const numberIsPhone = (n: number): boolean => Number.isSafeInteger(n) && (() => { const d = String(Math.abs(n)); return d.length >= 10 && !EPOCH.test(d); })();
const KEY_PLACEHOLDER = '<key>';
interface ScanMode {
  /** Also an email address or a phone number (not only an internal id). */
  personal: boolean;
  /** Also a number shaped like a phone number (sample data only: a rule may compare against any number). */
  numbers?: boolean;
  /** Only report oversized strings and keys (the pre-pass before masking). */
  lengthOnly?: boolean;
}
const textBad = (t: string, m: ScanMode, max: number): boolean =>
  t.length > max || (!m.lengthOnly && (UUID_IN.test(t) || (m.personal && (hasEmail(t) || hasPhone(t)))));
/**
 * Paths (as segments) of values in `v` that are oversized or look like an internal id (`personal`: also an email address or a phone
 * number). Object keys are scanned too; a key that is flagged shows as `<key>` in every path below it, so a path never echoes a value.
 */
export function sensitiveIn(v: unknown, mode: ScanMode, path: string[] = [], depth = 0, out: string[][] = []): string[][] {
  if (typeof v === 'string') {
    if (textBad(v, mode, MAX_FREE_STRING)) out.push(path);
  } else if (typeof v === 'number') {
    if (mode.numbers === true && !mode.lengthOnly && numberIsPhone(v)) out.push(path);
  } else if (v !== null && typeof v === 'object' && depth < 64) {
    if (Array.isArray(v)) v.forEach((x, i) => sensitiveIn(x, mode, [...path, String(i)], depth + 1, out));
    else {
      for (const [k, x] of Object.entries(v)) {
        const bad = textBad(k, mode, MAX_FREE_KEY);
        const here = [...path, bad ? KEY_PLACEHOLDER : k];
        if (bad) out.push(here);
        sensitiveIn(x, mode, here, depth + 1, out);
      }
    }
  }
  return out;
}
const dotted = (prefix: string, segs: string[]): string => [...(prefix === '' ? [] : [prefix]), ...segs].join('.');
/** Values that must be KEYS (roles, tables, columns, states, transitions): an internal id passed instead of a key. Returns segment paths from the document root. */
function idsInKeys(e: WorkflowExtras): string[][] {
  const out: string[][] = [];
  const chk = (path: (string | number)[], val: string | null | undefined): void => {
    if (typeof val === 'string' && (UUID_IN.test(val) || val.length > MAX_FREE_KEY)) out.push(path.map(String));
  };
  (e.invokers ?? []).forEach((v, i) => { chk(['invokers', i, 'key'], v.key); chk(['invokers', i, 'signalTransitionKey'], v.signalTransitionKey); chk(['invokers', i, 'tableKey'], v.tableKey); });
  if (e.binding) { chk(['binding', 'table'], e.binding.table); chk(['binding', 'statusColumn'], e.binding.statusColumn); }
  (e.access ?? []).forEach((a, i) => chk(['access', i, 'role'], a.role));
  (e.transitionAccess ?? []).forEach((a, i) => {
    chk(['transitionAccess', i, 'transition'], a.transition);
    a.allowedRoles.forEach((r, j) => chk(['transitionAccess', i, 'allowedRoles', j], r));
    a.escalationRoles.forEach((r, j) => chk(['transitionAccess', i, 'escalationRoles', j], r));
    chk(['transitionAccess', i, 'fourEyes', 'notActorOf'], a.fourEyes?.notActorOf);
  });
  (e.stateLocks ?? []).forEach((l, i) => { chk(['stateLocks', i, 'state'], l.state); chk(['stateLocks', i, 'column'], l.column); });
  (e.samples ?? []).forEach((x, i) => { chk(['samples', i, 'transitionKey'], x.transitionKey); x.actor.roles.forEach((r, j) => chk(['samples', i, 'actor', 'roles', j], r)); });
  return out;
}
/** A sample actor id is a plain label (a role-like word), never an email or a uuid. */
const LABEL = /^[A-Za-z][A-Za-z0-9_-]{0,99}$/;
const SampleActorDoc = z.strictObject({ id: z.string().regex(LABEL).refine((x) => !UUID_IN.test(x), 'not a label').optional(), roles: z.array(z.string().min(1).max(100)).max(50) });

const InvokerDoc = z.strictObject({
  /** Unique within the workflow; invokers have no key of their own in the database, so the caller derives a stable one. */
  key: keyStr,
  kind: InvokerKindEnum,
  mode: InvokerModeEnum,
  /** Secrets (webhook secret, hash) are removed, other secret-looking values masked. */
  config: obj,
  inputMapping: obj.nullable(),
  signalTransitionKey: keyStr.nullable(),
  tableKey: keyStr.nullable(),
  enabled: z.boolean(),
});
/** `workflow_access` is one row per role with four flags; the document lists the flags that are set. */
const AccessActionEnum = z.enum(['design', 'publish', 'start', 'view_runs']);
const AccessDoc = z.strictObject({
  role: keyStr,
  /** Sorted, no repeats. */
  actions: z.array(AccessActionEnum).max(4),
  /** The row rule a `start` is checked against. */
  startCondition: rule.optional(),
});
const TransitionAccessDoc = z.strictObject({
  transition: keyStr,
  allowedRoles: z.array(z.string()),
  condition: rule,
  requireAssignee: z.boolean(),
  fourEyes: z.strictObject({ notActorOf: keyStr }).nullable(),
  escalateAfterHours: z.number().int().nullable(),
  escalationRoles: z.array(z.string()),
});
const StateLockDoc = z.strictObject({ state: keyStr, column: keyStr, level: z.enum(['read', 'hidden']) });
const SampleDoc = z.strictObject({
  name: z.string().trim().min(1).max(80),
  transitionKey: keyStr,
  input: obj,
  /** Roles and a plain label only: attributes can hold personal data and are never exported. */
  actor: SampleActorDoc,
  /** Only columns the caller allowed (`sampleColumns`), masked like any free-form bag. */
  rowSnapshot: obj.nullable(),
  expected: WorkflowSampleExpectedSchema,
});

export const WorkflowExportDocSchema = z
  .strictObject({
    format: z.literal('wb.workflow'),
    formatVersion: z.union([z.literal(1), z.literal(2)]),
    workflow: z.strictObject({
      key: keyStr,
      name: z.string().trim().min(1),
      description: z.string().nullable(),
      correlationPath: z.string().nullable(),
    }),
    version: z.strictObject({
      inputSchema: obj,
      runVariablesSchema: obj,
      startFormKey: z.string().nullable(),
      startChecks: z.array(NamedCheckSchema),
      startEffects: z.array(CommitEffectSchema).max(MAX_COMMIT_EFFECTS),
    }),
    states: z.array(StateDoc).max(MAX_STATES),
    transitions: z.array(TransitionDoc).max(MAX_TRANSITIONS),
    emitters: z.array(EmitterDoc).max(MAX_EMITTERS),
    timers: z.array(TimerDoc).max(MAX_TIMERS),
    // v2 only
    invokers: z.array(InvokerDoc).max(MAX_INVOKERS).optional(),
    binding: z.strictObject({ table: keyStr, statusColumn: keyStr }).nullable().optional(),
    access: z.array(AccessDoc).max(MAX_ACCESS).optional(),
    transitionAccess: z.array(TransitionAccessDoc).max(MAX_TRANSITIONS).optional(),
    stateLocks: z.array(StateLockDoc).max(MAX_STATE_LOCKS).optional(),
    samples: z.array(SampleDoc).max(WORKFLOW_SAMPLES_MAX).optional(),
  })
  .superRefine((d, ctx) => {
    const bad = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    if (d.formatVersion === 1) {
      for (const f of ['invokers', 'binding', 'access', 'transitionAccess', 'stateLocks', 'samples'] as const) if (d[f] !== undefined) bad([f], `${f} needs formatVersion 2`);
    }
    // the type schemas are exported raw and legitimately nest deeper (2 levels per property); they get their own, wider bound
    const shallow = { ...d, version: { ...d.version, inputSchema: null, runVariablesSchema: null }, transitions: d.transitions.map((t) => ({ ...t, inputSchema: null })) };
    if (jsonDepth([d.version.inputSchema, d.version.runVariablesSchema, ...d.transitions.map((t) => t.inputSchema)]) > MAX_SCHEMA_DEPTH) return bad(['version'], `a type schema is nested deeper than ${MAX_SCHEMA_DEPTH} levels`);
    if (jsonDepth(shallow) > MAX_DOC_DEPTH) return bad([], `nested deeper than ${MAX_DOC_DEPTH} levels`);
    const dup = (xs: { key: string }[], where: string) =>
      xs.forEach((x, i) => xs.findIndex((y) => y.key === x.key) !== i && bad([where, i, 'key'], `duplicate key ${x.key}`));
    dup(d.states, 'states');
    dup(d.transitions, 'transitions');
    dup(d.timers.map((t) => ({ key: `${t.stateKey}/${t.key}` })), 'timers');
    if (d.states.filter((s) => s.kind === 'initial').length > 1) bad(['states'], 'at most one initial state');
    const states = new Set(d.states.map((s) => s.key));
    const transitions = new Set(d.transitions.map((t) => t.key));
    d.transitions.forEach((t, i) => {
      if (t.fromStateKey !== null && !states.has(t.fromStateKey)) bad(['transitions', i, 'fromStateKey'], `unknown state ${t.fromStateKey}`);
      if (!states.has(t.toStateKey)) bad(['transitions', i, 'toStateKey'], `unknown state ${t.toStateKey}`);
    });
    d.emitters.forEach((e, i) => {
      if (e.stateKey !== null && !states.has(e.stateKey)) bad(['emitters', i, 'stateKey'], `unknown state ${e.stateKey}`);
      if (e.transitionKey !== null && !transitions.has(e.transitionKey)) bad(['emitters', i, 'transitionKey'], `unknown transition ${e.transitionKey}`);
    });
    d.transitions.forEach((t, i) => {
      const f = t.onPrecheckFailure?.fireTransition;
      if (f !== undefined && !transitions.has(f)) bad(['transitions', i, 'onPrecheckFailure', 'fireTransition'], `unknown transition ${f}`);
    });
    d.emitters.forEach((e, i) => {
      const f = e.onFailure?.fireTransition;
      if (f !== undefined && !transitions.has(f)) bad(['emitters', i, 'onFailure', 'fireTransition'], `unknown transition ${f}`);
    });
    d.timers.forEach((t, i) => {
      if (t.transitionKey !== null && !transitions.has(t.transitionKey)) bad(['timers', i, 'transitionKey'], `unknown transition ${t.transitionKey}`);
      if (!states.has(t.stateKey)) bad(['timers', i, 'stateKey'], `unknown state ${t.stateKey}`);
    });
    (d.access ?? []).forEach((a, i) => new Set(a.actions).size !== a.actions.length && bad(['access', i, 'actions'], 'duplicate action'));
    // free-form fields hold no internal id (map tables / syncs to keys), and sample data no email, phone number or id
    (d.invokers ?? []).forEach((v, i) => {
      for (const f of ['config', 'inputMapping'] as const) for (const p of sensitiveIn(v[f], { personal: false })) bad(['invokers', i, f, ...p], 'an internal id or an oversized value');
    });
    (d.samples ?? []).forEach((x, i) => {
      for (const f of ['input', 'rowSnapshot'] as const) for (const p of sensitiveIn(x[f], { personal: true, numbers: true })) bad(['samples', i, f, ...p], 'an id, personal value or oversized value');
      if (sensitiveIn(x.name, { personal: true }).length > 0) bad(['samples', i, 'name'], 'an id or personal value');
    });
    (d.access ?? []).forEach((a, i) => {
      for (const p of sensitiveIn(a.startCondition, { personal: true })) bad(['access', i, 'startCondition', ...p], 'an id or personal value');
    });
    (d.transitionAccess ?? []).forEach((a, i) => {
      for (const p of sensitiveIn(a.condition, { personal: true })) bad(['transitionAccess', i, 'condition', ...p], 'an id or personal value');
    });
    for (const p of idsInKeys(d)) bad(p, 'an id where a key is expected');
    dup(d.invokers ?? [], 'invokers');
    dup((d.access ?? []).map((a) => ({ key: a.role })), 'access');
    dup((d.transitionAccess ?? []).map((a) => ({ key: a.transition })), 'transitionAccess');
    dup((d.stateLocks ?? []).map((l) => ({ key: `${l.state}/${l.column}` })), 'stateLocks');
    dup((d.samples ?? []).map((x) => ({ key: x.name })), 'samples');
    (d.invokers ?? []).forEach((v, i) => {
      if (v.signalTransitionKey !== null && !transitions.has(v.signalTransitionKey)) bad(['invokers', i, 'signalTransitionKey'], `unknown transition ${v.signalTransitionKey}`);
    });
    (d.transitionAccess ?? []).forEach((a, i) => {
      if (!transitions.has(a.transition)) bad(['transitionAccess', i, 'transition'], `unknown transition ${a.transition}`);
    });
    (d.stateLocks ?? []).forEach((l, i) => {
      if (!states.has(l.state)) bad(['stateLocks', i, 'state'], `unknown state ${l.state}`);
    });
    (d.samples ?? []).forEach((x, i) => {
      if (!transitions.has(x.transitionKey)) bad(['samples', i, 'transitionKey'], `unknown transition ${x.transitionKey}`);
    });
  });
export type WorkflowExportDoc = z.infer<typeof WorkflowExportDocSchema>;
export type WorkflowExportDocV2 = Omit<WorkflowExportDoc, 'formatVersion'> & { formatVersion: 2 };
/** What `rowsToDoc` adds for formatVersion 2; the caller reads them from the database and gives them by key. */
export type WorkflowExtras = Pick<WorkflowExportDocV2, 'invokers' | 'binding' | 'access' | 'transitionAccess' | 'stateLocks' | 'samples'>;

export interface ExportSource {
  workflow: { key: string; name: string; description: string | null; correlation_path: string | null };
  rows: GraphRows;
  /** form id → form key, for every form the graph refers to. */
  formKeys: Map<string, string>;
  /** function id → key and table id → key, for every function / table the graph refers to. */
  functionKeys: Map<string, string>;
  tableKeys: Map<string, string>;
}

const isFnRef = (v: unknown): v is { functionId: string; bindings: unknown[] } =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && typeof (v as { functionId?: unknown }).functionId === 'string' && Array.isArray((v as { bindings?: unknown }).bindings);

/** Rewrites every function ref in `v` (id ↔ key via `f`) and drops its pinned version (it belongs to the source workspace; publish re-pins). */
const mapBindingTables = (bindings: unknown[], t: (id: string) => string): unknown[] =>
  bindings.map((b) => {
    const x = b as { table?: unknown; tables?: unknown };
    return {
      ...(b as object),
      ...(typeof x.table === 'string' && x.table !== '' ? { table: t(x.table) } : {}),
      ...(Array.isArray(x.tables) ? { tables: x.tables.map((id) => (typeof id === 'string' && id !== '' ? t(id) : id)) } : {}),
    };
  });
/** `t` also rewrites the table ids / keys in the bindings of each function ref. */
export const mapFnRefs = <T>(v: T, f: (id: string) => string, t: (id: string) => string = (x) => x): T => {
  if (Array.isArray(v)) return v.map((x) => mapFnRefs(x, f, t)) as unknown as T;
  if (v === null || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  const out = Object.fromEntries(Object.entries(o).map(([k, x]) => [k, mapFnRefs(x, f, t)]));
  return (isFnRef(v) ? { ...out, functionId: f(v.functionId), versionId: null, bindings: mapBindingTables(out.bindings as unknown[], t) } : out) as T;
};
const collectFnIds = (v: unknown, into: Set<string>, tables?: Set<string>): void => {
  if (Array.isArray(v)) v.forEach((x) => collectFnIds(x, into, tables));
  else if (v !== null && typeof v === 'object') {
    if (isFnRef(v)) {
      into.add(v.functionId);
      mapBindingTables(v.bindings, (id) => (tables?.add(id), id));
    }
    Object.values(v as Record<string, unknown>).forEach((x) => collectFnIds(x, into, tables));
  }
};
type Effect = { kind?: string; table?: string; effect?: Effect };
/** An effect and the inner effect of a `for_each` (which names the table; the loop itself has `table: ''`). */
const withInner = (e: Effect): { table: string }[] => (e.effect !== undefined && e.effect !== null && typeof e.effect === 'object' ? [e as { table: string }, ...withInner(e.effect)] : [e as { table: string }]);
export const mapEffectTables = (effects: unknown, f: (id: string) => string): unknown =>
  Array.isArray(effects)
    ? effects.map((e: Effect): Effect => {
        const own = typeof e.table === 'string' && e.table !== '' ? { ...e, table: f(e.table) } : e;
        return own.effect !== undefined && own.effect !== null && typeof own.effect === 'object' ? { ...own, effect: (mapEffectTables([own.effect], f) as Effect[])[0]! } : own;
      })
    : effects;

/** Values of an effect and a fired transition's input are free-form bags (masked as one); the rest of the effect is a structure. */
export const maskEffects = (effects: unknown): unknown =>
  Array.isArray(effects)
    ? effects.map((e) => ({
        ...maskDeep(e, false),
        ...(e.values === undefined ? {} : { values: maskDeep(e.values, true) }),
        ...(e.input === undefined ? {} : { input: maskDeep(e.input, true) }),
        ...(e.effect !== undefined && e.effect !== null && typeof e.effect === 'object' ? { effect: (maskEffects([e.effect]) as unknown[])[0] } : {}),
      }))
    : effects;
const maskPreCalls = (preCalls: unknown): unknown =>
  Array.isArray(preCalls) ? preCalls.map((p) => ({ ...maskDeep(p, false), inputs: maskDeep(p.inputs, true) })) : preCalls;

/** Every function / table id the graph refers to (to look their keys up). */
export function refIdsOf(rows: GraphRows): { functions: string[]; tables: string[] } {
  const fns = new Set<string>();
  const bindingTables = new Set<string>();
  collectFnIds([rows.version.start_checks, rows.version.start_effects, rows.transitions.map((t) => [t.checks, t.transforms, t.commit_effects]), rows.emitters.map((e) => e.transform)], fns, bindingTables);
  const effects = [rows.version.start_effects, ...rows.transitions.map((t) => t.commit_effects)].flatMap((x) => (Array.isArray(x) ? (x as Effect[]) : []));
  return { functions: [...fns], tables: [...new Set([...bindingTables, ...effects.flatMap(withInner).flatMap((e) => (typeof e.table === 'string' && e.table !== '' ? [e.table] : []))])] };
}

/** Form ids the graph refers to (to look their keys up). */
export const formIdsOf = (rows: GraphRows): string[] =>
  [...new Set([rows.version.start_form_id, ...rows.transitions.map((t) => t.form_id)].filter((x): x is string => x !== null))];

/** An invoker config for a file: webhook secrets and their hash are removed (not masked), anything else secret-looking is masked. */
/** Whole secret-like names (`secret`, `webhookSecret`, `secret_hash`, `hasSecret`); `secretary` and `secretQuestion` stay. */
const SECRET_NAME = /secret(hash|key|token|value)?$/;
const dropSecrets = (v: unknown, depth = 0): unknown => {
  if (v === null || typeof v !== 'object' || depth >= MAX_DOC_DEPTH) return v;
  if (Array.isArray(v)) return v.map((x) => dropSecrets(x, depth + 1));
  return Object.fromEntries(Object.entries(v).filter(([k]) => !SECRET_NAME.test(k.toLowerCase().replace(/[^a-z0-9]/g, ''))).map(([k, x]) => [k, dropSecrets(x, depth + 1)]));
};
/** A typed validation error (`validation_failed`, HTTP 422) carrying the paths that were refused, never their values. */
const refuse = (paths: string[][], prefix: string, what: string): void => {
  if (paths.length === 0) return;
  const list = paths.map((p) => dotted(prefix, p));
  throw new PlatformError('validation_failed', `export refused: ${what} at ${list.join(', ')}`, { paths: list });
};
/**
 * The extras as they may leave the workspace. Invoker config: secrets removed or masked, no internal id (callers map tables and syncs to keys).
 * Samples: row snapshot only for `sampleColumns` (none given: dropped); actor reduced to roles and a plain-label id; an email-, phone- or
 * uuid-shaped value in a sample is refused, so sample inputs must be fictional. Errors name paths, never values.
 */
const maskExtras = (e: WorkflowExtras, sampleColumns: ReadonlySet<string> | undefined): WorkflowExtras => {
  refuse(idsInKeys(e), '', 'an id where a key is expected');
  return {
    ...e,
    ...(e.invokers === undefined ? {} : {
      invokers: e.invokers.map((v, i) => {
        const cfg = dropSecrets(v.config);
        refuse(sensitiveIn(cfg, { personal: false, lengthOnly: true }), `invokers[${i}].config`, 'an oversized value');
        refuse(sensitiveIn(v.inputMapping, { personal: false, lengthOnly: true }), `invokers[${i}].inputMapping`, 'an oversized value');
        const out = { ...v, config: maskDeep(cfg, true) as never, inputMapping: maskDeep(v.inputMapping, false) };
        refuse(sensitiveIn(out.config, { personal: false }), `invokers[${i}].config`, 'an internal id');
        refuse(sensitiveIn(out.inputMapping, { personal: false }), `invokers[${i}].inputMapping`, 'an internal id');
        return out;
      }),
    }),
    ...(e.access === undefined ? {} : {
      access: e.access.map((a, i) => {
        const startCondition = a.startCondition === undefined ? undefined : maskDeep(a.startCondition, false);
        refuse(sensitiveIn(startCondition, { personal: true }), `access[${i}].startCondition`, 'an id or personal value');
        return { ...a, actions: [...new Set(a.actions)].sort(), ...(startCondition === undefined ? {} : { startCondition }) };
      }),
    }),
    ...(e.transitionAccess === undefined ? {} : {
      transitionAccess: e.transitionAccess.map((a, i) => {
        const condition = maskDeep(a.condition, false);
        refuse(sensitiveIn(condition, { personal: true }), `transitionAccess[${i}].condition`, 'an id or personal value');
        return { ...a, condition };
      }),
    }),
    ...(e.samples === undefined ? {} : {
      samples: e.samples.map((x, i) => {
        const actorId = x.actor.id;
        if (actorId !== undefined && UUID_IN.test(actorId)) refuse([['id']], `samples[${i}].actor`, 'an internal id');
        refuse(sensitiveIn(x.name, { personal: true }), `samples[${i}].name`, 'an id or personal value');
        const snapshot = x.rowSnapshot === null || sampleColumns === undefined ? null : Object.fromEntries(Object.entries(x.rowSnapshot).filter(([c]) => sampleColumns.has(c)));
        const lengths = { personal: false, lengthOnly: true };
        refuse(sensitiveIn(x.input, lengths), `samples[${i}].input`, 'an oversized value');
        refuse(sensitiveIn(snapshot, lengths), `samples[${i}].rowSnapshot`, 'an oversized value');
        const out = {
          name: x.name,
          transitionKey: x.transitionKey,
          input: maskDeep(x.input, true),
          actor: { ...(actorId !== undefined && LABEL.test(actorId) ? { id: actorId } : {}), roles: x.actor.roles },
          rowSnapshot: snapshot === null ? null : maskDeep(snapshot, true),
          expected: x.expected,
        };
        const mode = { personal: true, numbers: true };
        refuse(sensitiveIn(out.input, mode), `samples[${i}].input`, 'an id or personal value');
        refuse(sensitiveIn(out.rowSnapshot, mode), `samples[${i}].rowSnapshot`, 'an id or personal value');
        return out;
      }),
    }),
  };
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `sampleColumns`: the column keys a sample's row snapshot may carry (the caller leaves out personal, masked and hidden ones); without it snapshots are dropped. */
export function rowsToDoc({ workflow, rows, formKeys, functionKeys, tableKeys, extras, sampleColumns }: ExportSource & { extras?: WorkflowExtras; sampleColumns?: readonly string[] }): WorkflowExportDoc {
  // a deleted function / table has no key: '' (import lists it as unresolved)
  const fnKey = (id: string) => functionKeys.get(id) ?? '';
  const tblKey = (id: string) => tableKeys.get(id) ?? '';
  // the table of a function binding is a key (the runtime resolves it by key): written as it is; an id (an older import) goes to its key; an id nothing holds is ''
  const bindKey = (v: string) => tableKeys.get(v) ?? (UUID_RE.test(v) ? '' : v);
  const refs = <T>(v: T): T => maskDeep(mapFnRefs(v, fnKey, bindKey), false);
  const stateKey = new Map(rows.states.map((s) => [s.id, s.key]));
  const transitionKey = new Map(rows.transitions.map((t) => [t.id, t.key]));
  const formKey = (id: string | null) => (id === null ? null : (formKeys.get(id) ?? null));
  const sk = (id: string | null) => (id === null ? null : (stateKey.get(id) ?? null));
  const v = rows.version;
  return {
    format: 'wb.workflow',
    formatVersion: extras === undefined ? 1 : 2,
    workflow: { key: workflow.key, name: workflow.name, description: workflow.description, correlationPath: workflow.correlation_path },
    version: {
      inputSchema: v.input_schema as never,
      runVariablesSchema: v.run_variables_schema as never,
      startFormKey: formKey(v.start_form_id),
      startChecks: refs(v.start_checks) as never,
      startEffects: maskEffects(mapEffectTables(mapFnRefs(v.start_effects, fnKey, bindKey), tblKey)) as never,
    },
    states: rows.states.map((s) => ({ key: s.key, name: s.name, kind: s.kind as never, position: s.position, waitsForSignal: s.waits_for_signal, color: s.color, assigneeRule: (s.assignee_rule as AssigneeRule | null) ?? null })),
    transitions: rows.transitions.map((t) => ({
      key: t.key,
      name: t.name,
      fromStateKey: sk(t.from_state_id),
      toStateKey: sk(t.to_state_id) as string,
      formKey: formKey(t.form_id),
      inputSchema: t.input_schema,
      isAutomatic: t.is_automatic,
      priority: t.priority,
      checks: refs(t.checks) as never,
      preCalls: maskPreCalls(t.pre_calls) as never,
      transforms: refs(t.transforms) as never,
      mappings: (t.mappings !== null && typeof t.mappings === 'object' && !Array.isArray(t.mappings) ? t.mappings : {}) as never,
      allowedRoles: t.allowed_roles,
      condition: maskDeep(t.condition, false) as never,
      hubScope: maskDeep(t.hub_scope, false) as never,
      requireAssignee: t.require_assignee,
      fourEyes: t.four_eyes,
      escalateAfterHours: t.escalate_after_hours,
      escalationRoles: t.escalation_roles,
      onPrecheckFailure: t.on_precheck_failure as never,
      readAs: t.read_as as never,
      commitEffects: maskEffects(mapEffectTables(mapFnRefs(t.commit_effects, fnKey, bindKey), tblKey)) as never,
      systemOnly: t.system_only,
      bulkCapable: t.bulk_capable,
      optional: t.optional,
    })),
    emitters: rows.emitters.map((e) => ({
      emitOn: e.emit_on as never,
      stateKey: sk(e.state_id),
      transitionKey: e.transition_id === null ? null : (transitionKey.get(e.transition_id) ?? null),
      target: e.target as never,
      config: maskDeep(e.config, true) as never,
      condition: maskDeep(e.condition, false) as never,
      payloadMapping: maskDeep(e.payload_mapping, true) as never,
      retry: e.retry as never,
      onFailure: e.on_failure as never,
      writeBack: maskDeep(e.write_back, false) as never,
      transform: refs(e.transform) as never,
      enabled: e.enabled,
      position: e.position,
    })),
    // `escalate:<transition>` timers are rebuilt by publish from `escalateAfterHours`, which the document carries
    timers: rows.timers.filter((t) => !t.key.startsWith('escalate:')).map((t) => ({
      key: t.key,
      stateKey: sk(t.state_id) as string,
      afterMinutes: t.after_minutes,
      businessHours: t.business_hours,
      action: t.action as never,
      transitionKey: t.transition_key,
      roles: t.roles,
      channel: t.channel as never,
    })),
    ...(extras === undefined ? {} : maskExtras(extras, sampleColumns === undefined ? undefined : new Set(sampleColumns))),
  };
}

/**
 * The raw rows `GraphRepo.insertDraft` copies from. Ids are synthetic (`s:<key>`), workspace and version ids are blank
 * (insertDraft replaces them); a form key not in `formIds` becomes null (the form does not exist here).
 */
export interface ImportLookups {
  functions: Map<string, string>;
  tables: Map<string, string>;
}
/** The id no row has: a ref that did not resolve points here, so validate / publish say "no longer exists" instead of failing on a bad uuid. */
export const UNRESOLVED_ID = '00000000-0000-0000-0000-000000000000';

/**
 * What importing a document leaves for the author to do. `known` (the target workspace's form keys and role keys) adds
 * `dropped`: forms that were not found here (the ref became null) and role keys that do not exist here (removed from
 * transition, escalation, precheck-notify and timer role lists). Without `known` nothing is claimed (`dropped` is empty).
 */
export function importReport(
  doc: WorkflowExportDoc,
  lookups: ImportLookups,
  known?: { forms: Set<string>; roles: Set<string> },
): { maskedPaths: string[]; unresolved: string[]; foreignIds: string[]; dropped: string[] } {
  const unresolved = new Set<string>();
  const note = (kind: string, key: string, m: Map<string, string>) => (m.has(key) ? key : (unresolved.add(`${kind} '${key}'`), key));
  mapFnRefs(
    [doc.version.startChecks, doc.version.startEffects, doc.transitions.map((t) => [t.checks, t.transforms, t.commitEffects]), doc.emitters.map((e) => e.transform)],
    (k) => note('function', k, lookups.functions),
    (k) => (k === '' ? k : note('table', k, lookups.tables)),
  );
  for (const e of [...doc.version.startEffects, ...doc.transitions.flatMap((t) => t.commitEffects)].flatMap((x) => withInner(x as Effect))) if (e.table !== '') note('table', e.table, lookups.tables);
  const free = { emitters: doc.emitters.map((e) => [e.config, e.payloadMapping, e.writeBack, e.condition, e.transform]), transitions: doc.transitions.map((t) => [t.preCalls, t.commitEffects, t.condition, t.hubScope, t.checks, t.transforms, t.mappings]), startEffects: doc.version.startEffects, startChecks: doc.version.startChecks };
  const dropped = new Set<string>();
  if (known) {
    for (const f of [doc.version.startFormKey, ...doc.transitions.map((t) => t.formKey)]) if (f !== null && !known.forms.has(f)) dropped.add(`form '${f}'`);
    const notify = (t: WorkflowExportDoc['transitions'][number]): string[] => (Array.isArray(t.onPrecheckFailure?.notify) ? t.onPrecheckFailure.notify : []);
    const roles = [...doc.transitions.flatMap((t) => [...t.allowedRoles, ...t.escalationRoles, ...notify(t)]), ...doc.timers.flatMap((t) => t.roles), ...doc.states.flatMap((s) => (s.assigneeRule === null ? [] : [s.assigneeRule.roleKey, s.assigneeRule.onEmpty.kind === 'role' ? s.assigneeRule.onEmpty.roleKey : undefined].filter((k): k is string => k !== undefined)))];
    for (const k of roles) if (!known.roles.has(k)) dropped.add(`role '${k}'`);
  }
  return { maskedPaths: maskedIn(doc), unresolved: [...unresolved].sort(), foreignIds: uuidsIn(free), dropped: [...dropped].sort() };
}

/** Function and table keys a document refers to (to look their ids up in the target workspace). */
export function importReportKeys(doc: WorkflowExportDoc): { functions: string[]; tables: string[] } {
  const fns = new Set<string>();
  const bindingTables = new Set<string>();
  collectFnIds([doc.version.startChecks, doc.version.startEffects, doc.transitions.map((t) => [t.checks, t.transforms, t.commitEffects]), doc.emitters.map((e) => e.transform)], fns, bindingTables);
  const effectTables = [...doc.version.startEffects, ...doc.transitions.flatMap((t) => t.commitEffects)].flatMap((x) => withInner(x as Effect)).flatMap((e) => (e.table !== '' ? [e.table] : []));
  const tables = [...bindingTables, ...effectTables];
  return { functions: [...fns].filter((k) => k !== ''), tables: [...new Set(tables)].filter((k) => k !== '') };
}

export function docToRows(doc: WorkflowExportDoc, formIds: Map<string, string>, lookups?: ImportLookups): GraphRows {
  // formatVersion 2 extras (invokers, binding, access, locks, samples) are parsed and validated but NOT imported yet: this builds only what v1 did.
  const fnId = (k: string) => (lookups ? (lookups.functions.get(k) ?? UNRESOLVED_ID) : k);
  const tblId = (k: string) => (lookups ? (lookups.tables.get(k) ?? UNRESOLVED_ID) : k);
  // the table of a function binding stays a KEY: the runtime (binding resolver, start checks, read-as detection) looks it up by key. Only the tables of effects are ids.
  const fx = <T>(v: T): T => mapFnRefs(v, fnId);
  const form = (k: string | null) => (k === null ? null : (formIds.get(k) ?? null));
  const sid = (k: string | null) => (k === null ? null : `s:${k}`);
  const now = new Date(0);
  const common = { workspace_id: '', version_id: '', created_at: now };
  const j = (x: Json) => x as never;
  return {
    version: {
      ...common,
      id: '',
      workflow_id: '',
      version: 0,
      status: 'draft',
      published_at: null,
      published_by: null,
      input_schema: j(doc.version.inputSchema ?? {}),
      run_variables_schema: j(doc.version.runVariablesSchema ?? {}),
      start_form_id: form(doc.version.startFormKey),
      start_form_version_id: null,
      start_checks: j(fx(doc.version.startChecks)),
      start_effects: j(mapEffectTables(fx(doc.version.startEffects), tblId)),
    },
    states: doc.states.map((s) => ({ ...common, id: `s:${s.key}`, key: s.key, name: s.name, kind: s.kind, position: j(s.position), waits_for_signal: s.waitsForSignal, color: s.color, assignee_rule: j(s.assigneeRule) })),
    transitions: doc.transitions.map((t) => ({
      ...common,
      id: `t:${t.key}`,
      key: t.key,
      name: t.name,
      from_state_id: sid(t.fromStateKey),
      to_state_id: `s:${t.toStateKey}`,
      form_id: form(t.formKey),
      form_version_id: null,
      input_schema: j(t.inputSchema),
      is_automatic: t.isAutomatic,
      priority: t.priority,
      checks: j(fx(t.checks)),
      pre_calls: j(t.preCalls ?? []),
      transforms: j(fx(t.transforms)),
      mappings: j(t.mappings ?? []),
      allowed_roles: t.allowedRoles,
      condition: j(t.condition),
      hub_scope: j(t.hubScope),
      require_assignee: t.requireAssignee,
      four_eyes: j(t.fourEyes),
      escalate_after_hours: t.escalateAfterHours,
      escalation_roles: t.escalationRoles,
      on_precheck_failure: j(t.onPrecheckFailure),
      read_as: t.readAs,
      commit_effects: j(mapEffectTables(fx(t.commitEffects), tblId)),
      system_only: t.systemOnly,
      bulk_capable: t.bulkCapable,
      optional: t.optional,
    })),
    emitters: doc.emitters.map((e, i) => ({
      ...common,
      id: `e:${i}`,
      emit_on: e.emitOn,
      state_id: sid(e.stateKey),
      transition_id: e.transitionKey === null ? null : `t:${e.transitionKey}`,
      target: e.target,
      config: j(e.config ?? {}),
      condition: j(e.condition),
      payload_mapping: j(e.payloadMapping),
      retry: j(e.retry),
      on_failure: j(e.onFailure),
      write_back: j(e.writeBack),
      transform: j(fx(e.transform)),
      // a masked secret was not exported: the emitter stays off until the author fills the value in
      enabled: e.enabled && maskedIn(e).length === 0,
      position: e.position,
    })),
    timers: doc.timers.map((t, i) => ({
      ...common,
      id: `tm:${i}`,
      state_id: `s:${t.stateKey}`,
      key: t.key,
      after_minutes: t.afterMinutes,
      business_hours: t.businessHours,
      action: t.action,
      transition_key: t.transitionKey,
      roles: t.roles,
      channel: t.channel,
    })),
  };
}
