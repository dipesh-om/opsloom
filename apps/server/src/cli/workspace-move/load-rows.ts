// The rows of the data tables, loaded before the data-table triggers exist (the triggers would set `created_by` and `updated_by` to the current
// actor, rebuild `search_text` and write a second history row for each row), and the sequences each table owns, moved past the loaded values.
import path from 'node:path';
import { TableHasher } from './checksum';
import { MoveError } from './errors';
import type { Query } from './export';
import { linesOf } from './load-shared';
import type { Manifest } from './manifest';
import type { ReplayTable } from './replay-schema';
import { mapRowText, type UserMap } from './user-map';
import { codeSequenceName, namesOf, qualifiedName, quoteIdent, sequenceName, uuidHex } from '../../modules/tables/ddl/physical';

export interface DataLoad {
  expected: Record<string, { count: number; sha256: string }>;
  rows: number;
  mappedIds: number;
  /** data tables written exactly as exported (the read-back is also compared with the manifest) */
  exact: string[];
}

/** Runs as the data role. Member cells, `created_by` and `updated_by` are mapped; every other byte of a row is kept. */
export async function loadDataRows(db: Query, dir: string, manifest: Manifest, tables: ReplayTable[], map: UserMap, batch: number, log: (line: string) => void): Promise<DataLoad> {
  const out: DataLoad = { expected: {}, rows: 0, mappedIds: 0, exact: [] };
  for (const d of manifest.data.tables) {
    const t = tables.find((x) => namesOf(x.names).id === d.id);
    if (!t) throw new MoveError('load_failed', 'a data table of the manifest is not in the exported data tables');
    const spec = { userColumns: ['created_by', 'updated_by', ...t.columns.filter((c) => c.type === 'member').map((c) => c.physicalName)], jsonPaths: [] };
    const hasher = new TableHasher();
    let mappedHere = 0;
    let rows: string[] = [];
    const flush = async (): Promise<void> => {
      if (rows.length === 0) return;
      try {
        await db.query(`insert into ${t.rel} select * from jsonb_populate_recordset(null::${t.rel}, $1::jsonb)`, [`[${rows.join(',')}]`]);
      } catch (e) {
        throw new MoveError('load_failed', `data table ${d.id}: the rows were refused (${(e as { code?: string }).code ?? 'error'})`);
      }
      out.rows += rows.length;
      rows = [];
    };
    for await (const line of linesOf(path.join(dir, d.file))) {
      const m = mapRowText(line, spec, map);
      out.mappedIds += m.mapped;
      mappedHere += m.mapped;
      hasher.add(m.text);
      rows.push(m.text);
      if (rows.length >= batch) await flush();
    }
    await flush();
    out.expected[d.id] = hasher.done();
    if (mappedHere === 0) out.exact.push(d.id);
    log(`data table ${d.id}: ${out.expected[d.id]!.count} rows`);
  }
  return out;
}

/** The row_no sequence of each table past its largest `row_no` (a sequence made in this transaction goes with a rollback). */
export async function setRowSequences(db: Query, tables: ReplayTable[]): Promise<void> {
  for (const t of tables) {
    const seq = qualifiedName(t.names.schema, sequenceName(namesOf(t.names).id));
    await db.query(`select setval($1::regclass, coalesce(max(row_no), 1), max(row_no) is not null) from ${t.rel}`, [seq]);
  }
}

/**
 * Code-sequence columns: each `cs_<column>` sequence moves to the index of the highest code among the rows (as `private.code_seq_sync` does for the
 * platform's own import, which wb_ddl cannot execute), so the next generated code follows it. The sequence never moves back.
 */
export async function syncCodeSequences(db: Query, tables: ReplayTable[]): Promise<void> {
  for (const t of tables) {
    for (const c of t.columns.filter((x) => x.type === 'code_sequence')) {
      const seq = qualifiedName(t.names.schema, codeSequenceName(c.id));
      const col = quoteIdent(c.physicalName);
      const max = (await db.query(`select max(${col} collate "C") as m from ${t.rel} where ${col} ~ '^[A-Z]{4}[0-9]{4}$' and right(${col}, 4) <> '0000'`)).rows[0]!.m as string | null;
      if (max === null) continue;
      await db.query(`select setval($1::regclass, greatest(private.code_seq_index($2), (select last_value from ${seq})), true)`, [seq, max]);
    }
  }
}

export interface RunNumbers {
  workflow: string;
  max: string;
}

/** The largest run number of each workflow of the workspace. Read as the owner login: the data role does not see the shared rows. */
export async function runNumbers(db: Query, ws: string): Promise<RunNumbers[]> {
  return (await db.query('select workflow_id::text as workflow, max(run_no)::text as max from public.workflow_runs where workspace_id = $1 group by workflow_id order by 1', [ws])).rows as unknown as RunNumbers[];
}

/** One run sequence per workflow that has runs (made lazily by the platform), past the largest run number. Runs as the data role. */
export async function setRunSequences(db: Query, schema: string, runs: RunNumbers[]): Promise<number> {
  for (const r of runs) {
    const seq = qualifiedName(schema, `s_wf_${uuidHex(r.workflow)}`);
    await db.query(`create sequence ${seq} as bigint minvalue 1 no cycle`);
    await db.query(`grant usage on sequence ${seq} to wb_app`);
    await db.query('select setval($1::regclass, $2::bigint)', [seq, r.max]);
  }
  return runs.length;
}
