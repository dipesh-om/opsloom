// The workspace's rows of the shared (platform) tables, loaded in foreign-key order with the user ids mapped. The triggers of these tables cannot
// be switched off without owning them, so the order and a few deferred columns do the work; each such table is in `triggers.ts` with the reason.
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { CatalogColumn } from './catalog';
import { TableHasher } from './checksum';
import { MoveError } from './errors';
import { unquoted, type Query } from './export';
import type { Manifest } from './manifest';
import { forcedRow, isNormalized, normalizedRow } from './normalize';
import { INCLUDED, checksumSkip } from './table-lists';
import { mapRowText, specOf, type UserMap } from './user-map';
import { quoteIdent } from '../../modules/tables/ddl/physical';

export async function* linesOf(file: string): AsyncGenerator<string> {
  for await (const line of createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })) if (line !== '') yield line;
}

/** Columns a trigger refuses on insert (a published version, an archived rule, a decided request): inserted as `draft` values, set after `after`. */
interface Deferral {
  /** Column -> the value it is inserted with (null when absent). */
  draft: Record<string, string | null>;
  after: string[];
  /** Restore after each batch of this many rows instead of after the tables in `after` (the manual-request limit of pending rows). */
  each?: number;
  /** The rows that need their real values restored (default: all). A manual request that is pending is already as it is: its trigger refuses a second pending state. */
  needs?: (row: Record<string, unknown>) => boolean;
}
export const DEFERRED: Record<string, Deferral> = {
  'public.workflow_versions': { draft: { status: 'draft', published_at: null, published_by: null }, after: ['public.states', 'public.transitions', 'public.emitters', 'public.state_timers'] },
  'public.rules': { draft: { archived_at: null }, after: ['public.rule_versions'] },
  'public.ledger_manual_requests': { draft: { state: 'pending', decided_by: null, decided_at: null, decision_note: null, entry_id: null }, after: [], each: 500, needs: (r) => r.state !== 'pending' },
};

/** The tables in the order their foreign keys need (a parent before its children); ties by name. */
export function loadOrder(tables: string[], columns: CatalogColumn[]): string[] {
  const set = new Set(tables);
  const parents = new Map<string, Set<string>>(tables.map((t) => [t, new Set()]));
  for (const c of columns) {
    // a foreign key that is `initially deferred` is checked at the commit (or at `SET CONSTRAINTS ALL IMMEDIATE`), so it does not order the load
    if (!set.has(c.table) || !c.fk_now) continue;
    for (const p of c.fk_now.split(',')) if (p !== c.table && set.has(p)) parents.get(c.table)!.add(p);
  }
  const out: string[] = [];
  const done = new Set<string>();
  while (out.length < tables.length) {
    const next = tables.filter((t) => !done.has(t) && [...parents.get(t)!].every((p) => done.has(p))).sort()[0];
    if (!next) {
      const rest = tables.filter((t) => !done.has(t)).map((t) => `${t} <- ${[...parents.get(t)!].filter((p) => !done.has(p)).join('+')}`);
      throw new MoveError('fk_cycle', `the foreign keys of the included tables form a cycle (${rest.join('; ')})`);
    }
    done.add(next);
    out.push(next);
  }
  return out;
}

export interface SharedCounts {
  /** `schema.table` -> the expected count and checksum of the rows as they are written (the mapped form) */
  expected: Record<string, { count: number; sha256: string }>;
  mappedIds: number;
  keptIds: number;
  rows: number;
  /** rows switched off as they loaded, by table */
  disabled: Record<string, number>;
  /** tables written exactly as exported (no user id mapped, no value forced): the read-back is also compared with the manifest */
  exact: string[];
  /** tables whose rows are compared without their order (a mapped user id is part of the key, so the target orders them differently) */
  unordered: string[];
}

