import { evaluate, evaluateRule, LOGIC_OPERATORS_V2, type RuleSource } from '@wb/logic';
import { validateCell, type CellValue, type ColumnDTO, type FunctionRef, type InflowSync, type JsonLogic, type SyncTransform } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { evalLegacy } from '../../../common/logic/legacy';
import { ALLOWED_OPS, inflowTruthy } from '../../../common/logic/inflow-jsonlogic';
import { readPath } from '../runtime/json-path';
import { randomUUID } from 'node:crypto';
import { keyedRowHash, rowHash } from './row-hash';

/** One source record after filters, mapping, transforms and cell validation (track E Task 4, 02 §3). */
export interface MappedRecord {
  values: Record<string /* column key */, CellValue>;
  errors: Record<string /* column key (column id when the column is unknown) */, string>;
  skipped: boolean;
  /** `null` while `pending` is non-empty (sealed by `applyMatches`). */
  key: string | null;
  /** `''` while `pending` is non-empty (sealed by `applyMatches`). */
  hash: string;
  /** Link columns mapped with `matchBy` whose reference text still waits to be resolved to a row id (column key → reference). */
  pending: Record<string, string>;
}

/** `display` is the matched row's display id, for a preview. */
export type MatchOutcome = { rowId: string; display?: string } | { error: string };
/** column key → matchKey → what the reference resolved to. */
export type MatchResolutions = Map<string, Map<string, MatchOutcome>>;
export type MatchMode = 'ci_trim' | 'exact';

/** How two references compare: `ci_trim` ignores case and surrounding spaces, `exact` does not. */
export const matchKey = (mode: MatchMode, value: string): string => (mode === 'ci_trim' ? value.replace(/^ +| +$/g, '').toLowerCase() : value); // spaces only, like Postgres btrim

/** Wraps `FunctionsService.invoke(ctx, ref, {context: 'inflow', input, env: {}})` (Track L); failures come back as ok:false. */
export type TransformRunner = (
  ref: FunctionRef,
  input: { value: unknown; record: unknown },
) => Promise<{ ok: true; output: unknown } | { ok: false; message: string }>;

/**
 * What rule filters and rule or expression transforms need (Track R Task 53): the rules preloaded for the page, and the
 * evaluation date of a record (its `asOf` path, else today in the workspace time zone). Without it a record maps as it
 * always did, and a rule call in a filter cannot resolve.
 */
export interface MapLogic {
  rules?: RuleSource;
  asOfFor?: (record: unknown) => string | undefined;
  /** Why the record's evaluation date is unusable (the `asOf` value is present but not a date): a record error. */
  asOfError?: (record: unknown) => string | undefined;
  /** Key for the row hash of a record that maps a sensitive column (see `InflowRuleLogic.forRecords`). */
  hashKey?: Buffer;
}

export const isFunctionTransform = (t: SyncTransform): t is FunctionRef => 'functionId' in t;

const UPSERT_KEY_EMPTY = 'Upsert key is empty';

// ---------------------------------------------------------------------------------------------------------------------
// Filters (JSONLogic over the source record).
//
// json-logic-js's stock `var` descends with `data[key]`, so `{"var": "constructor"}`, `"__proto__"` or `"s.constructor"`
// reach the prototype chain (and `missing`/`missing_some` call that `var` internally). Rather than replace `var` on the
// shared json-logic-js singleton, a filter is rewritten before evaluation: every `var`, `missing` and `missing_some`
// operator becomes a namespaced operation below that only follows own properties (object keys, array indices and
// `length`, string indices and `length`), as `readPath` does. Only single-key objects (logic) and arrays are rewritten;
// json-logic-js returns any other object as a literal without evaluating it, so those stay untouched.
//
// Operators are allowlisted (json-logic-js's stock set minus `log`, which would console.log record content). This
// also refuses dotted operators: json-logic-js resolves `"a.b.c"` by walking own properties from its operation table,
// so `{"var.prototype.constructor": ...}` would reach the stock, prototype-walking `var` and bypass the rewrite.

