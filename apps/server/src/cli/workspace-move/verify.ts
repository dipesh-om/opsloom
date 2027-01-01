// The proof inside the import transaction: every table is read back from the target and compared with what the loader wrote (the mapped form of
// the file's rows; the manifest's checksum when no id was mapped). A mismatch names the table and two counts, never a value. The reads are
// scoped by the workspace id: rows of other workspaces are not looked at, and nothing else can write rows of this one before the commit (the
// transaction's rows are invisible to every other session, and the workspace is suspended).
import { TableHasher } from './checksum';
import { MoveError } from './errors';
import type { Query } from './export';
import { orderOf, primaryKey, rowsOf, unquoted } from './export';
import type { Manifest } from './manifest';
import { normalizedRow } from './normalize';
import type { ReplayTable } from './replay-schema';
import { DERIVED, INCLUDED, checksumSkip } from './table-lists';
import { quoteIdent } from '../../modules/tables/ddl/physical';

type Sum = { count: number; sha256: string };

function same(label: string, got: Sum, want: Sum, problems: string[]): void {
  if (got.count !== want.count) problems.push(`${label}: ${got.count} rows on the target, ${want.count} expected`);
  else if (got.sha256 !== want.sha256) problems.push(`${label}: ${got.count} rows, but they differ from the export`);
}

export interface VerifyInput {
  ws: string;
  manifest: Manifest;
  shared: Record<string, Sum>;
  data: Record<string, Sum>;
  tables: ReplayTable[];
  batch: number;
  /** tables (`schema.table`, or a data table id) written exactly as exported: their read-back is also compared with the manifest's count and checksum */
  exact?: string[];
  /** tables (`schema.table`) compared without the order of their rows */
  unordered?: string[];
}

/** Throws `verify_failed` with one line per differing table. Run after `SET CONSTRAINTS ALL IMMEDIATE`. */
export async function verifyImport(db: Query, v: VerifyInput): Promise<void> {
  // the deferred checks of the target (an entry that does not balance, a missing row key) run here, so a dry run sees what the commit would
  await db.query('set constraints all immediate').catch((e: { code?: string; message?: string }) => {
    // a trigger's own name (a bare identifier) can go on; any other message might hold a value
    const name = /^[a-z][a-z0-9_]*$/.test(e.message ?? '') ? e.message : (e.code ?? 'error');
    throw new MoveError('verify_failed', `a deferred check of the target refuses the rows (${name})`);
  });
  const problems: string[] = [];
  for (const table of Object.keys(v.manifest.tables).sort()) {
    const inc = INCLUDED[table]!;
    const isWs = table === 'public.workspaces';
    const gone = [...Object.keys(inc.drop ?? {}), ...(inc.generated ?? [])];
    const pk = await primaryKey(db, table);
    const skip = inc.skipRows;
    const filter = skip ? ` and not (${quoteIdent(skip.column)} = any ($3::text[]))` : '';
    const sql = `select (to_jsonb(t) - $2::text[])::text from ${unquoted(table)} t where ${quoteIdent(isWs ? 'id' : 'workspace_id')} = $1${filter} order by ${orderOf(table, pk)}`;
    const hasher = new TableHasher(checksumSkip(table), v.unordered?.includes(table));
    const values = skip ? [v.ws, gone, skip.in] : [v.ws, gone];
    for await (const raw of rowsOf(db, sql, values, v.batch)) hasher.add(normalizedRow(table, raw));
    const got = hasher.done();
    const want = v.shared[table];
    if (!want) problems.push(`table ${table}: the import did not load it`);
    else same(`table ${table}`, got, want, problems);
    const entry = v.manifest.tables[table]!;
    if (v.exact?.includes(table)) same(`table ${table} against the manifest`, got, { count: entry.rows, sha256: entry.sha256 }, problems);
  }
  // the data schema belongs to the data role; the platform tables are read as the login
  await db.query('set local role wb_ddl');
  for (const t of v.tables) {
    const id = t.meta.table.id;
    const want = v.data[id];
    if (!want) {
      problems.push(`data table ${id}: the import did not load it`);
      continue;
    }
    const pk = await primaryKey(db, t.rel);
    const hasher = new TableHasher();
    for await (const raw of rowsOf(db, `select to_jsonb(t)::text from ${t.rel} t order by ${pk.map((c) => `${quoteIdent(c)}::text collate "C"`).join(', ')}`, [], v.batch)) hasher.add(raw);
    const got = hasher.done();
    same(`data table ${id}`, got, want, problems);
    const entry = v.manifest.data.tables.find((d) => d.id === id);
    if (entry && v.exact?.includes(id)) same(`data table ${id} against the manifest`, got, { count: entry.rows, sha256: entry.sha256 }, problems);
  }
  await db.query('reset role');
  for (const [table, want] of Object.entries(v.manifest.derived)) {
    const pk = await primaryKey(db, table);
    const hasher = new TableHasher(DERIVED[table] ?? []);
    for await (const raw of rowsOf(db, `select to_jsonb(t)::text from ${unquoted(table)} t where workspace_id = $1 order by ${pk.map((c) => `${quoteIdent(c)}::text collate "C"`).join(', ')}`, [v.ws], v.batch)) hasher.add(raw);
    // balances and counters follow the user map only through the rows, so they are compared as the source wrote them
    same(`derived ${table}`, hasher.done(), { count: want.rows, sha256: want.sha256 }, problems);
  }
  if (problems.length > 0) throw new MoveError('verify_failed', `the import does not match the export (${problems.length} tables): ${problems.join('; ')}`);
}
