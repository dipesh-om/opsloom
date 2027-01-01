import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// The kit's control schema (`mig`): runs, per-step checkpoints, and (for later steps) row hashes, quarantine, files and reconciliation.
// A step reads its last checkpoint to resume; the bulk API is idempotent by legacy id, so a batch sent twice after a kill lands once.
// The tables hold ids, counts, hashes and codes: never row values.

export class ControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlError';
  }
}

/** `stopped`: a reconciliation check that was set to stop the run failed (MIG1-T15). Like the others it is final. */
export type RunStatus = 'running' | 'succeeded' | 'failed' | 'aborted' | 'stopped';

/** Where a step stopped: plain JSON, the source's own key text (see the sources' `CheckpointMark`). */
export type CheckpointMark = Record<string, string | number>;

export interface RunInfo {
  id: string;
  mode: string;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | undefined;
  steps: string[];
}

export interface CheckpointInfo {
  runId: string;
  stepId: string;
  watermark: CheckpointMark;
  rowsDone: number;
}

export interface Control {
  /** Starts a run. Refuses while another is running, unless `takeover` (after a kill): the old one is marked aborted. */
  startRun(mode: string, opts?: { steps?: string[]; takeover?: boolean }): Promise<string>;
  /** Records where a step has got to (`rowsDone` counts the step's rows so far). A write older than the stored one is ignored. */
  checkpoint(runId: string, stepId: string, watermark: CheckpointMark, rowsDone: number): Promise<void>;
  /** The newest checkpoint of a step over all runs, or undefined if it never ran. */
  lastCheckpoint(stepId: string): Promise<CheckpointInfo | undefined>;
  /** Ends a running run. The same status again is fine; changing a finished run's status is an error. */
  finishRun(runId: string, status: Exclude<RunStatus, 'running'>): Promise<void>;
  getRun(runId: string): Promise<RunInfo | undefined>;
  /** The run that started last, whatever its status (undefined when nothing has run): a runner checks it before starting another. */
  latestRun(): Promise<RunInfo | undefined>;

  // Row hashes (`mig.rowhash`): the keyed hash (`hashRow`, `h2:` + 64 hex) of each row as last sent, so the delta engine can skip unchanged rows
  // and notice silent edits. A row stored by an earlier kit version holds a legacy md5 (32 hex, no prefix): it is returned as it is, never
  // compares equal to a fresh hash (so the row is sent again), and is overwritten by the keyed hash once the row is accepted.
  /** The stored hash of each of these legacy ids (at most 5000) that has one: `h2:` + 64 hex, or a legacy 32-hex md5 (see `isLegacyHash`). */
  rowHashes(stepId: string, legacyIds: string[]): Promise<Map<string, string>>;
  /** Stores or replaces hashes (at most 5000 per call, each id once; `h2:` + 64 lowercase hex only). Like `checkpoint`, only a run that is still running may write. */
  saveRowHashes(runId: string, stepId: string, entries: { legacyId: string; hash: string }[]): Promise<void>;
  /** Forgets hashes. Only a run that is still running may write. */
  deleteRowHashes(runId: string, stepId: string, legacyIds: string[]): Promise<void>;
  /** Hashed legacy ids of a step in byte order, after `after` if given, at most `limit` (1..5000): page through them. */
  hashedIds(stepId: string, after: string | undefined, limit: number): Promise<string[]>;

  // Aliases (`mig.idalias`): legacy ids of a step that resolve to another legacy id's row (a folded duplicate). Ids only, never a value.
  /** Stores aliases (at most 5000 per call, each alias id once, an alias is never its own canonical), replacing the canonical of an alias id that is already stored. Only a running run may write. */
  saveAliases(runId: string, stepId: string, entries: { aliasId: string; canonicalId: string }[]): Promise<void>;
  /** Forgets aliases by alias id (at most 5000). Only a running run may write. */
  deleteAliases(runId: string, stepId: string, aliasIds: string[]): Promise<void>;
  /** The canonical legacy id of each of these ids (at most 5000) that is a stored alias. */
  resolveAliases(stepId: string, legacyIds: string[]): Promise<Map<string, string>>;
  /** Which of these ids (at most 5000) are the canonical id of at least one stored alias. */
  aliasTargets(stepId: string, legacyIds: string[]): Promise<Set<string>>;
  /** How many aliases are stored per step (steps with none are left out). */
  aliasCounts(): Promise<Record<string, number>>;

  // Quarantine (`mig.quarantine`): rows the platform refused or the transform could not handle. Ids and codes only, never a value.
  /** Records a row once per run and code (true when new, false when this run already had it). Only a running run may record. */
  recordQuarantine(runId: string, stepId: string, legacyId: string, code: string): Promise<boolean>;
  /** A named person resolves an entry (true when it was open, false when it was already resolved or does not exist). The run may be over. */
  resolveQuarantine(runId: string, stepId: string, legacyId: string, code: string, resolvedBy: string): Promise<boolean>;
  /** The open entries of a step in one run (default: the newest run that covered the step), counted by code, and a page of their ids. */
  listQuarantine(stepId: string, opts?: { runId?: string; code?: string; limit?: number }): Promise<QuarantineList>;

