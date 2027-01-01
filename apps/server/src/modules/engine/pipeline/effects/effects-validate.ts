import { type ColumnDTO, type CommitEffect, FOR_EACH_INNER_KINDS, FOR_EACH_MAX, FOR_EACH_ROOT_NAMES, fromColumns, isUuid, type Problem, type TypeIssue, type TypeSchema } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { isExprValue } from '../../../../common/expr-value';
import { emitterRootSchema } from '../../graph-check';
import type { GraphSnapshot } from '../../graph.repo';
import { checkMapping, inferMappingSchema } from '../../typing';
import { splitChecks } from '../stages/checks.stage';
import { isObject } from '../../../../common/is-object';
import { EMPTY_LEDGER_ENV, isLedgerPost, ledgerPostRefProblems, ledgerPostShapeProblems, type LedgerEnv } from '../../../ledger/ledger-post-validate';

// Design-time checks of `commitEffects` and `system_only` transitions (Task 12b, R3/R23, 02 rev 5): pure over the graph and
// the facts `ValidateService` loads into `EffectsEnv`. Runs in `validateGraph`, so `/validate` and publish both see it.

/** Effects per fired transition tree (the transition's own plus everything it fires, recursively). */
export const MAX_EFFECTS = 10;
/** Fired-transition depth; the transition itself is depth 0. */
export const MAX_FIRE_DEPTH = 3;
/** The pseudo transition key of a start's effects in a chain identity (`<workflowId>:@start`); no real transition key can start with `@`. */
export const START_KEY = '@start';

export interface EffectTable {
  id: string;
  key: string;
  archived: boolean;
  columns: ColumnDTO[];
}

/** The part of a published transition an effect chain looks at. */
export interface EffectTransition {
  key: string;
  systemOnly: boolean;
  hasForm: boolean;
  hasPreCalls: boolean;
  hasTransforms: boolean;
  commitEffects: CommitEffect[];
  /** The transition's input schema: what `fire_transition.input` is checked against (a fired transition has no form). */
  inputSchema?: TypeSchema | null;
}

/** A workflow bound to a table, as of its CURRENT published version. */
export interface EffectWorkflow {
  workflowId: string;
  workflowKey: string;
  transitions: EffectTransition[];
  /** (Review B2) The binding's `start_policy = 'on_create'`: a row created in its table starts this workflow, whose start effects then run. */
  onCreate?: boolean;
  /** The binding's start effects (the ones an `on_create` start runs). */
  startEffects?: CommitEffect[];
}

export interface EffectsEnv {
  /** Live and archived tables the graph's effects (and the effects of what they fire) name, by table id. An id that is absent names no table of the workspace. */
  tables: Map<string, EffectTable>;
  /** Table id → the workflows bound to it (each with its published transitions; a bound workflow without a published version is absent). */
  bound: Map<string, EffectWorkflow[]>;
  /** The workspace's ledger buckets and accounts, loaded when a `ledger_post` effect is in the graph; absent = none (every literal key is unknown). */
  ledger?: LedgerEnv;
  /** Transition key → function transform key → the output schema of the function that transform runs (what a `for_each` `over` is typed from). A rule transform has no entry. */
  transformOutputs?: Record<string, Record<string, TypeSchema>>;
}

const EMPTY_EFFECTS_ENV: EffectsEnv = { tables: new Map(), bound: new Map() };

const err = (code: string, message: string, path: string): Problem => ({ level: 'error', code, message, path });
const OPAQUE: TypeSchema = { type: 'object', 'x-wb-type': 'object' };

/** `<workflowId>:<transitionKey>`: the identity the cycle guard (design time and runtime) compares. */
export const identityOf = (workflowId: string, key: string): string => `${workflowId}:${key}`;

/** Table ids the effects of a set of transitions name, for the env loader (one hop). */
export function effectTableIds(transitions: { commitEffects: CommitEffect[] }[]): string[] {
  // a for_each names no table itself: its inner effect does
  const flat = (e: CommitEffect): CommitEffect[] => (e.kind === 'for_each' ? (e.effect ? flat(e.effect) : []) : [e]);
  return [...new Set(transitions.flatMap((t) => t.commitEffects.flatMap(flat).filter((e) => !isLedgerPost(e)).map((e) => e.table)))];
}

/** Table ids a bound workflow's effects name: its transitions' and (when `on_create`) its start effects'. */
export function workflowEffectTableIds(wf: { transitions: { commitEffects: CommitEffect[] }[]; startEffects?: CommitEffect[] }): string[] {
  return effectTableIds([...wf.transitions, { commitEffects: wf.startEffects ?? [] }]);
}

