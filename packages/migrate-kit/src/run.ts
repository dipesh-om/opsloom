import { createHash, createHmac, randomBytes } from 'node:crypto';
import { ControlError, HASH_BATCH_MAX, type Control } from './control.ts';
import { checkHashKey, DeltaError, deltaPlan, HASH_KEY_RULE, hashRow, isLegacyHash, type DeltaSpec } from './delta.ts';
import type { Logger } from './log.ts';
import { applyOverrides, recordSkip, type Overrides } from './quarantine.ts';
import { preChecksPass, runChecks } from './recon.ts';
import { runGraph, type GraphOutcome, type StepOutcome } from './graph.ts';
import { SourceError, SourceRefused, type Row, type Source } from './sources/source.ts';
import type { Step } from './step.ts';
import { TargetError, TargetRefused, type BatchInfo, type BulkRow, type BulkRunItem, type Target } from './target.ts';

// The runner: `migrate run`. Each step reads its source in keyset batches, skips rows whose hash is unchanged, transforms the rest, sends them
// to the staging target through the import API and, only for the rows the target accepted, stores their hash and moves the checkpoint.
// A full load goes through the same delta engine (keydiff over every row), so it leaves the row hashes a later delta compares with.
// Everything it logs or returns is ids, counts and codes.

export class RunRefused extends Error {
  /** a short code for callers (`hash_key_missing`, `hash_key_invalid`, or `run_refused` for the others) */
  readonly code: string;
  constructor(message: string, code = 'run_refused') {
    super(message);
    this.name = 'RunRefused';
    this.code = code;
  }

  /** The refusal for a key `checkHashKey` did not pass: a fixed message and code, never the key. */
  static hashKey(code: 'hash_key_missing' | 'hash_key_invalid'): RunRefused {
    return new RunRefused(`${code}: ${code === 'hash_key_missing' ? 'a real run needs MIG_HASH_KEY; ' : ''}${HASH_KEY_RULE}`, code);
  }
}

export interface RunDeps {
  control: Control;
  /** already past the staging check: `openTarget` is the only way to get one */
  target: Target;
  /** the open sources, by the names the steps use */
  sources: Record<string, Source>;
  steps: Step[];
  log: Logger;
  /** step `target.table` names that are not table ids, mapped to ids */
  tables?: Record<string, string>;
  overrides?: Overrides;
  /** tests: the clock handed to the window strategy */
  now?: () => Date;
  /**
   * The secret row hashes are keyed with (`MIG_HASH_KEY`): exactly 64 hex characters (32 random bytes as hex, no newline), taken as
   * given (never trimmed; see `checkHashKey`). A real run refuses to start without it (`hash_key_missing`); any run, dry or real, refuses
   * one in another form (`hash_key_invalid`). A dry run without it uses a random key for that process only, so every row it compares reads
   * as changed. It is never logged, returned or put in an error.
   */
  hashKey?: string;
}

export interface RunOptions {
  mode: 'full' | 'delta';
  /** run only these steps and what they depend on */
  only?: string[];
  /** read and transform, count what would happen; send nothing and write nothing to the control database */
  dryRun: boolean;
  concurrency: number;
  /** after a kill: end the run that is still marked running and start this one */
  takeover?: boolean;
  /** start even though the newest run was stopped by a failed stop-check */
  allowAfterStop?: boolean;
}

export interface MigrationResult {
  /** undefined for a dry run */
  runId: string | undefined;
  /** every selected step finished */
  ok: boolean;
  /** a failed stop-check ended the run as `stopped` */
  stopped: boolean;
  /** every reconciliation check passed (true when the run had none, or was a dry run) */
  reconOk: boolean;
  steps: GraphOutcome['steps'];
  /** per step, by name: read, changed, legacy_hash, sent, inserted, updated, unchanged, refused, quarantined, skipped, deleted, runs_* (and would_* in a dry run) */
  counts: Record<string, Record<string, number>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-z0-9_]{0,39}$/;