  // Reconciliation (`mig.recon`): the result of each check, counts only.
  /** Stores results (at most 1000 per call, each step and check once), replacing an earlier result of the same check. Only a running run may write. */
  recordRecon(runId: string, rows: ReconRow[]): Promise<void>;
  /** A run's results in byte order of step id, then check id (none for a run without any). */
  listRecon(runId: string): Promise<ReconRow[]>;
  /** The steps that have a checkpoint in a run, in byte order of step id. */
  runProgress(runId: string): Promise<StepProgress[]>;
}

/** One reconciliation result: the two numbers as text (`n/a` when one could not be measured) and whether they agree. */
export interface ReconRow {
  stepId: string;
  checkId: string;
  expected: string;
  actual: string;
  ok: boolean;
}

/** How far a step got in one run: its rows so far and the whole seconds between its first and latest checkpoint write. */
export interface StepProgress {
  stepId: string;
  rowsDone: number;
  seconds: number;
}

export interface QuarantineList {
  /** the run the answer is about (undefined when no run has covered the step) */
  runId: string | undefined;
  /** open entries by code (only the chosen code when a code filter is given), all of them */
  counts: Record<string, number>;
  /** how many entries (of the chosen code, if any) are resolved */
  resolved: number;
  /** open entries in byte order, at most `limit` (default 1000) */
  ids: { legacyId: string; code: string }[];
  truncated: boolean;
}
export const QUARANTINE_LIST_DEFAULT = 1000;

export const HASH_BATCH_MAX = 5000;
export const RECON_BATCH_MAX = 1000;

const FINAL: readonly string[] = ['succeeded', 'failed', 'aborted', 'stopped'];
const SCHEMA = /^[a-z_][a-z0-9_]{0,30}$/;
const ROW_HASH = /^h2:[0-9a-f]{64}$/; // what `hashRow` makes; a legacy 32-hex md5 can still be read but is never written
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Input rules, the same for both stores.
function runIdOf(v: unknown): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new ControlError('invalid run id');
  return v.toLowerCase();
}
function nameOf(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > 200) throw new ControlError(`invalid ${what}`);
  return v;
}
function countOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new ControlError('rowsDone must be a whole number from 0 to 9007199254740991');
  return v;
}
function idsOf(v: unknown, distinct: boolean): string[] {
  if (!Array.isArray(v) || v.length > HASH_BATCH_MAX) throw new ControlError(`at most ${HASH_BATCH_MAX} legacy ids per call`);
  for (const x of v) if (typeof x !== 'string' || x === '' || x.length > 500) throw new ControlError('invalid legacy id');
  if (distinct && new Set(v).size !== v.length) throw new ControlError('a legacy id appears twice in one call');
  return v as string[];
}
function aliasesOf(v: unknown): { aliasId: string; canonicalId: string }[] {
  if (!Array.isArray(v) || v.length > HASH_BATCH_MAX) throw new ControlError(`at most ${HASH_BATCH_MAX} aliases per call`);
  const seen = new Set<string>();
  return v.map((e: unknown) => {
    if (typeof e !== 'object' || e === null) throw new ControlError('an alias is an object');
    const aliasId = legacyIdOf((e as { aliasId?: unknown }).aliasId);
    const canonicalId = legacyIdOf((e as { canonicalId?: unknown }).canonicalId);
    if (aliasId === canonicalId) throw new ControlError('an alias cannot be its own canonical id');
    if (seen.has(aliasId)) throw new ControlError('an alias id appears twice in one call');
    seen.add(aliasId);
    return { aliasId, canonicalId };
  });
}
function hashesOf(v: unknown): { legacyId: string; hash: string }[] {
  if (!Array.isArray(v)) throw new ControlError('entries must be a list');
  const ids = idsOf(
    v.map((e) => (typeof e === 'object' && e !== null ? (e as { legacyId?: unknown }).legacyId : undefined)),
    true,
  );
  return v.map((e, i) => {
    const hash = (e as { hash?: unknown }).hash;
    if (typeof hash !== 'string' || !ROW_HASH.test(hash)) throw new ControlError('a row hash must be h2: and 64 lowercase hex characters');
    return { legacyId: ids[i]!, hash };
  });
}
function limitOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > HASH_BATCH_MAX) throw new ControlError(`limit must be 1..${HASH_BATCH_MAX}`);
  return v;
}
function afterOf(v: unknown): string | undefined {
  if (v !== undefined && typeof v !== 'string') throw new ControlError('invalid after key');
  return v;
}

/** `2026-01-02 03:04:05.123456+00`: UTC with microseconds, the one text form both stores give (the SQL store builds it with to_char). */
function stamp(d: Date): string {
  return `${d.toISOString().slice(0, 19).replace('T', ' ')}.${String(d.getUTCMilliseconds()).padStart(3, '0')}000+00`;
}