/** Exact `{{path}}` tokens and `$.path` strings of a template (the paths the typing follows), as `graph-check` reads them. */
const EXACT_TOKEN = /^\{\{\s*([A-Za-z0-9_.$]+)\s*\}\}$/;
function paths(tpl: unknown, out: string[] = []): string[] {
  if (typeof tpl === 'string') {
    const p = tpl.startsWith('$.') ? tpl.slice(2) : EXACT_TOKEN.exec(tpl)?.[1];
    if (p !== undefined) out.push(p);
  } else if (Array.isArray(tpl)) {
    for (const t of tpl) paths(t, out);
  } else if (isObject(tpl)) {
    for (const t of Object.values(tpl)) paths(t, out);
  }
  return out;
}

/** True when `path` runs into a part of `source` no schema declares (an opaque object): not typed, as `checkEmitterPayload` leaves it out. */
function entersOpaque(source: TypeSchema, path: string): boolean {
  let cur = source;
  for (const seg of path.trim().split('.')) {
    const t = Array.isArray(cur.type) ? cur.type : [cur.type];
    if (t.includes('object')) {
      if (!cur.properties) return true;
      if (!Object.prototype.hasOwnProperty.call(cur.properties, seg)) return false;
      cur = cur.properties[seg];
    } else return false;
  }
  return false;
}

const isNullability = (i: TypeIssue): boolean => i.message.startsWith('May be empty') || i.message.startsWith('May be missing');

/** What an earlier effect of the same transition leaves in `effects.<key>` (typed by its table when it writes one). */
function effectResultSchema(e: CommitEffect, env: EffectsEnv): TypeSchema {
  const table = env.tables.get(e.table);
  // the id of a row of the effect's table types as a link to it, so `{{effects.<key>.id}}` fits a link column of that table
  const id: TypeSchema = { type: 'string', 'x-wb-type': 'link', 'x-wb-table': e.table, format: 'uuid' };
  if (isLedgerPost(e) || e.kind === 'for_each') return OPAQUE; // posts no row, or writes many: `effects.<key>` has nothing to type
  if (e.kind === 'fire_transition' || !table) return { type: 'object', 'x-wb-type': 'object', properties: { id }, required: ['id'] };
  return { type: 'object', 'x-wb-type': 'object', properties: { id, values: fromColumns(table.columns, { links: 'ref' }) }, required: ['id', 'values'] };
}

interface Source {
  /** The bound table of the transition's workflow (its own row's table), null for a standalone workflow or a binding whose table failed to load. */
  columns: ColumnDTO[] | null;
  tableId: string | null;
}

/**
 * A text value for a link column of the plain-id shape (a link column, or a fired step's `link` input): `{{…}}` text that types as text, or a uuid
 * literal. It renders to a string, which the write takes as the row id (and refuses at run time if it is no row), so it is not a type error here.
 * Text that cannot be an id (a literal that is no uuid, a number, another table's link) is still checked as before.
 */
function textFitsLink(v: unknown, target: TypeSchema, source: TypeSchema, boundary: string): boolean {
  if (typeof v !== 'string' || target['x-wb-type'] !== 'link' || target.properties !== undefined) return false;
  const literalId = isUuid(v);
  if (!literalId && !(v as string).includes('{{')) return false;
  try {
    return inferMappingSchema({ v }, source, boundary).properties?.v?.['x-wb-type'] === 'text';
  } catch {
    return false; // an unknown path: `checkMapping` reports it
  }
}

/**
 * `values` of one effect against the effect table's write schema: each key must be a writable column, each rendered value
 * must fit it (`checkMapping` over `{row, run, input, actor, calls, effects}`), a `create_row` must supply every required
 * column that has no default. Returns the problems at `path`.
 */
function checkValues(
  e: CommitEffect,
  table: EffectTable,
  source: TypeSchema,
  path: string,
  boundary: string,
): Problem[] {
  const out: Problem[] = [];
  const values = isObject(e.values) ? e.values : {};
  const write = fromColumns(table.columns, { forWrite: true });
  const props = write.properties ?? {};
  const mapping: Record<string, unknown> = {};
  const target: Record<string, TypeSchema> = {};
  for (const [k, v] of Object.entries(values)) {
    if (!Object.prototype.hasOwnProperty.call(props, k)) {
      out.push(err('effect_mapping_type', `'${k}' is not a writable column of table '${table.key}'`, `${path}.values.${k}`));
      continue;
    }
    // an `{expr}` value is an expression (Track R Task 56): its type is not known without running it
    if (isExprValue(v)) continue;
    if (paths(v).some((p) => entersOpaque(source, p))) continue; // reads an undeclared part of the root: nothing to prove
    if (textFitsLink(v, props[k], source, boundary)) continue;
    Object.defineProperty(mapping, k, { value: v, enumerable: true, writable: true, configurable: true });
    target[k] = props[k];
  }
  if (e.kind === 'create_row') {
    for (const k of write.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(values, k)) out.push(err('effect_mapping_type', `Column '${k}' of table '${table.key}' is required and has no default, so the created row needs a value for it`, `${path}.values`));
    }
  }
  if (Object.keys(mapping).length === 0) return out;
  const targetSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: target, required: Object.keys(target).filter((k) => (write.required ?? []).includes(k)) };
  try {
    const issues = checkMapping(boundary, mapping, source, targetSchema).filter((i) => !isNullability(i));
    for (const i of issues) out.push(err('effect_mapping_type', `${i.path}: ${i.message}`, `${path}.values`));
  } catch (x) {
    if (!(x instanceof PlatformError)) throw x;
    const issues = (x.details as { issues?: TypeIssue[] } | undefined)?.issues;
    out.push(err('effect_mapping_type', issues?.[0] ? `${issues[0].path}: ${issues[0].message}` : x.message, `${path}.values`));
  }
  return out;
}