/** The id a legacy row gets in the target: the same for the same (source, table, legacy id), so the legacy link is claimed once and a re-run updates. */
export function rowIdFor(source: string, tableId: string, legacyId: string): string {
  const h = createHash('sha256').update(`${source}\u0000${tableId}\u0000${legacyId}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * The output tag of an opaque legacy id: like the `h2:` of a row hash, a short versioned tag, but a different one, so the two never mix.
 * It moves with the domain: `o2:` ids are the v2 construction, so an id of another construction can never pass for one.
 */
const OPAQUE_PREFIX = 'o2:';
const OPAQUE_ID = /^o2:[0-9a-f]{64}$/;
/** The fixed domain of the opaque id HMAC. A row hash HMACs canonical JSON (it starts with `{`); this input starts with the domain text. */
const OPAQUE_DOMAIN = 'migrate-kit/opaque-legacy-id/v2';

/**
 * The legacy id of a row of a step with `opaqueLegacyId`: `o2:` + hex HMAC-SHA256 under the run's key (the same key and key form as
 * `hashRow`: the 64 hex characters as given, as UTF-8 bytes) of `domain NUL source NUL tableId NUL raw`, where `tableId` is the resolved
 * target table id, the same table identity `rowIdFor` uses. The same for the same (key, source, table, raw id), so the id map is stable
 * across runs, and two steps on one source with the same raw id get different ids; one-way without the key. Never throws with the raw id or
 * the key in a message.
 */
function opaqueId(key: string, source: string, tableId: string, raw: string): string {
  return OPAQUE_PREFIX + createHmac('sha256', key).update(`${OPAQUE_DOMAIN}\u0000${source}\u0000${tableId}\u0000${raw}`).digest('hex');
}

/** How a step turns the raw key text of its rows into the legacy id the kit uses: unchanged, or the opaque id. */
type LegacyOf = (raw: string) => string;
function legacyOfStep(step: Step, p: Prepared, hashKey: string): LegacyOf | undefined {
  return step.opaqueLegacyId === true ? (raw) => opaqueId(hashKey, p.sourceName, p.tableId, raw) : undefined;
}

/** A failure as a code: the error's own text can hold a query, a value or a credential, so it is never kept. */
function codeOf(e: unknown): string {
  if (e instanceof TargetRefused) return 'target_refused';
  if (e instanceof TargetError) return 'target_error';
  if (e instanceof DeltaError) return 'delta_refused';
  if (e instanceof SourceRefused) return e.code === 'driver_missing' ? 'driver_missing' : 'source_refused';
  if (e instanceof SourceError) return 'source_error';
  if (e instanceof ControlError) return 'control_error';
  return 'step_error';
}

/** The failure codes that come from a source: a `step.failed` event with one of them names the source. */
const SOURCE_CODES: ReadonlySet<string> = new Set(['source_refused', 'source_error', 'driver_missing']);
const SOURCE_NAME = /^[a-z][a-z0-9_]{0,39}$/; // a configured source name (config.ts)

class StepFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function checkOptions(deps: RunDeps, o: RunOptions): void {
  if (o.mode !== 'full' && o.mode !== 'delta') throw new RunRefused('mode must be full or delta');
  for (const k of ['dryRun', 'takeover', 'allowAfterStop'] as const) {
    if (o[k] !== undefined && typeof o[k] !== 'boolean') throw new RunRefused(`${k} must be true or false`);
  }
  if (typeof o.dryRun !== 'boolean') throw new RunRefused('dryRun must be true or false');
  if (!Number.isSafeInteger(o.concurrency) || o.concurrency < 1) throw new RunRefused('concurrency must be a positive whole number');
  if (o.only !== undefined) {
    if (!Array.isArray(o.only) || o.only.some((s) => typeof s !== 'string')) throw new RunRefused('only must be a list of step ids');
    const known = new Set(deps.steps.map((s) => s.id));
    if (o.only.some((s) => !known.has(s))) throw new RunRefused('only names a step that does not exist');
  }
  // overrides are keyed by the legacy id the quarantine shows: for an opaque step that is the opaque id, so a raw one would silently never match
  const opaque = new Set(deps.steps.filter((s) => s.opaqueLegacyId === true).map((s) => s.id));
  for (const e of deps.overrides?.entries ?? []) {
    if (opaque.has(e.step) && !OPAQUE_ID.test(e.legacyId)) {
      throw new RunRefused(`overrides for step ${e.step} must name its opaque legacy ids (o2: and 64 hex characters, as \`migrate quarantine list\` shows them), not raw ids`, 'override_not_opaque');
    }
  }
}