const STEP = /^[a-z][a-z0-9_]{0,63}$/;
const CODE = STEP;
function quarantineStepOf(v: unknown): string {
  if (typeof v !== 'string' || !STEP.test(v)) throw new ControlError('invalid step id');
  return v;
}
function codeOf(v: unknown): string {
  if (typeof v !== 'string' || !CODE.test(v)) throw new ControlError('a quarantine code is lower-case letters, digits and underscores, 1 to 64 characters');
  return v;
}
function legacyIdOf(v: unknown): string {
  if (typeof v !== 'string' || v === '' || v.length > 500) throw new ControlError('invalid legacy id');
  return v;
}
function personOf(v: unknown): string {
  // shown back to people and written to files: a name, not a place to hide control characters
  if (typeof v !== 'string' || v.trim() === '' || v.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(v)) throw new ControlError('invalid name for resolvedBy');
  return v;
}
function listOptsOf(v: unknown): { runId?: string; code?: string; limit: number } {
  const o = (v ?? {}) as { runId?: unknown; code?: unknown; limit?: unknown };
  if (typeof o !== 'object') throw new ControlError('invalid options');
  const limit = o.limit === undefined ? QUARANTINE_LIST_DEFAULT : limitOf(o.limit);
  return { runId: o.runId === undefined ? undefined : runIdOf(o.runId), code: o.code === undefined ? undefined : codeOf(o.code), limit };
}
const RECON_NUMBER = /^(?:-?\d+(?:\.\d+)?(?:e[+-]\d+)?|n\/a)$/;
function reconRowsOf(v: unknown): ReconRow[] {
  if (!Array.isArray(v) || v.length > RECON_BATCH_MAX) throw new ControlError(`at most ${RECON_BATCH_MAX} results per call`);
  const seen = new Set<string>();
  return v.map((e: unknown) => {
    if (typeof e !== 'object' || e === null) throw new ControlError('a result is an object');
    const r = e as Partial<ReconRow>;
    const stepId = quarantineStepOf(r.stepId);
    if (typeof r.checkId !== 'string' || !STEP.test(r.checkId)) throw new ControlError('invalid check id');
    for (const x of [r.expected, r.actual]) if (typeof x !== 'string' || x.length > 64 || !RECON_NUMBER.test(x)) throw new ControlError('expected and actual are numbers as text, or n/a');
    if (typeof r.ok !== 'boolean') throw new ControlError('ok must be true or false');
    const key = `${stepId}\u0000${r.checkId}`;
    if (seen.has(key)) throw new ControlError('a check appears twice in one call');
    seen.add(key);
    return { stepId, checkId: r.checkId, expected: r.expected as string, actual: r.actual as string, ok: r.ok };
  });
}
const byteCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

function markOf(v: unknown): CheckpointMark {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ControlError('a watermark is an object of strings and numbers');
  if (Object.keys(v).length === 0) throw new ControlError('a watermark has at least one key');
  for (const x of Object.values(v)) {
    if (!(typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x)))) throw new ControlError('a watermark holds only strings and finite numbers');
  }
  return v as CheckpointMark;
}
function startOf(mode: unknown, opts: { steps?: string[]; takeover?: boolean } | undefined): { mode: string; steps: string[]; takeover: boolean } {
  const o = opts ?? {};
  if (o.takeover !== undefined && typeof o.takeover !== 'boolean') throw new ControlError('takeover must be true or false'); // not truthy: "false" must never abort a live run
  const steps = o.steps ?? [];
  if (!Array.isArray(steps) || steps.some((x) => typeof x !== 'string' || x.trim() === '') || new Set(steps).size !== steps.length) throw new ControlError('steps must be a list of distinct step ids');
  return { mode: nameOf(mode, 'mode'), steps: [...steps], takeover: o.takeover === true };
}

/**
 * The in-memory control, for tests and dry runs: the same rules as the SQL one, nothing persisted. `hashes`: the row-hash store to use, step id -> legacy id -> stored hash, so a test can
 * hold rows an earlier kit version stored (a legacy md5) the way the SQL store would.
 */