const NUMBER: TypeSchema = { type: 'number', 'x-wb-type': 'number' };
const ID_TEXT: TypeSchema = { type: 'string', 'x-wb-type': 'text' };

/**
 * The schema of one item of the list a `for_each` runs over: `over` is `transforms.<transformKey>.<path>`, the transform is a
 * function transform of the same transition, and `<path>` leads to an `x-wb-type: 'list'` of objects in that function's output
 * schema. Null when any of that fails (a rule transform has no entry, so it fails too).
 */
export function listItemSchema(env: EffectsEnv, transitionKey: string, over: string): TypeSchema | null {
  const segs = over.trim().split('.');
  if (segs.length < 3 || segs[0] !== 'transforms') return null;
  const own = env.transformOutputs?.[transitionKey];
  const out = own && Object.prototype.hasOwnProperty.call(own, segs[1]) ? own[segs[1]] : undefined;
  if (!out) return null;
  let cur: TypeSchema = out;
  for (const seg of segs.slice(2)) {
    if (!cur.properties || !Object.prototype.hasOwnProperty.call(cur.properties, seg)) return null;
    cur = cur.properties[seg];
  }
  if (cur['x-wb-type'] !== 'list' || !cur.items || cur.items['x-wb-type'] !== 'object') return null;
  return cur.items;
}

/** The target transition a `fire_transition` effect names, when exactly one workflow bound to its table defines it (else `walkFired` reports it). */
function firedTransition(e: CommitEffect, env: EffectsEnv): EffectTransition | null {
  if (typeof e.transitionKey !== 'string') return null;
  const found = (env.bound.get(e.table) ?? []).flatMap((wf) => wf.transitions.filter((x) => x.key === e.transitionKey));
  return found.length === 1 ? found[0] : null;
}

/**
 * `input` of a `fire_transition`: the fired transition has no form, so its `inputSchema` is the contract (every key a property, every
 * required property given, every value typed). No `input` is `{}`, which a transition with required inputs refuses at run time; a
 * template or `{expr}` counts as given.
 */
function checkFireInput(e: CommitEffect, env: EffectsEnv, source: TypeSchema, path: string, boundary: string): Problem[] {
  const input: Record<string, unknown> = isObject(e.input) ? e.input : {};
  const fired = firedTransition(e, env);
  if (!fired) return [];
  const props = fired.inputSchema?.properties;
  const out: Problem[] = [];
  for (const name of fired.inputSchema?.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(input, name)) out.push(err('fire_input', `Effect '${e.key}': transition '${fired.key}' needs the input '${name}'`, `${path}.input.${name}`));
  }
  if (!props) return Object.keys(input).length > 0 ? [...out, err('fire_input', `Effect '${e.key}': transition '${fired.key}' takes no input`, `${path}.input`)] : out;
  const mapping: Record<string, unknown> = {};
  const target: Record<string, TypeSchema> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(props, k)) {
      out.push(err('fire_input', `'${k}' is not an input of transition '${fired.key}'`, `${path}.input.${k}`));
      continue;
    }
    if (isExprValue(v) || paths(v).some((p) => entersOpaque(source, p))) continue;
    if (textFitsLink(v, props[k], source, boundary)) continue;
    Object.defineProperty(mapping, k, { value: v, enumerable: true, writable: true, configurable: true });
    target[k] = props[k];
  }
  if (Object.keys(mapping).length === 0) return out;
  const targetSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: target };
  try {
    for (const i of checkMapping(boundary, mapping, source, targetSchema).filter((x) => !isNullability(x))) out.push(err('fire_input', `${i.path}: ${i.message}`, `${path}.input.${i.path.startsWith(`${boundary}.`) ? i.path.slice(boundary.length + 1) : i.path}`));
  } catch (x) {
    if (!(x instanceof PlatformError)) throw x;
    const issues = (x.details as { issues?: TypeIssue[] } | undefined)?.issues;
    out.push(err('fire_input', issues?.[0] ? `${issues[0].path}: ${issues[0].message}` : x.message, `${path}.input`));
  }
  return out;
}