export async function loadShared(
  db: Query,
  dir: string,
  manifest: Manifest,
  columns: CatalogColumn[],
  map: UserMap,
  batch: number,
  log: (line: string) => void,
): Promise<SharedCounts> {
  const out: SharedCounts = { expected: {}, mappedIds: 0, keptIds: 0, rows: 0, disabled: {}, exact: [], unordered: [] };
  const tables = Object.keys(manifest.tables).filter((t) => t !== 'public.workspaces');
  const order = loadOrder(tables, columns);
  const pending = new Map<string, string[][]>();
  const restore = async (table: string, all: string[]): Promise<void> => {
    let rows = all;
    const needs = DEFERRED[table]!.needs;
    if (needs) rows = rows.filter((r) => needs(JSON.parse(r) as Record<string, unknown>));
    if (rows.length === 0) return;
    const cols = Object.keys(DEFERRED[table]!.draft);
    const sets = cols.map((c) => `${quoteIdent(c)} = x.${quoteIdent(c)}`).join(', ');
    await db.query(`update ${unquoted(table)} t set ${sets} from jsonb_populate_recordset(null::${unquoted(table)}, $1::jsonb) x where t.id = x.id`, [`[${rows.join(',')}]`]);
  };
  for (const table of order) {
    const inc = INCLUDED[table]!;
    const gone = new Set([...Object.keys(inc.drop ?? {}), ...(inc.generated ?? [])]);
    const cols = columns.filter((c) => c.table === table && !gone.has(c.column)).map((c) => quoteIdent(c.column));
    const rel = unquoted(table);
    const spec = specOf(table);
    const hasher = new TableHasher(checksumSkip(table));
    // a mapped user id can be part of the key: the target then returns the rows in another order than the file's, so they are also summed without it
    const loose = new TableHasher(checksumSkip(table), true);
    let remapped = 0;
    const deferral = DEFERRED[table];
    let rows: string[] = [];
    let deferred: string[] = [];
    let count = 0;
    let changed = 0;
    const flush = async (): Promise<void> => {
      if (rows.length === 0) return;
      try {
        await db.query(`insert into ${rel} (${cols.join(', ')}) select ${cols.join(', ')} from jsonb_populate_recordset(null::${rel}, $1::jsonb)`, [`[${rows.join(',')}]`]);
        if (deferral?.each) await restore(table, deferred);
      } catch (e) {
        if (e instanceof MoveError) throw e;
        // the database's own message can hold a value of a row: only its code and the table go on
        if ((e as { code?: string }).code === '23505') throw new MoveError('id_exists', `table ${table}: a row of the export already exists on the target (same id or same unique value)`);
        throw new MoveError('load_failed', `table ${table}: the rows were refused (${(e as { code?: string }).code ?? 'error'})`);
      }
      count += rows.length;
      if (deferral && !deferral.each) pending.set(table, [...(pending.get(table) ?? []), deferred]);
      rows = [];
      deferred = [];
    };
    for await (const line of linesOf(path.join(dir, manifest.tables[table]!.file))) {
      const m0 = spec.userColumns.length > 0 || spec.jsonPaths.length > 0 ? mapRowText(line, spec, map) : { text: line, mapped: 0, kept: 0 };
      const forced = forcedRow(table, m0.text);
      if (forced.changed) out.disabled[table] = (out.disabled[table] ?? 0) + 1;
      const mapped = { ...m0, text: forced.text };
      changed += mapped.mapped + (forced.changed ? 1 : 0);
      out.mappedIds += mapped.mapped;
      out.keptIds += mapped.kept;
      hasher.add(normalizedRow(table, mapped.text));
      loose.add(normalizedRow(table, mapped.text));
      remapped += mapped.mapped;
      if (deferral) {
        deferred.push(mapped.text);
        const row = JSON.parse(mapped.text) as Record<string, unknown>;
        for (const [c, v] of Object.entries(deferral.draft)) row[c] = v;
        rows.push(JSON.stringify(row));
      } else rows.push(mapped.text);
      if (rows.length >= (deferral?.each ?? batch)) await flush();
    }
    await flush();
    out.expected[table] = remapped > 0 ? loose.done() : hasher.done();
    if (changed === 0 && !isNormalized(table)) out.exact.push(table);
    if (remapped > 0) out.unordered.push(table);
    out.rows += count;
    // a deferred table whose trigger-bound tables are all loaded now gets its real values
    for (const [t, list] of [...pending]) {
      if (DEFERRED[t]!.after.every((x) => order.indexOf(x) <= order.indexOf(table))) {
        for (const l of list) await restore(t, l);
        pending.delete(t);
      }
    }
    log(`table ${table}: ${count} rows`);
  }
  for (const [t, list] of pending) for (const l of list) await restore(t, l);
  return out;
}