export function memoryControl(opts?: { now?: () => Date; hashes?: Map<string, Map<string, string>> }): Control {
  const now = opts?.now ?? ((): Date => new Date());
  const runs = new Map<string, RunInfo>();
  const checkpoints = new Map<string, CheckpointInfo & { seq: number; firstAt: number; lastAt: number }>();
  const recon = new Map<string, ReconRow>();
  let seq = 0;
  const hashes = opts?.hashes ?? new Map<string, Map<string, string>>();
  const forStep = (stepId: string): Map<string, string> => {
    let m = hashes.get(stepId);
    if (m === undefined) hashes.set(stepId, (m = new Map()));
    return m;
  };
  const aliases = new Map<string, Map<string, string>>(); // step -> alias id -> canonical id
  const aliasesOfStep = (stepId: string): Map<string, string> => {
    let m = aliases.get(stepId);
    if (m === undefined) aliases.set(stepId, (m = new Map()));
    return m;
  };
  const quarantined = new Map<string, { runId: string; stepId: string; legacyId: string; code: string; resolvedBy?: string }>();
  const need = (id: unknown): RunInfo => {
    const r = runs.get(runIdOf(id));
    if (r === undefined) throw new ControlError('no such run');
    return r;
  };
  return {
    async startRun(modeIn, optsIn) {
      const { mode, steps, takeover } = startOf(modeIn, optsIn);
      for (const r of runs.values()) {
        if (r.status !== 'running') continue;
        if (!takeover) throw new ControlError(`a run is already in progress (${r.id}); after a crash start with takeover`);
        r.status = 'aborted';
        r.finishedAt = stamp(now());
      }
      const id = randomUUID();
      runs.set(id, { id, mode, status: 'running', startedAt: stamp(now()), finishedAt: undefined, steps });
      return id;
    },
    async checkpoint(runIdIn, stepIdIn, markIn, rowsIn) {
      const runId = runIdOf(runIdIn);
      const stepId = nameOf(stepIdIn, 'step id');
      const watermark = markOf(markIn);
      const rowsDone = countOf(rowsIn);
      if (need(runId).status !== 'running') throw new ControlError('run is no longer running');
      const key = `${runId}\u0000${stepId}`;
      const had = checkpoints.get(key);
      if (had !== undefined && had.rowsDone > rowsDone) return;
      const at = now().getTime();
      checkpoints.set(key, { runId, stepId, watermark: structuredClone(watermark), rowsDone, seq: ++seq, firstAt: had?.firstAt ?? at, lastAt: at });
    },
    async lastCheckpoint(stepIdIn) {
      const stepId = nameOf(stepIdIn, 'step id');
      let best: (CheckpointInfo & { seq: number; firstAt: number; lastAt: number }) | undefined;
      for (const c of checkpoints.values()) if (c.stepId === stepId && (best === undefined || c.seq > best.seq)) best = c;
      if (best === undefined) return undefined;
      const { seq: _s, firstAt: _f, lastAt: _l, ...out } = best;
      return structuredClone(out);
    },
    async finishRun(runId, status) {
      const r = need(runId);
      if (!FINAL.includes(status)) throw new ControlError('a run ends as succeeded, failed, aborted or stopped');
      if (r.status === status) return;
      if (r.status !== 'running') throw new ControlError(`run already ${r.status}`);
      r.status = status;
      r.finishedAt = stamp(now());
    },
    async getRun(runId) {
      const r = runs.get(runIdOf(runId));
      return r === undefined ? undefined : { ...r, steps: [...r.steps] };
    },
    async latestRun() {
      const all = [...runs.values()]; // a Map keeps the order runs were started in
      const r = all[all.length - 1];
      return r === undefined ? undefined : { ...r, steps: [...r.steps] };
    },
    async saveAliases(runIdIn, stepIdIn, entriesIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const entries = aliasesOf(entriesIn);
      if (need(runId).status !== 'running') throw new ControlError('run is no longer running');
      const m = aliasesOfStep(stepId);
      for (const e of entries) m.set(e.aliasId, e.canonicalId);
    },
    async deleteAliases(runIdIn, stepIdIn, idsIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const ids = idsOf(idsIn, false);
      if (need(runId).status !== 'running') throw new ControlError('run is no longer running');
      const m = aliasesOfStep(stepId);
      for (const id of ids) m.delete(id);
    },
    async resolveAliases(stepIdIn, idsIn) {
      const m = aliasesOfStep(quarantineStepOf(stepIdIn));
      const out = new Map<string, string>();
      for (const id of idsOf(idsIn, false)) if (m.has(id)) out.set(id, m.get(id)!);
      return out;
    },
    async aliasTargets(stepIdIn, idsIn) {
      const m = aliasesOfStep(quarantineStepOf(stepIdIn));
      const want = new Set(idsOf(idsIn, false));
      const out = new Set<string>();
      for (const canonical of m.values()) if (want.has(canonical)) out.add(canonical);
      return out;
    },
    async aliasCounts() {
      const out: Record<string, number> = {};
      for (const [step, m] of [...aliases].sort(([a], [b]) => byteCmp(a, b))) if (m.size > 0) out[step] = m.size;
      return out;
    },
    async recordQuarantine(runIdIn, stepIdIn, idIn, codeIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const legacyId = legacyIdOf(idIn);
      const code = codeOf(codeIn);
      if (need(runId).status !== 'running') throw new ControlError('run is no longer running');
      const key = [runId, stepId, legacyId, code].join('\u0000');
      if (quarantined.has(key)) return false;
      quarantined.set(key, { runId, stepId, legacyId, code });
      return true;
    },
    async resolveQuarantine(runIdIn, stepIdIn, idIn, codeIn, byIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const legacyId = legacyIdOf(idIn);
      const code = codeOf(codeIn);
      const by = personOf(byIn);
      need(runId);
      const e = quarantined.get([runId, stepId, legacyId, code].join('\u0000'));
      if (e === undefined || e.resolvedBy !== undefined) return false;
      e.resolvedBy = by;
      return true;
    },
    async listQuarantine(stepIdIn, optsIn) {
      const stepId = quarantineStepOf(stepIdIn);
      const o = listOptsOf(optsIn);
      let runId = o.runId;
      if (runId === undefined) for (const r of runs.values()) if (r.steps.length === 0 || r.steps.includes(stepId)) runId = r.id; // the newest one covering the step
      const counts: Record<string, number> = {};
      let resolved = 0;
      const open: { legacyId: string; code: string }[] = [];
      for (const e of quarantined.values()) {
        if (e.runId !== runId || e.stepId !== stepId || (o.code !== undefined && e.code !== o.code)) continue;
        if (e.resolvedBy !== undefined) resolved++;
        else {
          counts[e.code] = (counts[e.code] ?? 0) + 1;
          open.push({ legacyId: e.legacyId, code: e.code });
        }
      }
      open.sort((a, b) => byteCmp(a.legacyId, b.legacyId) || byteCmp(a.code, b.code));
      return { runId, counts, resolved, ids: open.slice(0, o.limit), truncated: open.length > o.limit };
    },
    async recordRecon(runIdIn, rowsIn) {
      const runId = runIdOf(runIdIn);
      const rows = reconRowsOf(rowsIn);
      if (need(runId).status !== 'running') throw new ControlError('run is no longer running');
      for (const r of rows) recon.set(`${runId}\u0000${r.stepId}\u0000${r.checkId}`, { ...r });
    },
    async listRecon(runIdIn) {
      const runId = runIdOf(runIdIn);
      return [...recon.entries()]
        .filter(([k]) => k.startsWith(`${runId}\u0000`))
        .map(([, r]) => ({ ...r }))
        .sort((a, b) => byteCmp(a.stepId, b.stepId) || byteCmp(a.checkId, b.checkId));
    },
    async runProgress(runIdIn) {
      const runId = runIdOf(runIdIn);
      return [...checkpoints.values()]
        .filter((c) => c.runId === runId)
        .map((c) => ({ stepId: c.stepId, rowsDone: c.rowsDone, seconds: Math.max(0, Math.floor((c.lastAt - c.firstAt) / 1000)) }))
        .sort((a, b) => byteCmp(a.stepId, b.stepId));
    },
    async rowHashes(stepIdIn, idsIn) {
      const stepId = nameOf(stepIdIn, 'step id');
      const m = forStep(stepId);
      const out = new Map<string, string>();
      for (const id of idsOf(idsIn, false)) if (m.has(id)) out.set(id, m.get(id)!);
      return out;
    },
    async saveRowHashes(runIdIn, stepIdIn, entriesIn) {
      const runId = runIdOf(runIdIn);
      const stepId = nameOf(stepIdIn, 'step id');
      const entries = hashesOf(entriesIn);
      if (need(runId).status !== 'running') throw new ControlError('run is no longer running');
      const m = forStep(stepId);
      for (const e of entries) m.set(e.legacyId, e.hash); // replaces a legacy md5 too
    },
    async deleteRowHashes(runIdIn, stepIdIn, idsIn) {
      const runId = runIdOf(runIdIn);
      const stepId = nameOf(stepIdIn, 'step id');
      const ids = idsOf(idsIn, false);
      if (need(runId).status !== 'running') throw new ControlError('run is no longer running');
      const m = forStep(stepId);
      for (const id of ids) m.delete(id);
    },
    async hashedIds(stepIdIn, afterIn, limitIn) {
      const stepId = nameOf(stepIdIn, 'step id');
      const after = afterOf(afterIn);
      const limit = limitOf(limitIn);
      const cmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
      return [...forStep(stepId).keys()].filter((k) => after === undefined || cmp(k, after) > 0).sort(cmp).slice(0, limit);
    },
  };
}