/** An `{id}` target: a literal or a template that types as a string (a row id). */
function checkIdTarget(e: CommitEffect, id: unknown, source: TypeSchema, path: string, boundary: string): Problem[] {
  if (typeof id !== 'string') return [err('target_id', `Effect '${e.key}': the id of the target must be a string template`, `${path}.target.id`)];
  if (paths(id).some((p) => entersOpaque(source, p))) return [];
  const mapping: Record<string, unknown> = { id };
  try {
    const issues = checkMapping(boundary, mapping, source, { type: 'object', 'x-wb-type': 'object', properties: { id: ID_TEXT }, required: ['id'] }).filter((i) => !isNullability(i));
    return issues.map((i) => err('target_id', `${i.message}`, `${path}.target.id`));
  } catch (x) {
    if (!(x instanceof PlatformError)) throw x;
    const issues = (x.details as { issues?: TypeIssue[] } | undefined)?.issues;
    return [err('target_id', issues?.[0] ? issues[0].message : x.message, `${path}.target.id`)];
  }
}

/** The typed root an effect's templates read: the emitter root plus `effects` (the earlier effects' results) plus `extra` (a for_each's item). */
function effectSource(earlier: CommitEffect[], src: Source, env: EffectsEnv, g: GraphSnapshot, t: { inputSchema: TypeSchema | null }, extra: Record<string, TypeSchema>): TypeSchema {
  const full = emitterRootSchema({ columns: src.columns, runVariables: g.version.runVariablesSchema }, { transitionInput: t.inputSchema });
  const effects: Record<string, TypeSchema> = {};
  for (const x of earlier) effects[x.key] = effectResultSchema(x, env);
  // the commit stage hands effects the row with its own id (a link to the bound table), so `{{row.id}}` fits a link column
  const row = full.properties?.row;
  const rowWithId: TypeSchema | undefined =
    row && row.properties && src.tableId
      ? { ...row, properties: { ...row.properties, id: { type: 'string', 'x-wb-type': 'link', 'x-wb-table': src.tableId, format: 'uuid' } }, required: [...(row.required ?? []), 'id'] }
      : row;
  return {
    ...full,
    properties: { ...(full.properties ?? {}), ...(rowWithId ? { row: rowWithId } : {}), effects: Object.keys(effects).length > 0 ? { type: 'object', 'x-wb-type': 'object', properties: effects } : OPAQUE, ...extra },
  };
}

/** A `for_each`: its own fields, then the inner effect checked with `item` (or `as`) and `itemIndex` in the typed root. */
function checkForEach(e: CommitEffect, earlier: CommitEffect[], src: Source, env: EffectsEnv, g: GraphSnapshot, t: { key: string; inputSchema: TypeSchema | null; start?: boolean }, path: string): Problem[] {
  const out: Problem[] = [];
  if (earlier.some((x) => x.key === e.key)) out.push(err('effect_shape', `Effect key '${e.key}' is used twice in transition '${t.key}'`, `${path}.key`));
  if (typeof e.max === 'number' && (e.max > FOR_EACH_MAX || e.max < 1)) out.push(err('for_each_max', `Effect '${e.key}': max must be between 1 and ${FOR_EACH_MAX}`, `${path}.max`));
  const as = e.as ?? 'item';
  if (FOR_EACH_ROOT_NAMES.includes(as) || as === 'itemIndex') out.push(err('for_each_alias', `Effect '${e.key}': '${as}' is a name the effect already uses; pick another for as`, `${path}.as`));
  // the start runs no transforms: nothing for `over` to read
  const item = typeof e.over === 'string' && t.start !== true ? listItemSchema(env, t.key, e.over) : null;
  if (!item) out.push(err('for_each_source', `Effect '${e.key}': over must be transforms.<function transform>.<path> of a list of objects in that function's output`, `${path}.over`));
  const inner = e.effect;
  if (!inner) return [...out, err('effect_shape', `Effect '${e.key}' (for_each) needs an inner effect`, `${path}.effect`)];
  if (!(FOR_EACH_INNER_KINDS as readonly string[]).includes(inner.kind)) {
    out.push(err('for_each_inner', `Effect '${e.key}': a for_each runs create_row or fire_transition per item, not ${inner.kind}`, `${path}.effect.kind`));
    return out;
  }
  // with no usable list the item is opaque, so the inner effect's own problems still show without false template errors
  const itemSchema = item ?? OPAQUE;
  out.push(...checkOwnEffect(inner, earlier, src, env, g, t, `${path}.effect`, { [as]: itemSchema, itemIndex: NUMBER }));
  return out;
}