/** The ids of the steps a run covers (the chosen ones and what they depend on), in definition order. */
function selectedIds(steps: Step[], only: string[] | undefined): string[] {
  if (only === undefined) return steps.map((s) => s.id);
  const byId = new Map(steps.map((s) => [s.id, s]));
  const want = new Set<string>();
  const add = (id: string): void => {
    if (want.has(id)) return;
    want.add(id);
    byId.get(id)?.dependsOn.forEach(add);
  };
  only.forEach(add);
  return steps.filter((s) => want.has(s.id)).map((s) => s.id);
}

/** The key for this run: the given one, as given, when `checkHashKey` passes it; a refusal when it is in another form or (real run) absent; a random one for a dry run without one. */
function hashKeyFor(given: unknown, dryRun: boolean): { key: string; ephemeral: boolean } {
  const check = checkHashKey(given);
  if (check === 'ok') return { key: given as string, ephemeral: false };
  if (check === 'hash_key_missing' && dryRun) return { key: randomBytes(32).toString('hex'), ephemeral: true };
  throw RunRefused.hashKey(check);
}

export async function runMigration(deps: RunDeps, opts: RunOptions): Promise<MigrationResult> {
  checkOptions(deps, opts);
  const { key: hashKey, ephemeral } = hashKeyFor(deps.hashKey, opts.dryRun); // before anything is read or recorded
  const { control, log } = deps;
  const covered = selectedIds(deps.steps, opts.only);
  const counts: Record<string, Record<string, number>> = {};

  let runId: string | undefined;
  if (!opts.dryRun) {
    const last = await control.latestRun();
    if (last?.status === 'stopped' && opts.allowAfterStop !== true) {
      throw new RunRefused(`the newest run (${last.id}) was stopped by a failed check; look at \`migrate recon\`, fix it, then start again with --allow-after-stop`);
    }
    runId = await control.startRun(opts.mode, { steps: covered, takeover: opts.takeover === true });
  }
  log.info('run.start', { ids: runId === undefined ? covered : [runId, ...covered].slice(0, 50), counts: { steps: covered.length }, codes: [opts.dryRun ? 'dry_run' : opts.mode, ...(ephemeral ? ['hash_key_ephemeral'] : [])] });
  const started = Date.now();

  let graph: GraphOutcome;
  try {
    graph = await runGraph(deps.steps, {
      only: opts.only,
      concurrency: opts.concurrency,
      run: async (step): Promise<StepOutcome> => {
        const mine: Record<string, number> = (counts[step.id] = {});
        const t0 = Date.now();
        try {
          if (opts.dryRun) await dryStep(deps, step, mine, hashKey, ephemeral);
          else await liveStep(deps, step, runId!, opts.mode, mine, hashKey);
          log.info('step.done', { ids: [step.id], counts: mine, seconds: (Date.now() - t0) / 1000 });
          return { status: 'done', counts: mine };
        } catch (e) {
          const code = e instanceof StepFailure ? e.code : codeOf(e);
          // the configured source the failure came from, by its name only (never its url); omitted for a failure of the target or the step
          const fromSource = SOURCE_CODES.has(code) && Object.hasOwn(deps.sources, step.source.source) && SOURCE_NAME.test(step.source.source);
          log.info('step.failed', { ids: [step.id], counts: mine, codes: [code], ...(fromSource ? { sources: [step.source.source] } : {}) });
          return { status: 'failed', code };
        }
      },
    });
  } catch (e) {
    if (runId !== undefined) await control.finishRun(runId, 'failed').catch(() => undefined);
    throw e;
  }

  let stopped = false;
  let reconOk = true;
  let reconThrew = false;
  if (runId !== undefined) {
    try {
      const done = deps.steps.filter((s) => graph.steps[s.id] === 'done');
      const checked = await runChecks(control, runId, done);
      reconOk = checked.ok;
      stopped = checked.stopped.length > 0; // runChecks has ended the run as stopped
    } catch (e) {
      log.info('recon.failed', { codes: [codeOf(e)] });
      reconOk = false;
      reconThrew = true; // checks that never ran are not a pass: the run ends failed, so it cannot look clean
    }
    if (!stopped) await control.finishRun(runId, graph.ok && !reconThrew ? 'succeeded' : 'failed');
  }
  log.info('run.end', { ids: runId === undefined ? undefined : [runId], codes: [stopped ? 'stopped' : graph.ok && !reconThrew ? 'ok' : 'failed'], seconds: (Date.now() - started) / 1000 });
  return { runId, ok: graph.ok, stopped, reconOk, steps: graph.steps, counts };
}