// The operator allowlist, the own-property `var` rewrite and `guardRule` live in common/logic/inflow-jsonlogic.ts.

const SUPERSET_OPS: ReadonlySet<string> = new Set<string>([...ALLOWED_OPS, ...LOGIC_OPERATORS_V2]);

function guardFilter(rule: unknown): void {
  if (Array.isArray(rule)) {
    rule.forEach(guardFilter);
    return;
  }
  if (rule === null || typeof rule !== 'object') return;
  const keys = Object.keys(rule);
  if (keys.length !== 1) return; // a literal object
  const op = keys[0]!;
  if (!SUPERSET_OPS.has(op)) {
    throw new PlatformError('invalid_config', `Invalid sync filter: unsupported operator ${JSON.stringify(op.slice(0, 64))}`, { reason: 'unsupported_operator' });
  }
  const args = (rule as Record<string, unknown>)[op];
  // `{rule: [key, {input: expr, ...}, {version?}]}`: the second argument is a map of input names, each an expression, not an operator
  if (op === 'rule' && Array.isArray(args)) {
    const inputs = args[1];
    if (inputs !== null && typeof inputs === 'object' && !Array.isArray(inputs)) Object.values(inputs).forEach(guardFilter);
    return;
  }
  guardFilter(args);
}

/**
 * Save-time check of a sync's `filters`: the superset operator allow-list (today's allow-list plus `LOGIC_OPERATORS_V2`; the
 * old operators keep running on json-logic-js). `invalid_config` with `details.field = 'filters'`. That a called rule is
 * not a code rule is checked by the sync save, which can read the rules.
 */
export function validateFilters(filters: JsonLogic | null): void {
  if (filters === null || filters === undefined) return;
  try {
    guardFilter(filters);
  } catch (e) {
    if (e instanceof PlatformError) throw new PlatformError('invalid_config', e.message, { ...(e.details as object), field: 'filters' });
    throw e;
  }
}

/** `{pass}` for a verdict; `{error}` when the filter could not be evaluated (an unknown rule, none in force on the date, a rule error). */
function passesFilter(filters: JsonLogic | null, record: unknown, logic: MapLogic | undefined): { pass: boolean } | { error: string } {
  if (filters === null || filters === undefined) return { pass: true };
  guardFilter(filters);
  try {
    const asOf = logic?.asOfFor?.(record);
    const r = evalLegacy(filters, record, { dialect: 'inflow', ...(logic?.rules ? { rules: logic.rules } : {}), ...(asOf ? { asOf } : {}) });
    // an evaluation error is a record error (spec 11), not a silent skip: only a plain false skips
    if (r.errors.length > 0) return { error: `rule error: ${r.errors[0]!.code}` }; // the code only: the evaluator's message can quote a cell value
    return { pass: inflowTruthy(r.value) };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new PlatformError('invalid_config', `Invalid sync filter: ${reason}`, { reason });
  }
}