/** Shape, target and mapping problems of ONE effect of the graph's own transition (`earlier` = effects before it). */
function checkOwnEffect(
  e: CommitEffect,
  earlier: CommitEffect[],
  src: Source,
  env: EffectsEnv,
  g: GraphSnapshot,
  t: { key: string; inputSchema: TypeSchema | null; start?: boolean },
  path: string,
  extra: Record<string, TypeSchema> = {},
): Problem[] {
  const out: Problem[] = [];
  const has = (v: unknown): boolean => v !== undefined && v !== null;
  if (isLedgerPost(e)) {
    // a ledger_post names no table: its own rules, then the ledger facts of its literal parts
    out.push(...ledgerPostShapeProblems(e, path));
    if (earlier.some((x) => x.key === e.key)) out.push(err('effect_shape', `Effect key '${e.key}' is used twice in transition '${t.key}'`, `${path}.key`));
    out.push(...ledgerPostRefProblems(e, env.ledger ?? EMPTY_LEDGER_ENV, path));
    return out;
  }
  if (e.kind === 'for_each') return checkForEach(e, earlier, src, env, g, t, path);
  if (has(e.ledger)) out.push(err('effect_shape', `Effect '${e.key}' (${e.kind}) takes no ledger`, `${path}.ledger`));
  // ---- shape
  switch (e.kind) {
    case 'create_row':
      if (has(e.target)) out.push(err('effect_shape', `Effect '${e.key}' (create_row) takes no target`, `${path}.target`));
      if (has(e.transitionKey)) out.push(err('effect_shape', `Effect '${e.key}' (create_row) takes no transitionKey`, `${path}.transitionKey`));
      if (has(e.input)) out.push(err('effect_shape', `Effect '${e.key}' (create_row) takes no input`, `${path}.input`));
      break;
    case 'update_row':
      if (!has(e.target)) out.push(err('effect_shape', `Effect '${e.key}' (update_row) needs a target`, `${path}.target`));
      if (!isObject(e.values)) out.push(err('effect_shape', `Effect '${e.key}' (update_row) needs values`, `${path}.values`));
      if (has(e.transitionKey)) out.push(err('effect_shape', `Effect '${e.key}' (update_row) takes no transitionKey`, `${path}.transitionKey`));
      if (has(e.input)) out.push(err('effect_shape', `Effect '${e.key}' (update_row) takes no input`, `${path}.input`));
      break;
    case 'fire_transition':
      if (!has(e.target)) out.push(err('effect_shape', `Effect '${e.key}' (fire_transition) needs a target`, `${path}.target`));
      if (typeof e.transitionKey !== 'string' || e.transitionKey === '') out.push(err('effect_shape', `Effect '${e.key}' (fire_transition) needs a transitionKey`, `${path}.transitionKey`));
      if (has(e.values)) out.push(err('effect_shape', `Effect '${e.key}' (fire_transition) takes no values`, `${path}.values`));
      break;
    default:
      out.push(err('effect_shape', `Effect '${e.key}' has an unknown kind`, `${path}.kind`));
  }
  if (earlier.some((x) => x.key === e.key)) out.push(err('effect_shape', `Effect key '${e.key}' is used twice in transition '${t.key}'`, `${path}.key`));

  // ---- target table
  const table = env.tables.get(e.table);
  if (!table) {
    out.push(err('effect_target', `Effect '${e.key}' names a table that does not exist`, `${path}.table`));
    return out;
  }
  if (table.archived) {
    out.push(err('effect_target', `Effect '${e.key}' names the archived table '${table.key}'`, `${path}.table`));
    return out;
  }
  const tg = e.target;
  if (isObject(tg)) {
    if ('linkColumn' in tg) {
      if (!src.columns) {
        // a binding whose table could not be loaded is not "a workflow bound to nothing"
        out.push(err('effect_target', src.tableId !== null ? `Effect '${e.key}': linkColumn needs the bound table, which could not be loaded` : `Effect '${e.key}': linkColumn needs a workflow bound to a table`, `${path}.target.linkColumn`));
      }
      else {
        const col = src.columns.find((c) => c.key === tg.linkColumn && c.deletedAt === null);
        if (!col || col.type !== 'link' || col.linkTableId !== e.table) out.push(err('effect_target', `'${String(tg.linkColumn)}' is not a link column to table '${table.key}'`, `${path}.target.linkColumn`));
      }
    } else if ('effect' in tg) {
      const from = earlier.find((x) => x.key === tg.effect && x.kind === 'create_row');
      if (!from) out.push(err('effect_target', `'${String(tg.effect)}' is not an earlier create_row effect of transition '${t.key}'`, `${path}.target.effect`));
      else if (from.table !== e.table) out.push(err('effect_target', `Effect '${from.key}' creates rows of another table than '${table.key}'`, `${path}.target.effect`));
    } else if ('lookup' in tg) {
      const lk = tg.lookup as { column?: unknown } | undefined;
      const col = table.columns.find((c) => c.key === lk?.column && c.deletedAt === null);
      if (!col || !col.unique) out.push(err('effect_target', `'${String(lk?.column)}' is not a unique column of table '${table.key}'`, `${path}.target.lookup.column`));
    } else if ('id' in tg) {
      out.push(...checkIdTarget(e, tg.id, effectSource(earlier, src, env, g, t, extra), path, `effect:${t.key}.${e.key}`));
    }
  }
  if (e.kind === 'fire_transition') out.push(...checkFireInput(e, env, effectSource(earlier, src, env, g, t, extra), path, `effect:${t.key}.${e.key}`));

  // ---- value mapping types
  if (e.kind !== 'fire_transition' && isObject(e.values)) {
    const source = effectSource(earlier, src, env, g, t, extra);
    out.push(...checkValues(e, table, source, path, `effect:${t.key}.${e.key}`));
  }
  return out;
}