/** What the SQL control needs from a connection: a `pg` Client or Pool fits. */
export interface Db {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface SqlOptions {
  /** the schema name (default `mig`); other names are for tests that need a throwaway schema */
  schema?: string;
}

function schemaOf(o: SqlOptions | undefined): string {
  const s = o?.schema ?? 'mig';
  if (!SCHEMA.test(s)) throw new ControlError('invalid schema name');
  return s;
}

/**
 * Applies `sql/mig.sql` (`migrate init`). Safe to run again.
 * This talks to the control database directly and nothing here knows whether it is staging: the CLI (`migrate init` and `migrate run`) runs
 * the staging check (`openTarget`) first, and tests prove that order. Call it from anywhere else only after the same check.
 */
export async function initControl(db: Db, opts?: SqlOptions): Promise<void> {
  const schema = schemaOf(opts);
  const file = readFileSync(new URL('../sql/mig.sql', import.meta.url), 'utf8');
  await db.query(file.replace(/\bmig\b(?=\.|;|\s+\()/g, schema).replace(/CREATE SCHEMA IF NOT EXISTS mig\b/, `CREATE SCHEMA IF NOT EXISTS ${schema}`));
}

/** The control in the target database's `mig` schema. */
export function pgControl(db: Db, opts?: SqlOptions): Control {
  const t = schemaOf(opts);
  const one = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows[0];
  const runOf = (r: Record<string, unknown>): RunInfo => ({
    id: String(r.id),
    mode: String(r.mode),
    status: r.status as RunStatus,
    startedAt: String(r.started_at), // text built in the database (see getRun): never re-formatted through a Date
    finishedAt: r.finished_at === null || r.finished_at === undefined ? undefined : String(r.finished_at),
    steps: r.steps as string[],
  });
  return {
    async startRun(modeIn, optsIn) {
      const { mode, steps, takeover } = startOf(modeIn, optsIn);
      // one statement, so it is atomic: the old runs are aborted only as part of inserting the new one, and the unique index lets one of
      // two concurrent starts win (the other gets ControlError). The count makes the insert wait for the abort.
      const sql = takeover
        ? `WITH dead AS (UPDATE ${t}.run SET status = 'aborted', finished_at = now() WHERE status = 'running' RETURNING id)
           INSERT INTO ${t}.run (mode, steps) SELECT $1, $2 FROM (SELECT count(*) FROM dead) d RETURNING id`
        : `INSERT INTO ${t}.run (mode, steps) VALUES ($1, $2) RETURNING id`;
      try {
        const r = await one(sql, [mode, steps]);
        return String(r!.id);
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code === '23505') throw new ControlError('a run is already in progress; after a crash start with takeover');
        throw e;
      }
    },
    async checkpoint(runIdIn, stepIdIn, markIn, rowsIn) {
      const runId = runIdOf(runIdIn);
      const stepId = nameOf(stepIdIn, 'step id');
      const watermark = markOf(markIn);
      const rowsDone = countOf(rowsIn);
      // only a run that is still running may write: a presumed-dead runner that wakes up after a takeover is turned away
      const wrote = await db.query(
        `INSERT INTO ${t}.checkpoint (run_id, step_id, watermark, rows_done)
         SELECT $1::uuid, $2, $3::jsonb, $4::bigint WHERE EXISTS (SELECT 1 FROM ${t}.run WHERE id = $1::uuid AND status = 'running' FOR SHARE)
         ON CONFLICT (run_id, step_id) DO UPDATE SET watermark = EXCLUDED.watermark, rows_done = EXCLUDED.rows_done, updated_at = now()
         WHERE ${t}.checkpoint.rows_done <= EXCLUDED.rows_done
         RETURNING run_id`,
        [runId, stepId, JSON.stringify(watermark), String(rowsDone)],
      );
      if (wrote.rows.length > 0) return;
      // nothing written: no such run, a run that is no longer running, or a stale (lower) count that is ignored on purpose
      const r = await one(`SELECT status FROM ${t}.run WHERE id = $1::uuid`, [runId]);
      if (r === undefined) throw new ControlError('no such run');
      if (r.status !== 'running') throw new ControlError('run is no longer running');
    },
    async lastCheckpoint(stepIdIn) {
      const stepId = nameOf(stepIdIn, 'step id');
      const r = await one(`SELECT run_id, step_id, watermark, rows_done FROM ${t}.checkpoint WHERE step_id = $1 ORDER BY updated_at DESC, run_id LIMIT 1`, [stepId]);
      return r === undefined ? undefined : { runId: String(r.run_id), stepId: String(r.step_id), watermark: r.watermark as CheckpointMark, rowsDone: Number(r.rows_done) };
    },
    async finishRun(runIdIn, status) {
      const runId = runIdOf(runIdIn);
      if (!FINAL.includes(status)) throw new ControlError('a run ends as succeeded, failed, aborted or stopped');
      const r = await one(`SELECT status FROM ${t}.run WHERE id = $1::uuid`, [runId]);
      if (r === undefined) throw new ControlError('no such run');
      if (r.status === status) return;
      const upd = await db.query(`UPDATE ${t}.run SET status = $2, finished_at = now() WHERE id = $1::uuid AND status = 'running' RETURNING id`, [runId, status]);
      if (upd.rows.length === 0) throw new ControlError(`run already ${String(r.status)}`);
    },
    async saveAliases(runIdIn, stepIdIn, entriesIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const entries = aliasesOf(entriesIn);
      if (entries.length === 0) {
        if ((await one(`SELECT 1 AS x FROM ${t}.run WHERE id = $1::uuid AND status = 'running'`, [runId])) === undefined) throw new ControlError('run is no longer running');
        return;
      }
      // fenced like the row hashes: a run that was taken over or has finished writes nothing
      const wrote = await db.query(
        `INSERT INTO ${t}.idalias (step_id, alias_id, canonical_id) SELECT $2, u.alias_id, u.canonical_id FROM unnest($3::text[], $4::text[]) AS u(alias_id, canonical_id)
         WHERE EXISTS (SELECT 1 FROM ${t}.run WHERE id = $1::uuid AND status = 'running' FOR SHARE)
         ON CONFLICT (step_id, alias_id) DO UPDATE SET canonical_id = EXCLUDED.canonical_id
         RETURNING alias_id`,
        [runId, stepId, entries.map((e) => e.aliasId), entries.map((e) => e.canonicalId)],
      );
      if (wrote.rows.length !== entries.length) throw new ControlError('run is no longer running');
    },
    async deleteAliases(runIdIn, stepIdIn, idsIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const ids = idsOf(idsIn, false);
      const r = await db.query(
        `WITH ok AS (SELECT 1 FROM ${t}.run WHERE id = $1::uuid AND status = 'running' FOR SHARE),
              del AS (DELETE FROM ${t}.idalias WHERE step_id = $2 AND alias_id = ANY($3::text[]) AND EXISTS (SELECT 1 FROM ok))
         SELECT count(*)::int AS n FROM ok`,
        [runId, stepId, ids],
      );
      if (Number(r.rows[0]?.n) !== 1) throw new ControlError('run is no longer running');
    },
    async resolveAliases(stepIdIn, idsIn) {
      const stepId = quarantineStepOf(stepIdIn);
      const ids = idsOf(idsIn, false);
      if (ids.length === 0) return new Map();
      const r = await db.query(`SELECT alias_id, canonical_id FROM ${t}.idalias WHERE step_id = $1 AND alias_id = ANY($2::text[])`, [stepId, ids]);
      return new Map(r.rows.map((x) => [String(x.alias_id), String(x.canonical_id)]));
    },
    async aliasTargets(stepIdIn, idsIn) {
      const stepId = quarantineStepOf(stepIdIn);
      const ids = idsOf(idsIn, false);
      if (ids.length === 0) return new Set();
      const r = await db.query(`SELECT DISTINCT canonical_id FROM ${t}.idalias WHERE step_id = $1 AND canonical_id = ANY($2::text[])`, [stepId, ids]);
      return new Set(r.rows.map((x) => String(x.canonical_id)));
    },
    async aliasCounts() {
      const r = await db.query(`SELECT step_id, count(*)::int AS n FROM ${t}.idalias GROUP BY step_id ORDER BY step_id COLLATE "C"`, []);
      return Object.fromEntries(r.rows.map((x) => [String(x.step_id), Number(x.n)]));
    },
    async recordQuarantine(runIdIn, stepIdIn, idIn, codeIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const legacyId = legacyIdOf(idIn);
      const code = codeOf(codeIn);
      const wrote = await db.query(
        `INSERT INTO ${t}.quarantine (run_id, step_id, legacy_id, code)
         SELECT $1::uuid, $2, $3, $4 WHERE EXISTS (SELECT 1 FROM ${t}.run WHERE id = $1::uuid AND status = 'running' FOR SHARE)
         ON CONFLICT (run_id, step_id, legacy_id, code) DO NOTHING RETURNING 1 AS x`,
        [runId, stepId, legacyId, code],
      );
      if (wrote.rows.length > 0) return true;
      // not written: this run already had it, or the run cannot write
      const r = await one(`SELECT status FROM ${t}.run WHERE id = $1::uuid`, [runId]);
      if (r === undefined) throw new ControlError('no such run');
      if (r.status !== 'running') throw new ControlError('run is no longer running');
      return false;
    },
    async resolveQuarantine(runIdIn, stepIdIn, idIn, codeIn, byIn) {
      const runId = runIdOf(runIdIn);
      const stepId = quarantineStepOf(stepIdIn);
      const legacyId = legacyIdOf(idIn);
      const code = codeOf(codeIn);
      const by = personOf(byIn);
      if ((await one(`SELECT 1 AS x FROM ${t}.run WHERE id = $1::uuid`, [runId])) === undefined) throw new ControlError('no such run');
      const r = await db.query(
        `UPDATE ${t}.quarantine SET resolved_by = $5 WHERE run_id = $1::uuid AND step_id = $2 AND legacy_id = $3 AND code = $4 AND resolved_by IS NULL RETURNING 1 AS x`,
        [runId, stepId, legacyId, code, by],
      );
      return r.rows.length > 0;
    },
    async listQuarantine(stepIdIn, optsIn) {
      const stepId = quarantineStepOf(stepIdIn);
      const o = listOptsOf(optsIn);
      let runId = o.runId;
      if (runId === undefined) {
        const r = await one(`SELECT id FROM ${t}.run WHERE cardinality(steps) = 0 OR $1 = ANY(steps) ORDER BY started_at DESC, id DESC LIMIT 1`, [stepId]);
        runId = r === undefined ? undefined : String(r.id);
      }
      if (runId === undefined) return { runId, counts: {}, resolved: 0, ids: [], truncated: false };
      const code = o.code ?? null;
      const where = `run_id = $1::uuid AND step_id = $2 AND ($3::text IS NULL OR code = $3)`;
      const counts: Record<string, number> = {};
      const grouped = await db.query(`SELECT code, count(*)::int AS n FROM ${t}.quarantine WHERE ${where} AND resolved_by IS NULL GROUP BY code ORDER BY code COLLATE "C"`, [runId, stepId, code]);
      for (const g of grouped.rows) counts[String(g.code)] = Number(g.n);
      const done = await one(`SELECT count(*)::int AS n FROM ${t}.quarantine WHERE ${where} AND resolved_by IS NOT NULL`, [runId, stepId, code]);
      const page = await db.query(
        `SELECT legacy_id, code FROM ${t}.quarantine WHERE ${where} AND resolved_by IS NULL ORDER BY legacy_id COLLATE "C", code COLLATE "C" LIMIT $4`,
        [runId, stepId, code, o.limit + 1],
      );
      return {
        runId,
        counts,
        resolved: Number(done?.n ?? 0),
        ids: page.rows.slice(0, o.limit).map((x) => ({ legacyId: String(x.legacy_id), code: String(x.code) })),
        truncated: page.rows.length > o.limit,
      };
    },
    async recordRecon(runIdIn, rowsIn) {
      const runId = runIdOf(runIdIn);
      const rows = reconRowsOf(rowsIn);
      // fenced like checkpoint: a run that was taken over, has finished or has stopped writes nothing, and a partial write cannot happen
      const wrote =
        rows.length === 0
          ? await db.query(`SELECT 1 AS x FROM ${t}.run WHERE id = $1::uuid AND status = 'running'`, [runId])
          : await db.query(
              `INSERT INTO ${t}.recon (run_id, step_id, check_id, expected, actual, ok)
               SELECT $1::uuid, u.step_id, u.check_id, u.expected, u.actual, u.ok
               FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[]) AS u(step_id, check_id, expected, actual, ok)
               WHERE EXISTS (SELECT 1 FROM ${t}.run WHERE id = $1::uuid AND status = 'running' FOR SHARE)
               ON CONFLICT (run_id, step_id, check_id) DO UPDATE SET expected = EXCLUDED.expected, actual = EXCLUDED.actual, ok = EXCLUDED.ok
               RETURNING 1 AS x`,
              [runId, rows.map((r) => r.stepId), rows.map((r) => r.checkId), rows.map((r) => r.expected), rows.map((r) => r.actual), rows.map((r) => r.ok)],
            );
      if (wrote.rows.length === Math.max(rows.length, 1)) return;
      const r = await one(`SELECT status FROM ${t}.run WHERE id = $1::uuid`, [runId]);
      if (r === undefined) throw new ControlError('no such run');
      throw new ControlError('run is no longer running');
    },
    async listRecon(runIdIn) {
      const runId = runIdOf(runIdIn);
      const r = await db.query(`SELECT step_id, check_id, expected, actual, ok FROM ${t}.recon WHERE run_id = $1::uuid ORDER BY step_id COLLATE "C", check_id COLLATE "C"`, [runId]);
      return r.rows.map((x) => ({ stepId: String(x.step_id), checkId: String(x.check_id), expected: String(x.expected), actual: String(x.actual), ok: x.ok === true }));
    },
    async runProgress(runIdIn) {
      const runId = runIdOf(runIdIn);
      const r = await db.query(
        `SELECT step_id, rows_done, greatest(0, floor(extract(epoch FROM (updated_at - started_at))))::int AS seconds FROM ${t}.checkpoint WHERE run_id = $1::uuid ORDER BY step_id COLLATE "C"`,
        [runId],
      );
      return r.rows.map((x) => ({ stepId: String(x.step_id), rowsDone: Number(x.rows_done), seconds: Number(x.seconds) }));
    },
    async rowHashes(stepIdIn, idsIn) {
      const stepId = nameOf(stepIdIn, 'step id');
      const ids = idsOf(idsIn, false);
      if (ids.length === 0) return new Map();
      const r = await db.query(`SELECT legacy_id, md5 FROM ${t}.rowhash WHERE step_id = $1 AND legacy_id = ANY($2::text[])`, [stepId, ids]);
      return new Map(r.rows.map((x) => [String(x.legacy_id), String(x.md5)]));
    },
    async saveRowHashes(runIdIn, stepIdIn, entriesIn) {
      const runId = runIdOf(runIdIn);
      const stepId = nameOf(stepIdIn, 'step id');
      const entries = hashesOf(entriesIn);
      if (entries.length === 0) {
        if ((await one(`SELECT 1 AS x FROM ${t}.run WHERE id = $1::uuid AND status = 'running'`, [runId])) === undefined) throw new ControlError('run is no longer running');
        return;
      }
      // fenced like checkpoint: a run that was taken over or has finished writes nothing. The column keeps its old name `md5`; the upsert
      // replaces a legacy md5 with the keyed hash.
      const wrote = await db.query(
        `INSERT INTO ${t}.rowhash (step_id, legacy_id, md5) SELECT $2, u.legacy_id, u.md5 FROM unnest($3::text[], $4::text[]) AS u(legacy_id, md5)
         WHERE EXISTS (SELECT 1 FROM ${t}.run WHERE id = $1::uuid AND status = 'running' FOR SHARE)
         ON CONFLICT (step_id, legacy_id) DO UPDATE SET md5 = EXCLUDED.md5
         RETURNING legacy_id`,
        [runId, stepId, entries.map((e) => e.legacyId), entries.map((e) => e.hash)],
      );
      if (wrote.rows.length !== entries.length) throw new ControlError('run is no longer running');
    },
    async deleteRowHashes(runIdIn, stepIdIn, idsIn) {
      const runId = runIdOf(runIdIn);
      const stepId = nameOf(stepIdIn, 'step id');
      const ids = idsOf(idsIn, false);
      if (ids.length === 0) {
        if ((await one(`SELECT 1 AS x FROM ${t}.run WHERE id = $1::uuid AND status = 'running'`, [runId])) === undefined) throw new ControlError('run is no longer running');
        return;
      }
      const r = await db.query(
        `WITH ok AS (SELECT 1 FROM ${t}.run WHERE id = $1::uuid AND status = 'running' FOR SHARE),
              del AS (DELETE FROM ${t}.rowhash WHERE step_id = $2 AND legacy_id = ANY($3::text[]) AND EXISTS (SELECT 1 FROM ok))
         SELECT count(*)::int AS n FROM ok`,
        [runId, stepId, ids],
      );
      if (Number(r.rows[0]?.n) !== 1) throw new ControlError('run is no longer running');
    },
    async hashedIds(stepIdIn, afterIn, limitIn) {
      const stepId = nameOf(stepIdIn, 'step id');
      const after = afterOf(afterIn);
      const limit = limitOf(limitIn);
      const r = await db.query(
        `SELECT legacy_id FROM ${t}.rowhash WHERE step_id = $1 AND ($2::text IS NULL OR legacy_id COLLATE "C" > $2::text COLLATE "C") ORDER BY legacy_id COLLATE "C" LIMIT $3`,
        [stepId, after ?? null, limit],
      );
      return r.rows.map((x) => String(x.legacy_id));
    },
    async getRun(runIdIn) {
      const runId = runIdOf(runIdIn);
      const r = await one(`SELECT id, mode, status, to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS started_at, to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS finished_at, steps FROM ${t}.run WHERE id = $1::uuid`, [runId]);
      return r === undefined ? undefined : runOf(r);
    },
    async latestRun() {
      const r = await one(`SELECT id, mode, status, to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS started_at, to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS finished_at, steps FROM ${t}.run ORDER BY started_at DESC, id DESC LIMIT 1`, []);
      return r === undefined ? undefined : runOf(r);
    },
  };
}
