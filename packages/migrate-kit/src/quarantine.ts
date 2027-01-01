import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { isAlias, isScalar, parseDocument, stringify as stringifyYaml, visit } from 'yaml';
import { ControlError, type Control } from './control.ts';
import { parseArgs, type Io } from './cli.ts';

// Quarantine and overrides. A row the transform cannot handle (or the platform refuses) is recorded by legacy id and code, once per run.
// A person then fixes it with an override in a file: `skip` drops the row, `set` patches named columns before the transform. The file
// is the only source of overrides, and neither the store nor any output ever holds a row value.

export class OverrideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OverrideError';
  }
}

export type OverrideValue = string | number | boolean | null;
export interface OverrideEntry {
  step: string;
  legacyId: string;
  code: string;
  action: 'skip' | 'set';
  values?: Record<string, OverrideValue>;
}
export interface Overrides {
  readonly entries: readonly Readonly<OverrideEntry>[];
}

export const OVERRIDES_MAX_BYTES = 4_194_304;
export const OVERRIDES_MAX_ENTRIES = 20_000;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_COLUMNS = new Set(['__proto__', 'constructor', 'prototype']);
const FIELDS = ['step', 'legacyId', 'code', 'action', 'values'];
const CSV_HEADER = FIELDS.join(',');
const SKIPPED_BY = 'override-file';

/**
 * Reads YAML (JSON is YAML) without letting the parser change what was written: no aliases, no repeated keys, and a number only when
 * its text is exactly what the number prints as (so 0123, 1e3, 0x1F, 1.0, -0 and numbers beyond 2^53 are refused, not quietly retyped).
 */
function readStructured(text: string): unknown {
  const doc = parseDocument(text, { prettyErrors: false, uniqueKeys: true });
  if (doc.errors.length > 0) throw new OverrideError('could not parse the file (is a key written twice?)');
  let bad: string | undefined;
  visit(doc, {
    Alias: () => void (bad = 'aliases are not allowed'),
    Scalar: (_k, node) => {
      const v = node.value;
      if (typeof v !== 'number') return;
      const src = node.range === undefined || node.range === null ? undefined : text.slice(node.range[0], node.range[1]);
      if ((Number.isInteger(v) && !Number.isSafeInteger(v)) || src !== String(v)) bad = 'a number is not in its plain form (invalid value or legacyId; quote text such as 0123)';
    },
  });
  if (bad !== undefined) throw new OverrideError(bad);
  return doc.toJS();
}

/** The `values` of an entry given as JSON text (a csv cell or `--values`). */
function jsonValues(text: string): unknown {
  if (!text.trim().startsWith('{')) throw new OverrideError('values must be a JSON object');
  return readStructured(text);
}

const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Checks one entry as read from a file or a command line. Messages say which entry and which field, never the value. */
function entryOf(raw: unknown, n: number): OverrideEntry {
  const at = `entry ${n}`;
  if (!plain(raw)) throw new OverrideError(`${at}: not an entry`);
  for (const k of Object.keys(raw)) if (!FIELDS.includes(k)) throw new OverrideError(`${at}: unknown field`);
  const { step, legacyId, code, action, values } = raw;
  if (typeof step !== 'string' || !NAME.test(step)) throw new OverrideError(`${at}: invalid step`);
  if (typeof code !== 'string' || !NAME.test(code)) throw new OverrideError(`${at}: invalid code`);
  // always text: a bare number in a file may not be the id it looks like, so ids are quoted
  if (typeof legacyId !== 'string' || legacyId === '' || legacyId.length > 500) throw new OverrideError(`${at}: invalid legacyId (it must be text; quote numbers)`);
  const id = legacyId;
  if (action !== 'skip' && action !== 'set') throw new OverrideError(`${at}: action must be skip or set`);
  if (action === 'skip') {
    if (values !== undefined && values !== null) throw new OverrideError(`${at}: a skip has no values`);
    return { step, legacyId: id, code, action };
  }
  if (!plain(values) || Object.keys(values).length === 0) throw new OverrideError(`${at}: a set needs values`);
  const out: Record<string, OverrideValue> = {};
  for (const [col, v] of Object.entries(values)) {
    if (!COLUMN.test(col) || FORBIDDEN_COLUMNS.has(col)) throw new OverrideError(`${at}: invalid column name`);
    if (!(v === null || typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && v.length <= 10_000))) throw new OverrideError(`${at}: invalid value for a column (text, number, true/false or null)`);
    out[col] = v;
  }
  return { step, legacyId: id, code, action, values: out };
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let started = false; // anything on this line yet
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') (cell += '"', i++);
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') (quoted = true, (started = true));
    else if (ch === ',') (row.push(cell), (cell = ''), (started = true));
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (started) rows.push([...row, cell]);
      row = [];
      cell = '';
      started = false;
    } else (cell += ch, (started = true));
  }
  if (quoted) throw new OverrideError('unterminated quote in the csv file');
  if (started) rows.push([...row, cell]);
  return rows;
}