// ---- one step ----

interface Prepared {
  query: NonNullable<Step['query']>;
  source: Source;
  sourceName: string;
  tableId: string;
}

function prepare(deps: RunDeps, step: Step): Prepared {
  if (step.query === undefined) throw new StepFailure('no_query');
  const source = deps.sources[step.source.source];
  if (source === undefined) throw new StepFailure('unknown_source');
  const table = step.target.table;
  const tableId = UUID.test(table) ? table : deps.tables?.[table];
  if (tableId === undefined || !UUID.test(tableId)) throw new StepFailure('unknown_table');
  return { query: step.query, source, sourceName: step.source.source, tableId };
}

const bump = (c: Record<string, number>, k: string, by = 1): void => void (c[k] = (c[k] ?? 0) + by);
const reasonCode = (reason: unknown, fallback: string, prefix = ''): string => (typeof reason === 'string' && CODE.test(prefix + reason) ? prefix + reason : fallback);

type Outcome = { send: { values: Record<string, unknown>; row: Row } } | { alias: string } | { drop: 'skip' | 'quarantine' | 'empty'; code?: string };
const ALIAS_ID_MAX = 500; // like a legacy id in the control store

/** Overrides, then the transform; never lets the transform's error text out. */
function shape(deps: RunDeps, step: Step, runId: string, legacyId: string, row: Row, legacyOf: LegacyOf | undefined): Outcome & { skipCodes?: string[] } {
  let src = row;
  if (deps.overrides !== undefined) {
    try {
      const a = applyOverrides(deps.overrides, step.id, legacyId, row);
      if (a.kind === 'skip') return { drop: 'skip', skipCodes: a.codes };
      src = a.row;
    } catch {
      return { drop: 'quarantine', code: 'override_error' };
    }
  }
  let t: ReturnType<Step['transform']>;
  try {
    t = step.transform(src, { runId, stepId: step.id });
  } catch {
    return { drop: 'quarantine', code: 'transform_error' };
  }
  if (typeof t !== 'object' || t === null) return { drop: 'quarantine', code: 'transform_error' };
  if ('quarantine' in t) return { drop: 'quarantine', code: t.quarantine.code };
  if (!Array.isArray(t.rows)) return { drop: 'quarantine', code: 'transform_error' };
  if (t.alias_of !== undefined) {
    const to: unknown = t.alias_of;
    if (typeof to !== 'string' || to === '' || to.length > ALIAS_ID_MAX) return { drop: 'quarantine', code: 'transform_error' };
    if (t.rows.length !== 0) return { drop: 'quarantine', code: 'alias_with_row' }; // a folded row must not also create a row
    const toId = legacyOf === undefined ? to : legacyOf(to); // the transform names the raw id; an opaque step stores the opaque one
    if (toId === legacyId) return { drop: 'quarantine', code: 'alias_self' };
    return { alias: toId };
  }
  if (t.rows.length === 0) return { drop: 'empty' };
  if (t.rows.length > 1) return { drop: 'quarantine', code: 'too_many_rows' };
  const values = t.rows[0];
  if (typeof values !== 'object' || values === null || Array.isArray(values)) return { drop: 'quarantine', code: 'transform_error' };
  return { send: { values: values as Record<string, unknown>, row: src } };
}

type Mapped = { values: Record<string, unknown> } | { drop: string };