/** Rule and expression transforms (spec 7.2): strict mode, `{value, record}` in, a rule's result or an error out. */
function runLogicTransform(t: Exclude<SyncTransform, FunctionRef>, value: unknown, record: unknown, logic: MapLogic | undefined): { ok: true; output: unknown } | { ok: false; message: string } {
  const asOf = logic?.asOfFor?.(record) ?? new Date().toISOString().slice(0, 10);
  const data = { value, record };
  const fail = (message: string) => ({ ok: false as const, message });
  if ('expression' in t) {
    const r = evaluate(t.expression, data, { mode: 'strict', asOf, ...(logic?.rules ? { rules: logic.rules } : {}) });
    return r.errors.length > 0 ? fail(`The expression failed (${r.errors[0]!.code})`) : { ok: true, output: r.value };
  }
  const version = logic?.rules?.resolve(t.rule, { asOf, ...(t.pin ? { version: t.pin } : {}) }) ?? null;
  if (!version) return fail(`No version of rule "${t.rule}" is in force on ${asOf}`);
  if (version.definition.kind === 'code') return fail(`Rule "${t.rule}" is a code rule, which a sync transform cannot call`);
  const inputs: Record<string, unknown> = {};
  for (const name of Object.keys(version.definition.inputs)) {
    const src = t.inputs && Object.hasOwn(t.inputs, name) ? t.inputs[name] : name === 'value' ? { input: 'value' } : undefined;
    if (!src) continue;
    let v: unknown;
    if ('const' in src) v = src.const;
    else if ('input' in src) {
      try {
        v = src.input === 'value' ? value : readPath(record, src.input);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    } else if ('expr' in src) {
      const r = evaluate(src.expr, data, { mode: 'strict', asOf, ...(logic?.rules ? { rules: logic.rules } : {}) });
      if (r.errors.length > 0) return fail(`An input expression failed (${r.errors[0]!.code})`);
      v = r.value;
    } else return fail(`Input "${name}" has a source a sync does not take`);
    if (v !== null && v !== undefined) inputs[name] = v;
  }
  const trace = evaluateRule(version, inputs, { asOf, ...(logic?.rules ? { rules: logic.rules } : {}) });
  return trace.errors.length > 0 ? fail(`Rule "${t.rule}" failed (${trace.errors[0]!.code})`) : { ok: true, output: trace.value };
}

// ---------------------------------------------------------------------------------------------------------------------
// Mapping.

/**
 * Source-side coercion before validateCell: a JSON number into a text or long_text column becomes its decimal string
 * (external ids such as `{"id": 7}` land in text key columns). Everything else goes to validateCell as is.
 */
function coerceSource(column: ColumnDTO, value: unknown): unknown {
  if ((column.type === 'text' || column.type === 'long_text') && typeof value === 'number' && Number.isFinite(value)) return String(value);
  return value;
}

/**
 * Maps one source record: `filters` first (a failing record is `skipped` with nothing else; a filter that cannot be
 * evaluated is a record error on `errors.filter`, the record is not mapped), then each mapping in
 * order: `readPath(record, source)` → the optional transform with `{value, record}` → `validateCell`. A failure is an
 * error on that column's key and the other columns still map. With an upsert key, `key` is the key column's value as
 * text, or null with `errors[keyColumn.key] = 'Upsert key is empty'`. `hash` is `rowHash(values)`.
 *
 * Configuration faults (an unsupported path, an invalid filter, an unknown upsert key column) throw `invalid_config`.
 */
export async function mapRecord(
  record: unknown,
  sync: Pick<InflowSync, 'mapping' | 'filters' | 'upsertKeyColumnId'>,
  columns: ColumnDTO[],
  run: TransformRunner,
  logic?: MapLogic,
): Promise<MappedRecord> {
  const asOfError = logic?.asOfError?.(record);
  if (asOfError !== undefined) return { values: {}, errors: { asOf: asOfError }, skipped: false, key: null, hash: rowHash({}), pending: {} };
  const verdict = passesFilter(sync.filters, record, logic);
  if ('error' in verdict) return { values: {}, errors: { filter: `Filter could not be evaluated: ${verdict.error}` }, skipped: false, key: null, hash: rowHash({}), pending: {} };
  if (!verdict.pass) return { values: {}, errors: {}, skipped: true, key: null, hash: rowHash({}), pending: {} };

  const byId = new Map(columns.filter((c) => c.deletedAt === null).map((c) => [c.id, c]));
  const values: Record<string, CellValue> = {};
  const errors: Record<string, string> = {};
  const pending: Record<string, string> = {};

  for (const mapping of sync.mapping) {
    const column = byId.get(mapping.columnId);
    const raw = readPath(record, mapping.source);
    if (!column) {
      errors[mapping.columnId] = 'Unknown column';
      continue;
    }
    let value: unknown = raw;
    if (mapping.transform) {
      const out = isFunctionTransform(mapping.transform) ? await run(mapping.transform, { value: raw, record }) : runLogicTransform(mapping.transform, raw, record, logic);
      if (!out.ok) {
        errors[column.key] = out.message;
        continue;
      }
      value = out.output;
    }
    if (mapping.matchBy && column.type === 'link') {
      // a reference waits for the resolver; nothing to look up in an empty cell, which clears the link
      if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) values[column.key] = null;
      else if (typeof value === 'string' || typeof value === 'number') pending[column.key] = String(value);
      else errors[column.key] = 'Expected a reference as text';
      continue;
    }
    const cell = validateCell(column, coerceSource(column, value));
    if (cell.ok) values[column.key] = cell.value;
    else errors[column.key] = cell.message;
  }

  if (Object.keys(pending).length > 0) return { values, errors, skipped: false, key: null, hash: '', pending };
  return sealRecord(values, errors, sync, byId, logic);
}