interface Walk {
  /** Effects counted over the whole tree of the own transition. */
  count: number;
  problems: Problem[];
  limitReported: boolean;
  /** A ledger_post has been reached earlier in the tree, so any other kind of effect after it breaks `ledger_post_order`. */
  ledgerSeen?: boolean;
  orderReported?: boolean;
  /** The literal idempotency key parts of the ledger_posts reached so far (the effect key when no `ledger.key` is set). */
  ledgerKeys?: Set<string>;
  /** ledger_posts reached in this walk (a for_each's sub-walk starts at 0: its items may reach none). */
  ledgerPosts?: number;
}

/**
 * `ledger_post_order` across the tree: a ledger_post comes AFTER every other kind of effect (the poster takes the workspace
 * ledger lock; a later row or run lock behind it would deadlock and serialise the workspace). Called before an effect runs.
 */
function checkOrder(x: CommitEffect, at: string, w: Walk): void {
  if (!isLedgerPost(x) && w.ledgerSeen === true && w.orderReported !== true) {
    w.orderReported = true;
    w.problems.push(err('ledger_post_order', `Effect '${x.key}' runs after a ledger_post; every ledger_post must come after all other effects (also through fired transitions)`, at));
  }
}

/**
 * Marks a ledger_post as reached (for `checkOrder`) and refuses a second one in the same move with the same literal key part: the
 * engine namespaces the part per move only, so two posts of one move would collide and the second would silently replay the first.
 */
function noteLedgerPost(x: CommitEffect, at: string, w: Walk): void {
  w.ledgerSeen = true;
  w.ledgerPosts = (w.ledgerPosts ?? 0) + 1;
  const part = typeof x.ledger?.key === 'string' ? x.ledger.key : x.key;
  if (part.includes('{{')) return;
  const seen = (w.ledgerKeys ??= new Set<string>());
  if (seen.has(part)) w.problems.push(err('ledger_key_duplicate', `Effect '${x.key}': another ledger_post of this move uses the same key '${part}'; the second would replay the first instead of posting`, `${at}.ledger.key`));
  seen.add(part);
}

/**
 * Walks what an effect reaches, recursively: a `fire_transition` reaches the target transition of the current published
 * version of the workflow bound to `effect.table` (exactly one binding must define `transitionKey`); a `create_row` into a
 * table with an `on_create` binding reaches that workflow's start effects (Review B2: the row-create hook starts it in the
 * same transaction). Checks `effect_transition`, `effect_not_system_only`, `system_only_shape` (of the fired transition),
 * `effect_depth`, `effect_cycle` and counts every effect for `effect_limit`.
 */