function csvEntries(text: string): unknown[] {
  const [head, ...rows] = csvRows(text.replace(/^﻿/, ''));
  if (head === undefined || head.join(',') !== CSV_HEADER) throw new OverrideError(`the csv header must be ${CSV_HEADER}`);
  return rows.map((r, i) => {
    if (r.length !== FIELDS.length) throw new OverrideError(`entry ${i + 1}: wrong number of columns`);
    let values: unknown;
    if (r[4] !== '') {
      try {
        values = jsonValues(r[4]!);
      } catch {
        throw new OverrideError(`entry ${i + 1}: values is not a JSON object (no repeated keys; plain numbers only)`);
      }
    }
    return { step: r[0], legacyId: r[1], code: r[2], action: r[3], ...(values === undefined ? {} : { values }) };
  });
}

/** Reads an overrides file (`.yaml`, `.yml` or `.csv`). `missingOk`: a file that does not exist is an empty set. */
export function loadOverrides(path: string, opts: { missingOk?: boolean } = {}): Overrides {
  if (typeof path !== 'string' || path === '') throw new OverrideError('no overrides file given');
  const ext = extname(path).toLowerCase();
  if (!['.yaml', '.yml', '.csv'].includes(ext)) throw new OverrideError('the overrides file must have the extension .yaml, .yml or .csv');
  if (!existsSync(path)) {
    if (opts.missingOk === true) return Object.freeze({ entries: Object.freeze([]) });
    throw new OverrideError('the overrides file does not exist');
  }
  let text: string;
  try {
    if (statSync(path).size > OVERRIDES_MAX_BYTES) throw new OverrideError('the overrides file is too large');
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw e instanceof OverrideError ? e : new OverrideError('the overrides file cannot be read (is it a file?)');
  }
  let raw: unknown[];
  if (ext === '.csv') raw = csvEntries(text);
  else {
    const doc = readStructured(text);
    const list = Array.isArray(doc) ? doc : plain(doc) ? doc.overrides : undefined;
    if (doc === null || doc === undefined) raw = [];
    else if (!Array.isArray(list)) throw new OverrideError('the overrides file must hold a list under "overrides"');
    else raw = list;
  }
  if (raw.length > OVERRIDES_MAX_ENTRIES) throw new OverrideError(`too many entries (at most ${OVERRIDES_MAX_ENTRIES})`);
  const seen = new Set<string>();
  const entries = raw.map((r, i) => {
    const e = entryOf(r, i + 1);
    const key = [e.step, e.legacyId, e.code].join('\u0000');
    if (seen.has(key)) throw new OverrideError(`entry ${i + 1}: the same step, id and code appear twice`);
    seen.add(key);
    if (e.values !== undefined) Object.freeze(e.values);
    return Object.freeze(e);
  });
  return Object.freeze({ entries: Object.freeze(entries) });
}

const index = new WeakMap<Overrides, Map<string, Readonly<OverrideEntry>[]>>();
function lookup(o: Overrides, step: string, legacyId: string): readonly Readonly<OverrideEntry>[] {
  let m = index.get(o);
  if (m === undefined) {
    m = new Map();
    for (const e of o.entries) {
      const key = `${e.step}\u0000${e.legacyId}`;
      m.set(key, [...(m.get(key) ?? []), e]);
    }
    index.set(o, m);
  }
  return m.get(`${step}\u0000${legacyId}`) ?? [];
}

export type Applied<R> = { kind: 'row'; row: R; patched: boolean } | { kind: 'skip'; codes: string[] };

/**
 * Applies the file's overrides to a source row before the transform. A skip wins (its codes come back so the skip can be recorded); sets
 * patch columns the row already has, in file order. The row you pass in is not changed.
 */
export function applyOverrides<R extends Record<string, unknown>>(overrides: Overrides, step: string, legacyId: string, row: R): Applied<R> {
  if (typeof step !== 'string' || typeof legacyId !== 'string') throw new OverrideError('step and legacyId must be text');
  const hits = lookup(overrides, step, legacyId);
  if (hits.length === 0) return { kind: 'row', row, patched: false };
  const skips = hits.filter((e) => e.action === 'skip');
  if (skips.length > 0) return { kind: 'skip', codes: skips.map((e) => e.code) };
  const out: Record<string, unknown> = { ...row };
  for (const e of hits) {
    for (const [col, v] of Object.entries(e.values!)) {
      if (!Object.hasOwn(row, col)) throw new OverrideError('an override names a column the row does not have');
      out[col] = v;
    }
  }
  return { kind: 'row', row: out as R, patched: true };
}

/** Records a row dropped by a skip override as quarantined and resolved by the override file (safe to repeat). */
export async function recordSkip(control: Control, runId: string, stepId: string, legacyId: string, codes: string[]): Promise<void> {
  for (const code of codes) {
    await control.recordQuarantine(runId, stepId, legacyId, code);
    await control.resolveQuarantine(runId, stepId, legacyId, code, SKIPPED_BY);
  }
}

// ---- migrate quarantine list | resolve ----

export interface QuarantineDeps {
  control: Control;
  overridesPath: string;
  io: Io;
}