/** The key and hash of a mapped record: the tail of `mapRecord`, run once nothing is pending. */
function sealRecord(
  values: Record<string, CellValue>,
  errors: Record<string, string>,
  sync: Pick<InflowSync, 'upsertKeyColumnId'>,
  byId: Map<string, ColumnDTO>,
  logic: MapLogic | undefined,
): MappedRecord {
  let key: string | null = null;
  if (sync.upsertKeyColumnId !== null) {
    const keyColumn = byId.get(sync.upsertKeyColumnId);
    if (!keyColumn) {
      throw new PlatformError('invalid_config', 'The upsert key column does not exist', { upsertKeyColumnId: sync.upsertKeyColumnId });
    }
    const v = values[keyColumn.key];
    if (!(keyColumn.key in errors)) {
      if (v === null || v === undefined || String(v).trim() === '') errors[keyColumn.key] = UPSERT_KEY_EMPTY;
      else key = String(v);
    }
  }

  // SP-CB-01: `_row_hash` sits in the data row; an unkeyed hash of a short identifier (a 12-digit number) can be brute-forced. A record that maps a
  // sensitive column hashes with a workspace-derived HMAC key: equal for an unchanged record (a re-run is a no-op), unguessable without the key.
  // Without a key (a caller that did not supply one) it fails closed to a fresh nonce: never equal, so the row is rewritten, never leaked.
  const sensitive = [...byId.values()].some((c) => c.type === 'sensitive' && c.key in values);
  if (!sensitive) return { values, errors, skipped: false, key, hash: rowHash(values), pending: {} };
  const hash = logic?.hashKey ? keyedRowHash(values, logic.hashKey) : rowHash({ '\u0000sealed': randomUUID() });
  return { values, errors, skipped: false, key, hash, pending: {} };
}

/**
 * Seals a record `mapRecord` left pending: each reference's outcome becomes the link's row id (through `validateCell`
 * like any link value) or an error on its column, then the key and hash are computed as for any record.
 */
export function applyMatches(
  m: MappedRecord,
  res: MatchResolutions,
  modes: Map<string, MatchMode>,
  sync: Pick<InflowSync, 'upsertKeyColumnId'>,
  columns: ColumnDTO[],
  logic?: MapLogic,
): MappedRecord {
  const byId = new Map(columns.filter((c) => c.deletedAt === null).map((c) => [c.id, c]));
  const byKey = new Map([...byId.values()].map((c) => [c.key, c]));
  const values = { ...m.values };
  const errors = { ...m.errors };
  for (const [key, ref] of Object.entries(m.pending)) {
    const outcome = res.get(key)?.get(matchKey(modes.get(key) ?? 'ci_trim', ref));
    if (!outcome) errors[key] = 'The reference was not looked up';
    else if ('error' in outcome) errors[key] = outcome.error;
    else {
      const cell = validateCell(byKey.get(key)!, outcome.rowId);
      if (cell.ok) values[key] = cell.value;
      else errors[key] = cell.message;
    }
  }
  return sealRecord(values, errors, sync, byId, logic);
}
