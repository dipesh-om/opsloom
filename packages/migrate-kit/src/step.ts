import type { DeltaSpec } from './delta.ts';
import type { KeysetQuery } from './sources/source.ts';
import { checkStepSql, StepSqlRefused } from './sources/step-sql.ts';

/** A read against a legacy source. Sources are read-only: the adapters (MIG1-T11) refuse a connection that can write. */
export interface SourceQuery {
  /** which configured source to read, by name */
  source: string;
  sql: string;
  params?: unknown[];
}

/** Where the transformed rows go: a table of the target platform, keyed by the legacy id the bulk API is idempotent on. */
export interface TargetSpec<S = unknown, T = unknown> {
  /** the target table: its id (a uuid), or a name that the config's `target.tables` maps to one */
  table: string;
  legacyKey: string;
  /** puts the sent row into a state (a workflow run); the runner adopts a run for each row it sends. Return undefined for a row that has none. */
  run?: (row: S, values: T) => RunSpec | undefined;
  /** the values to write over a row whose legacy row is gone (for example `{ legacy_deleted: true }`); without it a delete is not applied */
  deleted?: Record<string, unknown>;
}

/** The run of a row: the runner adds the row id. Times are ISO text with an offset. */
export interface RunSpec {
  workflowId: string;
  stateKey: string;
  startedAt: string;
  stateEnteredAt?: string;
}

/**
 * A reconciliation check: two numbers that should agree, measured by the step's author (a count, a foreign-key orphan count, a sum, or
 * any query that gives one number). It never carries row values. A check that fails with `stop: true` stops the run.
 */
export interface Check {
  id: string;
  kind: 'count' | 'fk' | 'sum' | 'sql';
  expected: (ctx: StepCtx) => Promise<number>;
  actual: (ctx: StepCtx) => Promise<number>;
  /** the most `actual` may differ from `expected` (default 0: exact) */
  tolerance?: number;
  stop?: boolean;
}

const CHECK_KINDS: readonly string[] = ['count', 'fk', 'sum', 'sql'];
const CHECK_ID = /^[a-z][a-z0-9_]{0,63}$/;

/** Throws when a check is not well formed, or when two checks share an id. Strict: `stop` is a real boolean, `tolerance` a finite number. */
export function validateChecks(checks: unknown): void {
  if (!Array.isArray(checks)) throw new Error('checks must be a list');
  const seen = new Set<string>();
  for (const c of checks as Partial<Check>[]) {
    if (typeof c !== 'object' || c === null) throw new Error('a check is an object');
    if (typeof c.id !== 'string' || !CHECK_ID.test(c.id)) throw new Error('invalid check id: lower-case letters, digits and underscores, 1 to 64 characters');
    if (seen.has(c.id)) throw new Error(`check ${c.id} appears twice`);
    seen.add(c.id);
    if (typeof c.kind !== 'string' || !CHECK_KINDS.includes(c.kind)) throw new Error(`check ${c.id}: kind must be count, fk, sum or sql`);
    if (typeof c.expected !== 'function') throw new Error(`check ${c.id}: expected must be a function`);
    if (typeof c.actual !== 'function') throw new Error(`check ${c.id}: actual must be a function`);
    if (c.tolerance !== undefined && (typeof c.tolerance !== 'number' || !Number.isFinite(c.tolerance) || c.tolerance < 0)) throw new Error(`check ${c.id}: tolerance must be a finite number, 0 or more`);
    if (c.stop !== undefined && typeof c.stop !== 'boolean') throw new Error(`check ${c.id}: stop must be true or false`);
  }
}

/** One target column of a step's column map: a plain column name, or a column with a legacy ref to resolve and/or a unit to convert. */
export type ColumnSpec = string | { column: string; ref?: { step: string }; unit?: 'paise_to_rupees' };
/** Transform key -> target column. Keys that are not listed are dropped before the bulk call. */
export type ColumnMap = Record<string, ColumnSpec>;

const COLUMN_UNITS: readonly string[] = ['paise_to_rupees'];
const COLUMN_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

function validateColumns(id: string, columns: unknown, dependsOn: string[]): void {
  const bad = (why: string): never => {
    throw new Error(`step ${id}: columns ${why}`);
  };
  if (typeof columns !== 'object' || columns === null || Array.isArray(columns)) return bad('must be an object');
  const entries = Object.entries(columns as Record<string, unknown>);
  if (entries.length === 0) bad('must map at least one key');
  const used = new Set<string>();
  for (const [key, spec] of entries) {
    let column: unknown = spec;
    if (typeof spec === 'object' && spec !== null && !Array.isArray(spec)) {
      const o = spec as { column?: unknown; ref?: unknown; unit?: unknown };
      column = o.column;
      for (const k of Object.keys(o)) if (k !== 'column' && k !== 'ref' && k !== 'unit') bad(`key ${key}: unknown field ${k}`);
      if (o.unit !== undefined && (typeof o.unit !== 'string' || !COLUMN_UNITS.includes(o.unit))) bad(`key ${key}: unit must be paise_to_rupees`);
      if (o.ref !== undefined) {
        const r = o.ref as { step?: unknown };
        if (typeof r !== 'object' || r === null || typeof r.step !== 'string' || !STEP_ID.test(r.step)) bad(`key ${key}: ref needs a step id`);
        else if (!dependsOn.includes(r.step)) bad(`key ${key}: ref step ${r.step} must be in dependsOn`);
        if (o.unit !== undefined) bad(`key ${key}: a column has a ref or a unit, not both`);
      }
    }
    if (typeof column !== 'string' || !COLUMN_NAME.test(column)) bad(`key ${key}: invalid column name`);
    if (used.has(column as string)) bad(`column ${String(column)} is mapped twice`);
    used.add(column as string);
  }
}