/** An id or code for a terminal: control characters (escape sequences included) are shown as \xNN. */
function shown(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

const USAGE = `usage: migrate quarantine list --step <id> [--code <code>] [--limit <n>]
       migrate quarantine resolve --step <id> --id <legacy id> --code <code> --action skip|set [--values <json>] --by <name>
resolve rewrites the whole overrides file (a .yaml file loses its comments; a bare top-level list becomes "overrides:"). csv cells are not
protected against spreadsheet formulas, so open the file in an editor, not a spreadsheet.`;

const str = (v: string | true | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

function csvCell(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function csvLine(e: OverrideEntry): string {
  return [e.step, e.legacyId, e.code, e.action, e.values === undefined ? '' : JSON.stringify(e.values)].map((c) => (c === '' ? c : csvCell(c))).join(',');
}

/** Returns the exit code: 0 ok, 1 failed, 2 usage error. Prints counts, legacy ids and codes only. */
export async function quarantineCommand(argv: string[], deps: QuarantineDeps): Promise<number> {
  const { control, io } = deps;
  const usage = (why: string): number => (io.err(`${why}\n${USAGE}`), 2);
  const p = parseArgs(['quarantine', ...argv]);
  if ('error' in p) return usage(p.error);
  const sub = p.positionals[0];
  const o = p.options;
  const step = str(o.step);
  if (step === undefined || !NAME.test(step)) return usage('--step <id> is required');
  const failed = (e: unknown): number => {
    io.err(`quarantine ${sub}: ${e instanceof ControlError || e instanceof OverrideError ? e.message : 'failed'}`); // never a driver's text: it can echo values
    return 1;
  };

  if (sub === 'list') {
    const code = str(o.code);
    if (o.code !== undefined && (code === undefined || !NAME.test(code))) return usage('--code must be a code');
    let limit: number | undefined;
    if (o.limit !== undefined) {
      const l = str(o.limit);
      if (l === undefined || !/^[1-9]\d{0,3}$/.test(l) || Number(l) > 5000) return usage('--limit must be a whole number from 1 to 5000');
      limit = Number(l);
    }
    try {
      const l = await control.listQuarantine(step, { code, limit });
      const open = Object.values(l.counts).reduce((a, b) => a + b, 0);
      io.out(`quarantine ${step}: run ${l.runId ?? 'none'}`);
      io.out(`open ${open}, resolved ${l.resolved}`);
      for (const [c, n] of Object.entries(l.counts)) io.out(`  ${shown(c)}: ${n}`);
      for (const e of l.ids) io.out(`  ${shown(e.legacyId)}  ${shown(e.code)}`);
      if (l.truncated) io.out('  (more: raise --limit)');
      return 0;
    } catch (e) {
      return failed(e);
    }
  }

  if (sub === 'resolve') {
    const id = str(o.id);
    const code = str(o.code);
    const action = str(o.action);
    const by = str(o.by);
    if (id === undefined || code === undefined || by === undefined) return usage('--id, --code and --by are required');
    if (action !== 'skip' && action !== 'set') return usage('--action must be skip or set');
    let values: unknown;
    if (o.values !== undefined) {
      try {
        values = jsonValues(str(o.values) ?? '');
      } catch {
        return usage('--values must be a JSON object (no repeated keys; plain numbers only)'); // not repeated: it can hold the very value being fixed
      }
    }
    let entry: OverrideEntry;
    try {
      entry = entryOf({ step, legacyId: id, code, action, ...(values === undefined ? {} : { values }) }, 1);
    } catch (e) {
      return usage(e instanceof OverrideError ? e.message : 'invalid entry');
    }
    try {
      const path = deps.overridesPath;
      const existed = existsSync(path);
      const before = existed ? readFileSync(path, 'utf8') : undefined;
      const current = loadOverrides(path, { missingOk: true });
      if (current.entries.some((e) => e.step === step && e.legacyId === entry.legacyId && e.code === code)) throw new OverrideError('the file already has an entry for that row and code');
      const runId = (await control.listQuarantine(step, { code, limit: 1 })).runId;
      if (runId === undefined) throw new OverrideError('nothing is quarantined for that step');
      // file first (written whole, then renamed), then the store; if the store says there is no such open entry, the file goes back
      const all = [...current.entries, entry];
      const text = extname(path).toLowerCase() === '.csv' ? `${CSV_HEADER}\n${all.map(csvLine).join('\n')}\n` : stringifyYaml({ overrides: all });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, path);
      let resolved = false;
      try {
        resolved = await control.resolveQuarantine(runId, step, entry.legacyId, code, by);
      } finally {
        if (!resolved) {
          if (before === undefined) unlinkSync(path);
          else writeFileSync(path, before, { mode: 0o600 });
        }
      }
      if (!resolved) throw new OverrideError('no open quarantine entry for that row and code');
      io.out(`resolved ${step} ${shown(entry.legacyId)} ${code} as ${action}`);
      return 0;
    } catch (e) {
      return failed(e);
    }
  }
  return usage('unknown subcommand');
}