/** Integer paise as a decimal string of rupees with two decimals, by string arithmetic (no float): 118000 -> "1180.00". Undefined when it is not a whole number. */
export function paiseToRupees(v: unknown): string | undefined {
  let n: bigint;
  if (typeof v === 'bigint') n = v;
  else if (typeof v === 'number' && Number.isSafeInteger(v)) n = BigInt(v);
  else if (typeof v === 'string' && /^-?\d+$/.test(v)) n = BigInt(v);
  else return undefined;
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString().padStart(3, '0');
  return `${neg ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

const isLegacyRef = (v: unknown): v is { source: string; id: string } =>
  typeof v === 'object' && v !== null && typeof (v as { source?: unknown }).source === 'string' && typeof (v as { id?: unknown }).id === 'string' && (v as { id: string }).id !== '';

/**
 * Applies a step's column map to a transformed row. Keys that are not mapped are dropped. A `ref` key holds a legacy ref `{ source, id }` and
 * becomes the target row id of that row, if the referenced step has accepted it (its hash is stored) and the ref names that step's own
 * source; otherwise the row is an orphan. A null ref stays null. A `paise_to_rupees` key must be whole paise. The ref step's
 * table is its `target.table` resolved like the step's own. A mapped key that is absent (or undefined) is quarantined `missing_column`: a mistyped key never sends null.
 */
async function mapColumns(deps: RunDeps, step: Step, items: { values: Record<string, unknown> }[], hashKey: string): Promise<Mapped[]> {
  const map = step.columns;
  if (map === undefined) return items.map((i) => ({ values: i.values }));
  // a ref names the raw id of a row of the ref step; when that step is opaque its legacy ids are the opaque ones, under the ref's source
  // (and the ref step's table, as its own ids are made); a ref step with no resolvable table makes every ref to it an orphan below
  const opaqueRef = new Set(deps.steps.filter((s) => s.opaqueLegacyId === true).map((s) => s.id));
  const tableOf = (id: string): { tableId: string; source: string } | undefined => {
    const s = deps.steps.find((x) => x.id === id);
    if (s === undefined) return undefined;
    const t = UUID.test(s.target.table) ? s.target.table : deps.tables?.[s.target.table];
    return t !== undefined && UUID.test(t) ? { tableId: t, source: s.source.source } : undefined;
  };
  const refId = (refStep: string, v: { source: string; id: string }): string | undefined => {
    if (!opaqueRef.has(refStep)) return v.id;
    const t = tableOf(refStep);
    return t === undefined ? undefined : opaqueId(hashKey, v.source, t.tableId, v.id);
  };
  const known = new Map<string, Set<string>>(); // ref step id -> legacy ids it has accepted (an alias counts as accepted when its canonical id has been)
  const canonOf = new Map<string, Map<string, string>>(); // ref step id -> alias id -> canonical id
  const wanted = new Map<string, Set<string>>();
  for (const it of items) {
    for (const [key, spec] of Object.entries(map)) {
      if (typeof spec === 'string' || spec.ref === undefined) continue;
      const v = it.values[key];
      const id = isLegacyRef(v) ? refId(spec.ref.step, v) : undefined;
      if (id !== undefined) (wanted.get(spec.ref.step) ?? wanted.set(spec.ref.step, new Set()).get(spec.ref.step)!).add(id);
    }
  }
  for (const [refStep, ids] of wanted) {
    const found = new Set<string>();
    const all = [...ids];
    const aliasTo = new Map<string, string>();
    for (let i = 0; i < all.length; i += HASH_BATCH_MAX) for (const [a, canonical] of await deps.control.resolveAliases(refStep, all.slice(i, i + HASH_BATCH_MAX))) aliasTo.set(a, canonical);
    // an alias is judged by its canonical id's stored hash; its own stored answer ("no rows") says nothing about the row it resolves to
    const look = [...new Set(all.map((id) => aliasTo.get(id) ?? id))];
    const hashed = new Set<string>();
    for (let i = 0; i < look.length; i += HASH_BATCH_MAX) for (const id of (await deps.control.rowHashes(refStep, look.slice(i, i + HASH_BATCH_MAX))).keys()) hashed.add(id);
    for (const id of all) if (hashed.has(aliasTo.get(id) ?? id)) found.add(id);
    known.set(refStep, found);
    canonOf.set(refStep, aliasTo);
  }
  return items.map((it) => {
    const out: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(map)) {
      if (!(key in it.values) || it.values[key] === undefined) return { drop: 'missing_column' as const }; // a mistyped key must not send null for every row
      const v = it.values[key];
      if (typeof spec === 'string') {
        out[spec] = v;
      } else if (spec.ref !== undefined) {
        if (v === null || v === undefined) out[spec.column] = null;
        else {
          const t = tableOf(spec.ref.step);
          if (!isLegacyRef(v) || t === undefined || v.source !== t.source) return { drop: 'fk_orphan' as const };
          const id = refId(spec.ref.step, v);
          if (id === undefined || known.get(spec.ref.step)?.has(id) !== true) return { drop: 'fk_orphan' as const };
          out[spec.column] = rowIdFor(v.source, t.tableId, canonOf.get(spec.ref.step)?.get(id) ?? id);
        }
      } else if (spec.unit === 'paise_to_rupees') {
        if (v === null || v === undefined) out[spec.column] = null;
        else {
          const r = paiseToRupees(v);
          if (r === undefined) return { drop: 'bad_column_value' as const };
          out[spec.column] = r;
        }
      } else out[spec.column] = v;
    }
    return { values: out };
  });
}

async function liveStep(deps: RunDeps, step: Step, runId: string, mode: 'full' | 'delta', c: Record<string, number>, hashKey: string): Promise<void> {
  const { control, target } = deps;
  const p = prepare(deps, step);
  if (!(await preChecksPass(step, runId, mode))) throw new StepFailure('pre_check_failed'); // before any batch is opened: nothing is written
  // a full load looks at every row and stores each accepted row's hash, so the first delta can tell what was edited or deleted since
  const spec: DeltaSpec = mode === 'delta' && step.delta !== undefined ? step.delta : { strategy: 'keydiff', query: p.query };
  const opened: BatchInfo[] = [];
  const batches: Partial<Record<'rows' | 'runs', BatchInfo>> = {};
  const batch = async (kind: 'rows' | 'runs'): Promise<BatchInfo> => {
    const b = (batches[kind] ??= await target.openBatch(kind, p.tableId, p.sourceName, `${kind}:${p.tableId}:${p.sourceName}:${runId}`));
    if (!opened.includes(b)) opened.push(b);
    return b;
  };
  const quarantine = async (legacyId: string, code: string): Promise<void> => {
    await control.recordQuarantine(runId, step.id, legacyId, code);
    bump(c, 'quarantined');
  };

  let mayHaveAliases = (await control.aliasCounts())[step.id] !== undefined; // saves a lookup per batch for the many steps that never fold
  // the raw key text drives only the source read (its keyset paging); from here on every id is `legacyOf` of it
  const legacyOf = legacyOfStep(step, p, hashKey);
  for await (const item of deltaPlan({ id: step.id, delta: spec }, p.source, control, { runId, now: deps.now, hashKey, ...(legacyOf === undefined ? {} : { legacyIdOf: legacyOf }) })) {
    const notAccepted = new Set<string>();
    if ('upsert' in item) {
      bump(c, 'changed', item.upsert.length);
      bump(c, 'read', item.upsert.length);
      if (item.legacyHashes > 0) bump(c, 'legacy_hash', item.legacyHashes); // sent again only because the stored hash was a legacy md5
      const rows: BulkRow[] = [];
      const meta = new Map<string, { legacyId: string; src: Row; values: Record<string, unknown> }>();
      const shaped = item.upsert.map((row) => {
        const raw = String(row[p.query.id]);
        const legacyId = legacyOf === undefined ? raw : legacyOf(raw);
        return { row, legacyId, o: shape(deps, step, runId, legacyId, row, legacyOf) };
      });
      // aliases: a row that folds into another. The later declaration loses a chain (alias of an alias), so a run in key order is deterministic.
      const aliasRows = shaped.filter((x): x is typeof x & { o: { alias: string } } => 'alias' in x.o);
      const batchAlias = new Set(aliasRows.map((x) => x.legacyId));
      const storedAlias = aliasRows.length === 0 ? new Map<string, string>() : await control.resolveAliases(step.id, [...new Set(aliasRows.map((x) => x.o.alias))]);
      const storedTargets = aliasRows.length === 0 ? new Set<string>() : await control.aliasTargets(step.id, aliasRows.map((x) => x.legacyId));
      const acceptedAlias = new Map<string, string>();
      const pointedAt = new Set<string>();
      const sendable = shaped.filter((x): x is typeof x & { o: { send: { values: Record<string, unknown>; row: Row } } } => 'send' in x.o);
      const mapped = await mapColumns(deps, step, sendable.map((x) => ({ values: x.o.send.values })), hashKey);
      const mappedOf = new Map(sendable.map((x, i) => [x.legacyId, mapped[i]!]));
      for (const { legacyId, o } of shaped) {
        if ('send' in o) {
          const m = mappedOf.get(legacyId)!;
          if ('drop' in m) {
            await quarantine(legacyId, m.drop);
            notAccepted.add(legacyId);
            continue;
          }
          const values = m.values;
          const id = rowIdFor(p.sourceName, p.tableId, legacyId);
          rows.push({ id, values, legacy: { source: p.sourceName, id: legacyId } });
          meta.set(id, { legacyId, src: o.send.row, values });
        } else if ('alias' in o) {
          const to = o.alias;
          // A stored alias counts as a chain even when its id is also in this batch: it is removed only if that row's new answer is accepted, which is not
          // known yet. Refusing is safe (the row is retried, and succeeds next run once the stored alias is gone). An alias declared and accepted earlier in
          // this batch counts too.
          const toIsAlias = acceptedAlias.has(to) || storedAlias.has(to);
          if (toIsAlias || pointedAt.has(legacyId) || storedTargets.has(legacyId)) {
            await quarantine(legacyId, 'alias_chain'); // the canonical is itself an alias, or other ids already fold into this one
            notAccepted.add(legacyId);
          } else {
            acceptedAlias.set(legacyId, to);
            pointedAt.add(to);
          }
        } else if (o.drop === 'skip') {
          await recordSkip(control, runId, step.id, legacyId, o.skipCodes!);
          bump(c, 'skipped');
          notAccepted.add(legacyId);
        } else if (o.drop === 'quarantine') {
          await quarantine(legacyId, o.code!);
          notAccepted.add(legacyId);
        } // 'empty': the transform has nothing to send for this row, which is an answer; its hash is stored
      }
      const accepted: { id: string; legacyId: string; src: Row; values: Record<string, unknown> }[] = [];
      if (rows.length > 0) {
        const res = await target.bulkRows((await batch('rows')).id, rows);
        bump(c, 'sent', rows.length);
        bump(c, 'inserted', res.inserted);
        bump(c, 'updated', res.updated);
        bump(c, 'unchanged', res.unchanged);
        for (const r of res.results) {
          const m = meta.get(r.id);
          if (m === undefined) throw new StepFailure('target_error'); // an id we did not send
          if (r.status === 'refused') {
            bump(c, 'refused');
            await quarantine(m.legacyId, reasonCode(r.reason, 'refused'));
            notAccepted.add(m.legacyId);
          } else accepted.push({ id: r.id, ...m });
        }
      }
      if (step.target.run !== undefined && accepted.length > 0) {
        const items: BulkRunItem[] = [];
        const owner = new Map<string, string>();
        for (const a of accepted) {
          let spec: ReturnType<NonNullable<Step['target']['run']>>;
          try {
            spec = step.target.run(a.src as never, a.values as never);
          } catch {
            await quarantine(a.legacyId, 'run_error');
            notAccepted.add(a.legacyId);
            continue;
          }
          if (spec === undefined) continue;
          items.push({ rowId: a.id, ...spec });
          owner.set(a.id, a.legacyId);
        }
        if (items.length > 0) {
          const res = await target.bulkRuns((await batch('runs')).id, items, { timerPolicy: 'from_original_start' });
          bump(c, 'runs_adopted', res.adopted);
          bump(c, 'runs_moved', res.moved);
          bump(c, 'runs_unchanged', res.unchanged);
          bump(c, 'runs_refused', res.refused);
          for (const r of res.results) {
            const legacyId = owner.get(r.rowId);
            if (legacyId === undefined) throw new StepFailure('target_error');
            if (r.status === 'refused') {
              await quarantine(legacyId, reasonCode(r.reason, 'run_refused', 'run_'));
              notAccepted.add(legacyId);
            }
          }
        }
      }
      if (acceptedAlias.size > 0) {
        await control.saveAliases(runId, step.id, [...acceptedAlias].map(([aliasId, canonicalId]) => ({ aliasId, canonicalId })));
        mayHaveAliases = true;
        bump(c, 'aliases', acceptedAlias.size);
      }
      if (mayHaveAliases) {
        // a row answered another way (a row of its own, nothing) is no longer folded
        const settled = shaped.map((x) => x.legacyId).filter((id) => !batchAlias.has(id) && !notAccepted.has(id));
        const stale = settled.length === 0 ? new Map<string, string>() : await control.resolveAliases(step.id, settled);
        if (stale.size > 0) {
          await control.deleteAliases(runId, step.id, [...stale.keys()]);
          bump(c, 'aliases_removed', stale.size);
        }
      }
    } else {
      const folded = mayHaveAliases ? await control.resolveAliases(step.id, item.deleted) : new Map<string, string>();
      if (folded.size > 0) {
        await control.deleteAliases(runId, step.id, [...folded.keys()]); // a folded id never had a target row: there is nothing to mark deleted
        bump(c, 'aliases_removed', folded.size);
      }
      const ids = item.deleted.filter((id) => !folded.has(id));
      if (ids.length === 0) {
        // only folded ids: nothing to send
      } else if (step.target.deleted === undefined) {
        bump(c, 'delete_unmapped', ids.length); // the step has no way to say "deleted": it is counted and reported again next time
        ids.forEach((id) => notAccepted.add(id));
      } else {
        const rows: BulkRow[] = ids.map((legacyId) => ({ id: rowIdFor(p.sourceName, p.tableId, legacyId), values: { ...step.target.deleted! }, legacy: { source: p.sourceName, id: legacyId } }));
        const byId = new Map(rows.map((r, i) => [r.id, ids[i]!]));
        const res = await target.bulkRows((await batch('rows')).id, rows);
        bump(c, 'sent', rows.length);
        for (const r of res.results) {
          const legacyId = byId.get(r.id);
          if (legacyId === undefined) throw new StepFailure('target_error');
          if (r.status === 'refused') {
            bump(c, 'refused');
            await quarantine(legacyId, reasonCode(r.reason, 'delete_refused', 'delete_'));
            notAccepted.add(legacyId);
          } else bump(c, 'deleted');
        }
      }
    }
    await item.confirm(notAccepted.size > 0 ? { notAccepted: [...notAccepted] } : undefined);
  }
  for (const b of opened) await target.closeBatch(b.id);
}

/**
 * What a run would do, counted: reads the source and the stored hashes, writes nothing anywhere. Without MIG_HASH_KEY the hashes are made with a
 * random key, so they never match the stored ones (made with the real key) and every row counts as changed. It always scans every row, even when a delta
 * spec would narrow the read. A legacy row that comes back after being marked deleted is sent again, but nothing clears `legacy_deleted`.
 * An `opaqueLegacyId` step derives its ids with the same key: with the real key they match the stored ones and the counts are a real run's;
 * with the random key none match, so every row counts as changed and `would_delete` is left out (every stored id would look gone).
 */
async function dryStep(deps: RunDeps, step: Step, c: Record<string, number>, hashKey: string, ephemeral: boolean): Promise<void> {
  const { control } = deps;
  const p = prepare(deps, step);
  const legacyOf = legacyOfStep(step, p, hashKey);
  const seen = new Set<string>();
  for await (const batch of p.source.batches(p.query)) {
    const ids = batch.map((r) => (legacyOf === undefined ? String(r[p.query.id]) : legacyOf(String(r[p.query.id]))));
    const known = await control.rowHashes(step.id, ids);
    bump(c, 'read', batch.length);
    const shaped: ReturnType<typeof shape>[] = [];
    batch.forEach((row, i) => {
      seen.add(ids[i]!);
      const stored = known.get(ids[i]!);
      if (stored === hashRow(p.query, row, hashKey)) return; // a legacy md5 never equals: the row counts as changed
      if (isLegacyHash(stored)) bump(c, 'legacy_hash');
      bump(c, 'changed');
      shaped.push(shape(deps, step, 'dry-run', ids[i]!, row, legacyOf));
    });
    const sends = shaped.filter((o): o is Extract<typeof o, { send: unknown }> => 'send' in o);
    const mapped = await mapColumns(deps, step, sends.map((o) => ({ values: o.send.values })), hashKey);
    let k = 0;
    for (const o of shaped) {
      if ('send' in o) bump(c, 'drop' in mapped[k++]! ? 'would_quarantine' : 'would_send');
      else if ('alias' in o) bump(c, 'would_alias');
      else if (o.drop === 'skip') bump(c, 'would_skip');
      else if (o.drop === 'quarantine') bump(c, 'would_quarantine');
    }
  }
  if (legacyOf !== undefined && ephemeral) return; // no opaque id made with a random key matches a stored one: gone ids cannot be told
  for (let after: string | undefined; ; ) {
    const page = await control.hashedIds(step.id, after, HASH_BATCH_MAX);
    if (page.length === 0) break;
    for (const id of page) if (!seen.has(id)) bump(c, 'would_delete');
    after = page[page.length - 1];
  }
}

/** A failure as a code, for callers that print it (the CLI): never the error's own text. */
export const failureCode = codeOf;
