import { createHmac } from 'node:crypto';
import { HASH_BATCH_MAX, type CheckpointMark, type Control } from './control.ts';
import type { KeysetQuery, Row, Source } from './sources/source.ts';

// The delta engine: what has to be sent again since the last run. A strategy chooses which source rows to look at; then, always, a
// keyed hash (HMAC-SHA256, see `hashRow`) of each row is compared with the hash stored (`mig.rowhash`) when it was last sent, so an unchanged row is skipped. An edit that
// never touched the change time is caught only for rows that are read: all of them with keydiff, the last 6 weeks with window, and with
// watermark only those inside the overlap (older silent edits need a keydiff run). Errors name the step and a reason, never a row value.

export class DeltaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeltaError';
  }
}

export const DEFAULT_OVERLAP_MINUTES = 15;
export const DEFAULT_WINDOW_WEEKS = 6;
const MAX_OVERLAP_MINUTES = 1440;
const MAX_WINDOW_WEEKS = 520;
const DEFAULT_MAX_DELETED_FRACTION = 0.5;
const STEP_ID = /^[a-z][a-z0-9_]{0,63}$/;

export type DeltaSpec =
  /** rows changed since the checkpoint, read from `overlapMinutes` (default 15) before it, so a transaction that committed late is still seen */
  | { strategy: 'watermark'; query: KeysetQuery; overlapMinutes?: number }
  /** every key is read; a key that had been sent and is gone is reported `deleted` (refused when over `maxDeletedFraction` of the keys, default 0.5, unless `allowMassDelete`) */
  | { strategy: 'keydiff'; query: KeysetQuery; maxDeletedFraction?: number; allowMassDelete?: boolean }
  /** for tables with no change time: rows whose `column` is within the last `weeks` (default 6) are read again every run. The cutoff is UTC; the source sessions read in UTC (MySQL `time_zone`, Postgres `TimeZone`), so keep the column in UTC too. */
  | { strategy: 'window'; query: KeysetQuery; column: string; weeks?: number };

/**
 * One batch for the target. The runner sends it and then calls `confirm()`; only then are the row hashes stored and the checkpoint moved,
 * so a batch that was never accepted is simply offered again by the next run. Ask for the next item only after confirming the last one.
 */
export interface Confirm {
  /**
   * Legacy ids the target did not accept (refused rows). Their hashes are not stored (for a delete, not forgotten), so keydiff and window
   * offer them again; watermark does so only while they are inside the overlap, after that the quarantine (T14) owns them.
   * An id that is not in the batch is refused as a runner bug.
   */
  notAccepted?: string[];
}
/** `legacyHashes`: how many rows of `upsert` were sent only because their stored hash was a legacy (pre-`h2:`) md5. A count, never an id or a value. */
export type DeltaItem = { upsert: Row[]; legacyHashes: number; confirm(opts?: Confirm): Promise<void> } | { deleted: string[]; confirm(opts?: Confirm): Promise<void> };

export interface DeltaOptions {
  runId: string;
  /** the secret row hashes are keyed with (exactly 64 hex characters, see `checkHashKey`); never logged and never put in an error */
  hashKey: string;
  /** tests: the clock (window cutoff) */
  now?: () => Date;
  /**
   * The legacy id of a row from its raw key text (default: the raw text itself). Every id this engine stores, compares, confirms or reports
   * (row hashes, `notAccepted`, `deleted`) is this one; when given, the checkpoint's `id` is it too (resume follows `updatedAt`, never `id`).
   */
  legacyIdOf?: (raw: string) => string;
}

/** The prefix of a stored row hash made by `hashRow`. A stored value without it is a legacy (unkeyed md5) hash and never counts as unchanged. */
const HASH_PREFIX = 'h2:';
/** The length of `MIG_HASH_KEY`: exactly 64 hex characters (32 random bytes as hex, no newline). */
export const HASH_KEY_LENGTH = 64;
const HASH_KEY_FORMAT = /^[0-9a-fA-F]{64}$/;
/** The one message a key that fails `checkHashKey` is refused with. It never holds the key or any part of it. */
export const HASH_KEY_RULE = 'MIG_HASH_KEY must be exactly 64 hex characters';