function walkFired(e: CommitEffect, env: EffectsEnv, depth: number, chain: string[], at: string, w: Walk): void {
  if (e.kind === 'for_each') {
    // one effect in the caller's count (already counted by the caller); the inner effect has its own budget but shares depth and chain
    if (!e.effect) return;
    // the item's inner effect is the first of its own budget, as at run time (commit-effects: `child.effectCount += 1`)
    const sub: Walk = { ...w, count: 1, limitReported: false, ledgerPosts: 0 };
    walkFired(e.effect, env, depth, chain, `${at}.effect`, sub);
    // a post takes the workspace ledger lock: the next item's row and run locks would queue behind it (and the order rule breaks per item)
    if ((sub.ledgerPosts ?? 0) > 0) w.problems.push(err('for_each_inner', `Effect '${e.key}': a for_each cannot fire a transition or start a workflow that posts to the ledger`, `${at}.effect`));
    w.ledgerSeen = sub.ledgerSeen;
    w.ledgerKeys = sub.ledgerKeys;
    w.orderReported = sub.orderReported;
    return;
  }
  if (e.kind === 'create_row') return walkCreated(e, env, depth, chain, at, w);
  if (e.kind !== 'fire_transition' || typeof e.transitionKey !== 'string' || e.transitionKey === '') return;
  const table = env.tables.get(e.table);
  if (!table || table.archived) return; // already reported as effect_target
  const candidates = (env.bound.get(e.table) ?? []).filter((wf) => wf.transitions.some((x) => x.key === e.transitionKey));
  if (candidates.length !== 1) {
    w.problems.push(
      err(
        'effect_transition',
        candidates.length === 0
          ? `No workflow bound to table '${table.key}' has a published transition '${e.transitionKey}'`
          : `${candidates.length} workflows bound to table '${table.key}' define transition '${e.transitionKey}'; exactly one must`,
        at,
      ),
    );
    return;
  }
  const wf = candidates[0];
  const fired = wf.transitions.find((x) => x.key === e.transitionKey) as EffectTransition;
  const label = `${wf.workflowKey}.${fired.key}`;
  if (!fired.systemOnly) {
    w.problems.push(err('effect_not_system_only', `Transition ${label} is fired by an effect but is not systemOnly`, at));
    return;
  }
  if (chain.includes(identityOf(wf.workflowId, fired.key))) {
    w.problems.push(err('effect_cycle', `Effects fire ${label} again within the same chain (${[...chain.map(labelOf(env)), label].join(' -> ')})`, at));
    return;
  }
  if (depth > MAX_FIRE_DEPTH) {
    w.problems.push(err('effect_depth', `${label} would be fired at depth ${depth}; the limit is ${MAX_FIRE_DEPTH}`, at));
    return;
  }
  if (fired.hasForm || fired.hasPreCalls || fired.hasTransforms) {
    w.problems.push(err('system_only_shape', `Transition ${label} is fired by an effect, so it cannot have a form, pre-calls or transforms`, at));
  }
  for (const x of fired.commitEffects) {
    w.count += 1;
    if (w.count > MAX_EFFECTS && !w.limitReported) {
      w.limitReported = true;
      w.problems.push(err('effect_limit', `More than ${MAX_EFFECTS} effects run in this transition's tree`, at));
    }
    checkOrder(x, at, w);
    walkFired(x, env, depth + 1, [...chain, identityOf(wf.workflowId, fired.key)], at, w);
    if (isLedgerPost(x)) noteLedgerPost(x, at, w);
  }
}


/** A `create_row` effect: every `on_create` workflow bound to its table starts in the same transaction and runs its start effects. */
function walkCreated(e: CommitEffect, env: EffectsEnv, depth: number, chain: string[], at: string, w: Walk): void {
  const table = env.tables.get(e.table);
  if (!table || table.archived) return; // already reported as effect_target
  for (const wf of env.bound.get(e.table) ?? []) {
    if (wf.onCreate !== true) continue;
    const id = identityOf(wf.workflowId, START_KEY);
    const label = `${wf.workflowKey}.start`;
    if (chain.includes(id)) {
      w.problems.push(err('effect_cycle', `Creating a row in '${table.key}' starts ${label} (on_create) again within the same chain (${[...chain.map(labelOf(env)), label].join(' -> ')})`, at));
      continue;
    }
    if (depth > MAX_FIRE_DEPTH) {
      w.problems.push(err('effect_depth', `${label} (on_create) would run at depth ${depth}; the limit is ${MAX_FIRE_DEPTH}`, at));
      continue;
    }
    for (const x of wf.startEffects ?? []) {
      w.count += 1;
      if (w.count > MAX_EFFECTS && !w.limitReported) {
        w.limitReported = true;
        w.problems.push(err('effect_limit', `More than ${MAX_EFFECTS} effects run in this transition's tree`, at));
      }
      checkOrder(x, at, w);
      walkFired(x, env, depth + 1, [...chain, id], at, w);
      if (isLedgerPost(x)) noteLedgerPost(x, at, w);
    }
  }
}

/** Identity → `workflowKey.transitionKey` for messages (falls back to the raw identity). */
const labelOf = (env: EffectsEnv) => (id: string): string => {
  const [wid, key] = id.split(/:(.*)/s);
  for (const list of env.bound.values()) for (const wf of list) if (wf.workflowId === wid) return `${wf.workflowKey}.${key}`;
  return id;
};

/**
 * `system_only_shape` for every `systemOnly` transition of the graph: it may not have a form, pre-calls or transforms (an
 * effect fires it with an empty input and nothing to wait for).
 */
function systemOnlyShape(g: GraphSnapshot): Problem[] {
  const out: Problem[] = [];
  for (const t of g.transitions) {
    if (!t.systemOnly) continue;
    const at = `transitions.${t.key}`;
    if (t.formId) out.push(err('system_only_shape', `A systemOnly transition cannot have a form ('${t.key}')`, `${at}.formId`));
    if (t.preCalls.length > 0) out.push(err('system_only_shape', `A systemOnly transition cannot have pre-calls ('${t.key}')`, `${at}.preCalls`));
    if (
      t.transforms.length > 0
    ) out.push(err('system_only_shape', `A systemOnly transition cannot have transforms ('${t.key}')`, `${at}.transforms`));
    // an effect fires it with no pre-calls, and only the `pre` check pass runs for a fired transition: a check that reads `calls.*`
    // belongs to the `post` pass, which never runs, so it would silently never be evaluated
    for (const c of splitChecks(t.checks ?? []).post) out.push(err('system_only_shape', `Check '${c.key}' of systemOnly transition '${t.key}' reads calls.*, which a fired transition never has (its post-call check pass is not run)`, `${at}.checks.${c.key}`));
  }
  return out;
}