export interface StepCtx {
  runId: string;
  stepId: string;
  /** set for a pre-check: whether this is a full or a delta run (a "target is empty" check applies to a full load only) */
  mode?: 'full' | 'delta';
}

/**
 * What a transform answers for one source row: the row to send, a quarantine, or (for a folded duplicate) `{ rows: [], alias_of }`.
 * `alias_of` is the legacy id, in the same step, of the row this one is folded into: this row sends nothing of its own, and a `ref` to its id
 * in a later step resolves to that canonical row. The canonical id must be a row of its own (not itself an alias), and `rows` must be empty.
 */
export type TransformResult<T> = { rows: T[]; alias_of?: string } | { quarantine: { code: string; ref: string } };

export interface Step<S = unknown, T = unknown> {
  id: string;
  dependsOn: string[];
  source: SourceQuery;
  /** the keyset read the runner pages through (`source.source` names which database it runs against) */
  query?: KeysetQuery;
  /** how a delta run selects rows (default: keydiff over `query`) */
  delta?: DeltaSpec;
  transform: (row: S, ctx: StepCtx) => TransformResult<T>;
  target: TargetSpec<S, T>;
  /** the target column of each transform key; without it the transform output is sent as it is */
  columns?: ColumnMap;
  /**
   * Off by default (the raw keyset value, as text, is the legacy id). When true, the legacy id the kit uses everywhere after the read (target
   * row id, `legacy.id`, row hashes, checkpoint, quarantine, skips, aliases, refs to this step, overrides) is `o2:` + hex HMAC-SHA256 of the
   * source, the target table and the raw value under `MIG_HASH_KEY`, so the raw value never leaves the source read. The transform (and
   * `target.run`) still see the raw row, and the transform names raw ids in `alias_of` and refs; the kit derives the opaque ids. The transform must not put the raw id in its values.
   */
  opaqueLegacyId?: boolean;
  /** checks that run before the step writes anything; one that fails (or cannot be measured) fails the step with no write */
  preChecks: Check[];
  checks: Check[];
}

const STEP_ID = /^[a-z][a-z0-9_]{0,63}$/;

function validateQuery(id: string, q: unknown): void {
  const bad = (why: string): never => {
    throw new Error(`step ${id}: query ${why}`);
  };
  if (typeof q !== 'object' || q === null || Array.isArray(q)) return bad('must be an object');
  const k = q as Partial<KeysetQuery>;
  if ((k.table === undefined) === (k.sql === undefined)) bad('needs a table or a sql, not both');
  if (k.table !== undefined && (typeof k.table !== 'string' || k.table === '')) bad('needs a table');
  if (k.sql !== undefined) {
    try {
      checkStepSql(k.sql);
    } catch (e) {
      if (e instanceof StepSqlRefused) bad(`sql is refused (${e.code})`);
      throw e;
    }
  }
  if (!Array.isArray(k.columns) || k.columns.length === 0 || k.columns.some((c) => typeof c !== 'string' || c === '')) bad('needs a list of column names');
  if (typeof k.id !== 'string' || k.id === '') bad('needs an id column');
  if (!k.columns!.includes(k.id!)) bad('must read its id column');
  if (k.updatedAt !== undefined && (typeof k.updatedAt !== 'string' || !k.columns!.includes(k.updatedAt))) bad('must read its updatedAt column');
}

export function defineStep<S, T>(def: {
  id: string;
  dependsOn?: string[];
  source: SourceQuery;
  query?: KeysetQuery;
  delta?: DeltaSpec;
  transform: (row: S, ctx: StepCtx) => TransformResult<T>;
  target: TargetSpec<S, T>;
  columns?: ColumnMap;
  opaqueLegacyId?: boolean;
  preChecks?: Check[];
  checks?: Check[];
}): Step<S, T> {
  if (!STEP_ID.test(def.id)) throw new Error(`invalid step id: ${def.id}`);
  validateChecks(def.checks ?? []);
  validateChecks(def.preChecks ?? []);
  if (def.query !== undefined) validateQuery(def.id, def.query);
  if (def.delta !== undefined) {
    if (typeof def.delta !== 'object' || def.delta === null) throw new Error(`step ${def.id}: delta must be a delta spec`);
    if (def.delta.query === undefined) throw new Error(`step ${def.id}: delta needs its own query`);
    validateQuery(def.id, def.delta.query);
  }
  if (def.target.run !== undefined && typeof def.target.run !== 'function') throw new Error(`step ${def.id}: target.run must be a function`);
  const del = def.target.deleted;
  if (del !== undefined && (typeof del !== 'object' || del === null || Array.isArray(del) || Object.keys(del).length === 0)) throw new Error(`step ${def.id}: target.deleted must be an object with at least one value`);
  const dependsOn = def.dependsOn ?? [];
  if (dependsOn.includes(def.id)) throw new Error(`step ${def.id} depends on itself`);
  if (def.columns !== undefined) validateColumns(def.id, def.columns, dependsOn);
  if (def.opaqueLegacyId !== undefined && typeof def.opaqueLegacyId !== 'boolean') throw new Error(`step ${def.id}: opaqueLegacyId must be true or false`);
  return {
    id: def.id,
    dependsOn: [...dependsOn],
    source: def.source,
    ...(def.query === undefined ? {} : { query: def.query }),
    ...(def.delta === undefined ? {} : { delta: def.delta }),
    transform: def.transform,
    target: def.target,
    ...(def.columns === undefined ? {} : { columns: { ...def.columns } }),
    ...(def.opaqueLegacyId === undefined ? {} : { opaqueLegacyId: def.opaqueLegacyId }),
    preChecks: def.preChecks ?? [],
    checks: def.checks ?? [],
  };
}