/**
 * The one check of a row hash key (`MIG_HASH_KEY`): exactly 64 hex characters (32 random bytes as hex, no newline), taken as given:
 * nothing is trimmed, so a trailing newline or a leading space is refused. The key is used as-is (its UTF-8 bytes) as the HMAC key, not
 * hex-decoded. `hash_key_missing` when absent or empty, `hash_key_invalid` when present in any other form. The result never holds the key.
 */
export function checkHashKey(key: unknown): 'ok' | 'hash_key_missing' | 'hash_key_invalid' {
  if (key === undefined || key === null || key === '') return 'hash_key_missing';
  return typeof key === 'string' && HASH_KEY_FORMAT.test(key) ? 'ok' : 'hash_key_invalid';
}

/**
 * The hash of a row as the kit sends it: HMAC-SHA256 under `key` of the query's columns only, as canonical JSON (sorted keys, timestamps as
 * ISO text, bigints as text), hex, prefixed `h2:`. Keyed, so a stored hash of a short value (an id or account number) cannot be reversed
 * by trying every value. `key` is the run's secret (`MIG_HASH_KEY`), exactly 64 hex characters (`checkHashKey`); any other throws (the
 * error never holds it).
 */
export function hashRow(query: KeysetQuery, row: Row, key: string): string {
  const check = checkHashKey(key);
  if (check !== 'ok') throw new DeltaError(`${check}: ${HASH_KEY_RULE}`);
  const out: Record<string, unknown> = {};
  for (const col of [...query.columns].sort()) out[col] = canon(row[col]);
  return HASH_PREFIX + createHmac('sha256', key).update(JSON.stringify(out)).digest('hex');
}

/** A stored hash an earlier kit version wrote (unkeyed md5, no `h2:` prefix): the row is treated as changed and its hash is replaced once accepted. */
export const isLegacyHash = (stored: string | undefined): boolean => stored !== undefined && !stored.startsWith(HASH_PREFIX);

function canon(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === 'object') return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
  return v;
}

const TS = /^(\d{4})-(\d\d)-(\d\d)([ T])(\d\d):(\d\d):(\d\d)(\.\d{1,6})?(Z|[+-]\d\d(?::?\d\d)?)?$/;
function rejectedIn(opts: unknown, ids: string[]): Set<string> {
  const raw = (opts as Confirm | undefined)?.notAccepted;
  if (raw === undefined) return new Set();
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) throw new DeltaError('notAccepted must be a list of legacy ids');
  const inBatch = new Set(ids);
  if (raw.some((x) => !inBatch.has(x))) throw new DeltaError('notAccepted names an id that is not in the batch');
  return new Set(raw);
}
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** Moves a timestamp text back by whole minutes, keeping its own format (separator, fraction, zone). Throws `DeltaError` for a form it does not know. */
export function shiftTimestampText(text: string, minutes: number): string {
  const m = typeof text === 'string' ? TS.exec(text) : null;
  if (m === null) throw new DeltaError('the checkpoint timestamp is in a form the delta engine does not recognise');
  const [, y, mo, d, sep, h, mi, s, frac = '', zone = ''] = m;
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  const back = new Date(t - minutes * 60_000);
  // the components must round-trip, else the text named a day that does not exist (month 13, hour 25, ...)
  if (new Date(t).getUTCMonth() !== Number(mo) - 1 || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) throw new DeltaError('the checkpoint timestamp is in a form the delta engine does not recognise');
  return `${pad(back.getUTCFullYear(), 4)}-${pad(back.getUTCMonth() + 1)}-${pad(back.getUTCDate())}${sep}${pad(back.getUTCHours())}:${pad(back.getUTCMinutes())}:${pad(back.getUTCSeconds())}${frac}${zone}`;
}