/**
 * The design-time problems of a graph's in-commit effects. Per own transition: shape, target and mapping of each effect
 * (`effect_shape`, `effect_target`, `effect_mapping_type`), then the tree its `fire_transition` effects reach
 * (`effect_transition`, `effect_not_system_only`, `effect_limit`, `effect_depth`, `effect_cycle`); plus `system_only_shape`.
 */
/**
 * `env.bound` describes every workflow by its PUBLISHED version. The graph being validated is a draft: where an effect fires
 * into the graph's own workflow (same table, parent and child rows), its transitions are the DRAFT's (a draft that adds or
 * changes a systemOnly transition must not be judged against the version it replaces); a workflow never published is added.
 */
function withDraft(g: GraphSnapshot, env: EffectsEnv): EffectsEnv {
  if (!g.binding) return env;
  const own: EffectWorkflow = {
    workflowId: g.workflow.id,
    workflowKey: g.workflow.key,
    transitions: g.transitions.map((t) => ({
      key: t.key,
      systemOnly: t.systemOnly === true,
      hasForm: t.formId !== null && t.formId !== undefined,
      hasPreCalls: (t.preCalls ?? []).length > 0,
      hasTransforms: (t.transforms ?? []).length > 0,
      commitEffects: t.commitEffects ?? [],
      inputSchema: t.inputSchema ?? null,
    })),
    onCreate: g.binding.startPolicy === 'on_create',
    startEffects: g.binding.startEffects ?? [],
  };
  const bound = new Map<string, EffectWorkflow[]>();
  for (const [table, list] of env.bound) bound.set(table, list.map((w) => (w.workflowId === own.workflowId ? own : w)));
  const at = bound.get(g.binding.tableId) ?? [];
  if (!at.some((w) => w.workflowId === own.workflowId)) bound.set(g.binding.tableId, [...at, own]);
  return { ...env, bound };
}

export function effectsProblems(g: GraphSnapshot, baseEnv: EffectsEnv = EMPTY_EFFECTS_ENV): Problem[] {
  const env = withDraft(g, baseEnv);
  const out: Problem[] = systemOnlyShape(g);
  const src: Source = { columns: null, tableId: null };
  if (g.binding) {
    const bound = env.tables.get(g.binding.tableId);
    src.tableId = g.binding.tableId;
    src.columns = bound ? bound.columns : null;
  }
  for (const t of g.transitions) {
    const effects = t.commitEffects ?? [];
    if (effects.length === 0) continue;
    const w: Walk = { count: effects.length, problems: [], limitReported: false };
    if (effects.length > MAX_EFFECTS) {
      w.limitReported = true;
      w.problems.push(err('effect_limit', `Transition '${t.key}' has ${effects.length} effects; the limit is ${MAX_EFFECTS}`, `transitions.${t.key}.commitEffects`));
    }
    effects.forEach((e, i) => {
      const at = `transitions.${t.key}.commitEffects.${e.key}`;
      out.push(...checkOwnEffect(e, effects.slice(0, i), src, env, g, t, at));
      checkOrder(e, at, w);
      walkFired(e, env, 1, [identityOf(g.workflow.id, t.key)], at, w);
      if (isLedgerPost(e)) noteLedgerPost(e, at, w);
    });
    out.push(...w.problems);
  }

  // ---- (Rev 5a) start effects: a bound workflow's live on its binding, a standalone one's on the version; run at run start
  // (after the start checks) with the same limits as a transition's, as the root `{row, run, input, actor, effects}`
  const startEffects = g.binding ? (g.binding.startEffects ?? []) : (g.version.startEffects ?? []);
  if (startEffects.length > 0) {
    const w: Walk = { count: startEffects.length, problems: [], limitReported: false };
    const start = { key: 'start', inputSchema: g.version.inputSchema ?? null, start: true };
    if (startEffects.length > MAX_EFFECTS) {
      w.limitReported = true;
      w.problems.push(err('effect_limit', `The start has ${startEffects.length} effects; the limit is ${MAX_EFFECTS}`, 'startEffects'));
    }
    startEffects.forEach((e, i) => {
      const at = `startEffects.${e.key}`;
      out.push(...checkOwnEffect(e, startEffects.slice(0, i), src, env, g, start, at));
      checkOrder(e, at, w);
      walkFired(e, env, 1, [identityOf(g.workflow.id, START_KEY)], at, w);
      if (isLedgerPost(e)) noteLedgerPost(e, at, w);
    });
    out.push(...w.problems);
  }
  return out;
}