export function deltaPlan(step: { id: string; delta: DeltaSpec }, source: Source, control: Control, opts: DeltaOptions): AsyncIterable<DeltaItem> {
  if (typeof step.id !== 'string' || !STEP_ID.test(step.id)) throw new DeltaError('invalid step id');
  if (typeof opts?.runId !== 'string' || opts.runId === '') throw new DeltaError('a delta needs the id of the run it belongs to');
  const spec = step.delta;
  const stepId = step.id;
  const runId = opts.runId;
  const now = opts.now ?? (() => new Date());
  const hashKey = opts.hashKey;
  const legacyIdOf = opts.legacyIdOf;
  if (legacyIdOf !== undefined && typeof legacyIdOf !== 'function') throw new DeltaError(`${stepId}: legacyIdOf must be a function`);
  const idOf = (row: Row, query: KeysetQuery): string => (legacyIdOf === undefined ? String(row[query.id]) : legacyIdOf(String(row[query.id])));
  const keyCheck = checkHashKey(hashKey);
  if (keyCheck !== 'ok') throw new DeltaError(`${stepId}: ${keyCheck}: ${HASH_KEY_RULE}`);
  const intIn = (v: unknown, name: string, lo: number, hi: number): number => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw new DeltaError(`${name} must be a whole number of ${lo}..${hi}`);
    return v;
  };

  switch (spec?.strategy) {
    case 'watermark': {
      if (spec.query.updatedAt === undefined) throw new DeltaError('the watermark strategy needs the query to have an updatedAt column');
      const overlap = intIn(spec.overlapMinutes ?? DEFAULT_OVERLAP_MINUTES, 'overlapMinutes', 0, MAX_OVERLAP_MINUTES);
      return watermark(spec.query, overlap);
    }
    case 'keydiff': {
      const frac = spec.maxDeletedFraction ?? DEFAULT_MAX_DELETED_FRACTION;
      if (typeof frac !== 'number' || !(frac > 0 && frac <= 1)) throw new DeltaError('maxDeletedFraction must be above 0 and at most 1');
      if (spec.allowMassDelete !== undefined && typeof spec.allowMassDelete !== 'boolean') throw new DeltaError('allowMassDelete must be true or false');
      return keydiff(spec.query, frac, spec.allowMassDelete === true);
    }
    case 'window': {
      const weeks = intIn(spec.weeks ?? DEFAULT_WINDOW_WEEKS, 'weeks', 1, MAX_WINDOW_WEEKS);
      if (typeof spec.column !== 'string' || spec.column === '') throw new DeltaError('the window strategy needs a column');
      return window(spec.query, spec.column, weeks);
    }
    default:
      throw new DeltaError('unknown delta strategy');
  }

  /** Only a run that is still running may be served: checked before anything is read, and again by every write. */
  async function assertRunning(): Promise<void> {
    let status: string | undefined;
    try {
      status = (await control.getRun(runId))?.status;
    } catch {
      throw new DeltaError(`${stepId}: invalid run id`);
    }
    if (status !== 'running') throw new DeltaError(`${stepId}: the run is not running (finished, taken over, or unknown)`);
  }

  /** Reads batches (as `read` yields them), hashes them, and turns each into the items a runner sees. */
  async function* items(query: KeysetQuery, read: AsyncIterable<Row[]>, baseRows: number, seen?: Set<string>, textMark = false): AsyncGenerator<DeltaItem> {
    let scanned = 0;
    let pending = false;
    for await (const batch of read) {
      if (pending) throw new DeltaError(`${stepId}: the previous batch was not confirmed before the next was asked for`);
      scanned += batch.length;
      const last = batch[batch.length - 1]!;
      const mark: CheckpointMark = { ...source.watermark(query, last) };
      if (textMark && typeof mark.updatedAt !== 'string') throw new DeltaError(`${stepId}: the change column must be read as timestamp text for the watermark strategy`);
      const rowsDone = baseRows + scanned;
      const ids = batch.map((r) => idOf(r, query));
      if (legacyIdOf !== undefined) mark.id = ids[ids.length - 1]!; // the raw key stays out of the control store
      const known = await control.rowHashes(stepId, ids);
      const changed: Row[] = [];
      const entries: { legacyId: string; hash: string }[] = [];
      let legacyHashes = 0;
      batch.forEach((row, i) => {
        seen?.add(ids[i]!);
        const hash = hashRow(query, row, hashKey);
        const stored = known.get(ids[i]!);
        // a legacy md5 is never equal: the row goes again and its hash is replaced by a keyed one when it is accepted
        if (stored !== hash) {
          if (isLegacyHash(stored)) legacyHashes++;
          changed.push(row);
          entries.push({ legacyId: ids[i]!, hash });
        }
      });
      if (changed.length === 0) {
        await control.checkpoint(runId, stepId, mark, rowsDone); // nothing to send, still progress
        continue;
      }
      pending = true;
      yield {
        upsert: changed,
        legacyHashes,
        async confirm(o) {
          if (!pending) return;
          const refused = rejectedIn(o, entries.map((e) => e.legacyId));
          const accepted = entries.filter((e) => !refused.has(e.legacyId));
          if (accepted.length > 0) await control.saveRowHashes(runId, stepId, accepted); // a refused row keeps its old hash, so it comes back
          await control.checkpoint(runId, stepId, mark, rowsDone);
          pending = false;
        },
      };
    }
    if (pending) throw new DeltaError(`${stepId}: the last batch was not confirmed`);
  }

  async function* watermark(query: KeysetQuery, overlapMinutes: number): AsyncGenerator<DeltaItem> {
    await assertRunning();
    const last = await control.lastCheckpoint(stepId);
    let q = query;
    if (last !== undefined) {
      const at = last.watermark.updatedAt;
      if (typeof at !== 'string') throw new DeltaError(`${stepId}: the last checkpoint has no updatedAt, so the delta cannot follow it`);
      q = { ...query, since: { column: query.updatedAt!, value: shiftTimestampText(at, overlapMinutes) } };
    }
    yield* items(query, source.batches(q), last?.rowsDone ?? 0, undefined, true);
  }

  async function* window(query: KeysetQuery, column: string, weeks: number): AsyncGenerator<DeltaItem> {
    await assertRunning();
    const cutoff = new Date(now().getTime() - weeks * 7 * 86_400_000);
    const value = cutoff.toISOString().slice(0, 19).replace('T', ' ');
    const q: KeysetQuery = { ...query, since: { column, value } };
    // a reload always starts from the beginning of the window, so the checkpoint only records how far it got
    yield* items(query, source.batches(q), 0);
  }

  async function* keydiff(query: KeysetQuery, maxFraction: number, allowMass: boolean): AsyncGenerator<DeltaItem> {
    await assertRunning();
    const seen = new Set<string>();
    yield* items(query, source.batches(query), 0, seen);
    // every key has been read: the ones with a stored hash and no row are gone
    const gone: string[] = [];
    let known = 0;
    for (let after: string | undefined; ; ) {
      const page = await control.hashedIds(stepId, after, HASH_BATCH_MAX);
      if (page.length === 0) break;
      known += page.length;
      for (const id of page) if (!seen.has(id)) gone.push(id);
      after = page[page.length - 1];
    }
    if (gone.length === 0) return;
    if (!allowMass && (seen.size === 0 || gone.length > known * maxFraction)) {
      throw new DeltaError(`${stepId}: ${gone.length} of ${known} known keys are missing from the source; refusing to delete that many (wrong database, or a filter that broke?)`);
    }
    for (let i = 0; i < gone.length; i += HASH_BATCH_MAX) {
      const chunk = gone.slice(i, i + HASH_BATCH_MAX);
      let done = false;
      yield {
        deleted: chunk,
        async confirm(o) {
          if (done) return;
          const refused = rejectedIn(o, chunk);
          const forget = chunk.filter((id) => !refused.has(id));
          if (forget.length > 0) await control.deleteRowHashes(runId, stepId, forget);
          done = true;
        },
      };
    }
  }
}
