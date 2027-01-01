// The workspace export: one consistent, read-only snapshot of a workspace written as files (see the design, "1. Export"). The snapshot is read
// in a `REPEATABLE READ`, `READ ONLY` transaction on the connection it is given, in UTC, in batches through a cursor; rows are the text of
// `to_jsonb`, so Node never turns a number or a timestamp into a value of its own.
import { createHash } from 'node:crypto';
import { mkdir, open, readdir, rm, rmdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { quoteIdent, tableRefSql } from '../../modules/tables/ddl/physical';
import { CATALOG_SQL, TRIGGERS_SQL, UNSENT_CHECK_SQL, catalogProblems, unsentStatuses, type CatalogColumn, type CatalogTrigger } from './catalog';
import { TableHasher, parseJsonText, writeJsonText, type JsonNode } from './checksum';
import { MoveError } from './errors';
import { FORMAT_VERSION, MANIFEST_FILE, type DataTableEntry, type Manifest, type TableEntry } from './manifest';
import { PEOPLE_SQL, personOf, type Person } from './people';
import { connectorColumnProblems, scrubColumn, secretColumnProblems, secretLeaks, SCRUBBED, type ScrubCounts } from './scrub';
import { DERIVED, INCLUDED, checksumSkip } from './table-lists';
import { plainProblems, uuidColumnProblems } from './user-columns';
import { specOf, userIdsOf } from './user-map';

/** What the export needs of a connection: `pg`'s `Client` and `PoolClient` both fit. */
export interface Query {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface ExportOptions {
  /** The workspace to export, by slug. */
  slug: string;
  /** The directory to write into: it must not exist or must be empty. */
  outDir: string;
  /** Export although workflow runs are still running (the import then lists them; see "Quiet source"). */
  allowActiveRuns?: boolean;
  /**
   * Export although the workspace is not suspended. A suspended workspace refuses member requests, so the platform makes no schema change
   * to its data tables; on an active one a change that rewrites a table (a truncate, a volatile default) can land during the export.
   * The export checks for that (see below) but cannot rule out every case: use this only when the workspace cannot be suspended.
   */
  allowActive?: boolean;
  /** Where progress goes: table names and counts only. */
  log?: (line: string) => void;
  /** Rows per cursor fetch (and per write); tests lower it to cross a page. */
  batchSize?: number;
}

/** Seams for tests: the scrub that is applied to the scrubbed columns, and the loader of the people. */
export interface ExportDeps {
  scrubColumn?: typeof scrubColumn;
  loadPeople?: (db: Query, ids: string[]) => Promise<Person[]>;
}

const BATCH = 2000;
/** The role the data schemas belong to: the owner login can `SET ROLE` to it (the import creates the schema the same way). */
const DATA_ROLE = 'wb_ddl';
const TABLE_FILES_BUCKET = 'table-files';
const WORKSPACE_TABLE = 'public.workspaces';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const unquoted = (name: string): string => {
  if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(name)) throw new MoveError('table_not_included', 'table name is not a plain schema.table');
  const [s, t] = name.split('.');
  return `${quoteIdent(s!)}.${quoteIdent(t!)}`;
};

/** A file written line by line: its bytes are hashed as they go. */
class LineFile {
  private closed = false;
  private constructor(
    private readonly fh: FileHandle,
    private readonly hash = createHash('sha256'),
    private pending: string[] = [],
  ) {}
  /** Creates the file (owner only, never over an existing one); `opened` collects it so a failed export can close what is still open. */
  static async create(file: string, opened: Set<LineFile>): Promise<LineFile> {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const f = new LineFile(await open(file, 'wx', 0o600));
    opened.add(f);
    return f;
  }
  async add(line: string): Promise<void> {
    this.pending.push(line);
    if (this.pending.length >= BATCH) await this.flush();
  }
  private async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const chunk = `${this.pending.join('\n')}\n`;
    this.pending = [];
    this.hash.update(chunk);
    await this.fh.write(chunk);
  }
  async close(): Promise<string> {
    await this.flush();
    await this.abort();
    return this.hash.digest('hex');
  }
  async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.fh.close();
  }
}

/** Runs one select through a cursor, `BATCH` rows at a time; each row is the first column's text. */
export async function* rowsOf(db: Query, sql: string, values: unknown[], batch: number): AsyncGenerator<string> {
  await db.query(`declare wb_export no scroll cursor for ${sql}`, values);
  try {
    for (;;) {
      const { rows } = await db.query(`fetch ${batch} from wb_export`);
      if (rows.length === 0) return;
      for (const r of rows) yield String(Object.values(r)[0]);
    }
  } finally {
    await db.query('close wb_export');
  }
}

export const orderOf = (table: string, pk: string[]): string => {
  const cols = INCLUDED[table]?.orderBy;
  // collation independent: the text of each key column, byte order (the import orders the same way)
  return cols ? cols.map(quoteIdent).join(', ') : pk.map((c) => `${quoteIdent(c)}::text collate "C"`).join(', ');
};

export async function primaryKey(db: Query, table: string): Promise<string[]> {
  const { rows } = await db.query(
    `select a.attname::text as c from pg_catalog.pg_index i join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
      where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey::int2[], a.attnum)`,
    [table],
  );
  return rows.map((r) => String(r.c));
}

/** The user ids in the user cells (`created_by`, `updated_by`, member columns) of one data row. */
function dataUsers(raw: string, columns: string[]): string[] {
  const row = JSON.parse(raw) as Record<string, unknown>;
  return columns.map((c) => row[c]).filter((v): v is string => typeof v === 'string');
}

const hex = (text: string): string => createHash('sha256').update(text).digest('hex');

/** sha256 of every column and trigger of the platform tables: the schema the files were written from. */
export function schemaFingerprint(columns: CatalogColumn[], triggers: CatalogTrigger[]): string {
  const lines = [
    ...columns.map((c) => `c ${c.table} ${c.column} ${c.type ?? ''} ${c.generated} ${c.fk ?? ''}`),
    ...triggers.map((g) => `t ${g.table} ${g.name}`),
  ].sort();
  return hex(lines.join('\n'));
}

/** The user ids found at user places, the scrub counts and the leaks of one row, with the row as it is written. */
function prepareRow(
  table: string,
  text: string,
  scrub: typeof scrubColumn,
  counts: Map<string, ScrubCounts>,
): { text: string; users: string[]; leaks: string[] } {
  const root = parseJsonText(text);
  if (root.k !== 'obj') throw new MoveError('row_not_object', 'row is not a json object');
  const inc = INCLUDED[table]!;
  const gone = new Set([...Object.keys(inc.drop ?? {}), ...(inc.generated ?? [])]);
  root.entries = root.entries.filter((e) => !gone.has(e.key));
  for (const s of SCRUBBED) {
    if (s.table !== table) continue;
    const e = root.entries.find((x) => x.key === s.column);
    if (!e) continue;
    const c = counts.get(`${table}.${s.column}`) ?? { removed: 0, nulled: 0 };
    counts.set(`${table}.${s.column}`, c);
    e.value = parseJsonText(JSON.stringify(scrub(table, s.column, JSON.parse(writeJsonText(e.value)), c)));
  }
  if (table === WORKSPACE_TABLE) dropBrandingHost(root);
  const out = writeJsonText(root);
  const spec = specOf(table);
  const users = spec.userColumns.length > 0 || spec.jsonPaths.length > 0 ? userIdsOf(out, spec) : [];
  const needsLeakCheck = SCRUBBED.some((s) => s.table === table);
  return { text: out, users, leaks: needsLeakCheck ? secretLeaks(table, JSON.parse(out) as Record<string, unknown>) : [] };
}

/** `settings.branding.host` belongs to the host (a custom domain): it does not move. */
function dropBrandingHost(root: JsonNode & { k: 'obj' }): void {
  const settings = root.entries.find((e) => e.key === 'settings')?.value;
  if (settings?.k !== 'obj') return;
  const branding = settings.entries.find((e) => e.key === 'branding')?.value;
  if (branding?.k === 'obj') branding.entries = branding.entries.filter((e) => e.key !== 'host');
}

const arrayFile = (rows: string[]): string => (rows.length === 0 ? '[]\n' : `[\n${rows.join(',\n')}\n]\n`);

/**
 * Exports one workspace into `opts.outDir` and returns its manifest. The connection is used for one read-only transaction. Nothing of a failed
 * export stays on disk (the manifest is written last, so a directory without one is not an export).
 */
export async function exportWorkspace(db: Query, opts: ExportOptions, deps: ExportDeps = {}): Promise<Manifest> {
  const log = opts.log ?? (() => undefined);
  const scrub = deps.scrubColumn ?? scrubColumn;
  const loadPeople =
    deps.loadPeople ??
    (async (q: Query, ids: string[]): Promise<Person[]> => (await q.query(PEOPLE_SQL, [ids])).rows.map((r) => personOf(r as { id: string; email: string | null; phone_number: string | null })));
  const out = path.resolve(opts.outDir);
  const existing = await readdir(out).catch(() => null);
  if (existing && existing.length > 0) throw new MoveError('export_dir_not_empty', 'the output directory exists and is not empty');
  await mkdir(out, { recursive: true, mode: 0o700 });
  const written: string[] = [];
  const opened = new Set<LineFile>();
  const track = (rel: string): string => {
    written.push(rel);
    return path.join(out, rel);
  };
  try {
    await db.query('begin isolation level repeatable read read only');
    await db.query("set local time zone 'UTC'");
    // row level security must never thin the export quietly: with it off, a role it would apply to gets an error instead of fewer rows
    await db.query('set local row_security = off');
    const manifest = await snapshot(db, opts, { scrub, loadPeople, log, track, opened });
    await db.query('rollback');
    return manifest;
  } catch (e) {
    await db.query('rollback').catch(() => undefined);
    for (const f of opened) await f.abort().catch(() => undefined);
    for (const rel of written) await rm(path.join(out, rel), { force: true });
    for (const d of ['tables', 'data']) await rmdir(path.join(out, d)).catch(() => undefined);
    if (!existing) await rmdir(out).catch(() => undefined);
    throw e;
  }
}

async function snapshot(
  db: Query,
  opts: ExportOptions,
  ctx: { scrub: typeof scrubColumn; loadPeople: NonNullable<ExportDeps['loadPeople']>; log: (line: string) => void; track: (rel: string) => string; opened: Set<LineFile> },
): Promise<Manifest> {
  const { log, track, opened } = ctx;
  const batch = opts.batchSize ?? BATCH;
  const columns = (await db.query(CATALOG_SQL)).rows as unknown as CatalogColumn[];
  const triggers = (await db.query(TRIGGERS_SQL)).rows as unknown as CatalogTrigger[];
  const listProblems = [...catalogProblems(columns, triggers), ...connectorColumnProblems(columns), ...secretColumnProblems(columns), ...uuidColumnProblems(columns), ...plainProblems(columns)];
  if (listProblems.length > 0) {
    throw new MoveError('lists_out_of_date', `the source does not match the table lists (${listProblems.length} problems; first: ${listProblems[0]}): update table-lists.ts first`);
  }
  const ws = (await db.query(`select id::text as id, 'data_' || key as schema, owner_id::text as owner_id, status::text as status from public.workspaces where slug = $1`, [opts.slug])).rows[0] as
    | { id: string; schema: string; owner_id: string; status: string }
    | undefined;
  // (a login the policies hide the workspace from fails at `row_security = off`, above, not here)
  if (!ws) throw new MoveError('workspace_not_found', 'no workspace has that slug');
  const activeRuns = Number((await db.query(`select count(*) as n from public.workflow_runs where workspace_id = $1 and status = 'running'`, [ws.id])).rows[0]!.n);
  if (activeRuns > 0 && !opts.allowActiveRuns) {
    throw new MoveError('active_runs', `${activeRuns} workflow runs are running: stop the source's workers first, or give --allow-active-runs`);
  }
  if (ws.status !== 'suspended') {
    if (!opts.allowActive) throw new MoveError('workspace_not_suspended', `the workspace is ${ws.status}: suspend it first (it then takes no schema changes), or give --allow-active`);
    log(`warning: the workspace is ${ws.status}, not suspended: a schema change during the export is detected only in part`);
  }
  const unsent = unsentStatuses(String((await db.query(UNSENT_CHECK_SQL)).rows[0]?.def ?? ''));
  const listed = INCLUDED['public.notification_deliveries']!.skipRows!.in;
  if (unsent.slice().sort().join() !== listed.slice().sort().join()) {
    throw new MoveError('lists_out_of_date', 'the statuses of the unsent-delivery check differ from the skipRows of table-lists.ts');
  }

  const tables: Record<string, TableEntry> = {};
  const files: Record<string, string> = {};
  const counts = new Map<string, ScrubCounts>();
  const userIds = new Set<string>([ws.owner_id]);

  for (const table of Object.keys(INCLUDED).sort()) {
    const inc = INCLUDED[table]!;
    const isWs = table === WORKSPACE_TABLE;
    const rel = isWs ? 'workspace.json' : `tables/${table}.ndjson`;
    const file = await LineFile.create(track(rel), opened);
    const hasher = new TableHasher(checksumSkip(table));
    const gone = [...Object.keys(inc.drop ?? {}), ...(inc.generated ?? [])];
    const pk = await primaryKey(db, table);
    const scope = isWs ? 'id' : 'workspace_id';
    const skip = inc.skipRows;
    const skipIn = skip && table === 'public.notification_deliveries' ? unsent : skip?.in;
    const filter = skip ? ` and not (${quoteIdent(skip.column)} = any ($3::text[]))` : '';
    const sql = `select (to_jsonb(t) - $2::text[])::text from ${unquoted(table)} t where ${quoteIdent(scope)} = $1${filter} order by ${orderOf(table, pk)}`;
    for await (const raw of rowsOf(db, sql, skip ? [ws.id, gone, skipIn] : [ws.id, gone], batch)) {
      const row = prepareRow(table, raw, ctx.scrub, counts);
      if (row.leaks.length > 0) throw new MoveError('secret_left', `a secret is still in ${row.leaks[0]} after the scrub: nothing was exported`);
      for (const u of row.users) userIds.add(u);
      hasher.add(row.text);
      await file.add(row.text);
    }
    files[rel] = await file.close();
    const sum = hasher.done();
    tables[table] = { file: rel, rows: sum.count, sha256: sum.sha256 };
    if (skip) {
      const n = (await db.query(`select count(*) as n from ${unquoted(table)} where workspace_id = $1 and ${quoteIdent(skip.column)} = any ($2::text[])`, [ws.id, skipIn])).rows[0]!.n;
      tables[table]!.skipped = Number(n);
    }
    log(`table ${table}: ${sum.count} rows${tables[table]!.skipped ? `, ${tables[table]!.skipped} skipped` : ''}`);
  }

  // the data tables of the workspace's schema
  // the schema is the workspace's own (`data_<key>`, as the platform names it); every identifier below is validated and quoted by tableRefSql
  const schema = ws.schema;
  const dataRows = (await db.query('select id::text as id, physical_name, schema_version::text as schema_version from public.data_tables where workspace_id = $1 order by id', [ws.id])).rows as { id: string; physical_name: string; schema_version: string }[];
  const inSchema = (await db.query('select tablename::text as t from pg_catalog.pg_tables where schemaname = $1 order by 1', [schema])).rows.map((r) => String(r.t));
  const wanted = dataRows.map((r) => r.physical_name).sort();
  if (inSchema.join() !== wanted.join()) throw new MoveError('data_tables_differ', `the tables of ${schema} do not match public.data_tables (${inSchema.length} in the schema, ${wanted.length} listed)`);
  const data: DataTableEntry[] = [];
  const userTypes = (await db.query(`select table_id::text as t, physical_name::text as c, type::text as type from public.data_columns where workspace_id = $1`, [ws.id])).rows as { t: string; c: string; type: string }[];
  // the data schemas belong to the data role; the owner login reaches them by `SET ROLE` (a membership it already has), never by a grant
  if (dataRows.length > 0) {
    await db.query(`set local role ${DATA_ROLE}`).catch(() => {
      throw new MoveError('data_role_unavailable', `the login cannot SET ROLE ${DATA_ROLE}, which reads the data schema: use the owner login`);
    });
  }
  // The names come from this one snapshot, so a rename or a drop fails loudly (the table is gone for the live catalog). A truncate or a rewrite
  // is not seen by an older snapshot (it reads the new, empty file), and a column added later shows in the rows only. So each table is
  // locked (ACCESS SHARE: later changes wait for the export) and compared with the snapshot before its rows are read: its file must be the
  // snapshot's file, and the first row must have exactly the snapshot's columns. A change that landed between the snapshot and the lock
  // is refused; a suspended workspace takes none (the default of this tool).
  const refs: { d: (typeof dataRows)[number]; rel: string; rel2: string; cols: string[] }[] = [];
  for (const d of dataRows) {
    // the guard function raises under REPEATABLE READ; the whole export is one snapshot, so the names read from public.data_tables cannot go
    // stale inside it, and they are compared with the schema's tables above
    // table-ref-lint: guard-covered (one snapshot)
    const { rel: rel2 } = tableRefSql({ id: d.id, schema, physicalName: d.physical_name, schemaVersion: Number(d.schema_version) }, () => 'null');
    await db.query(`lock table ${rel2} in access share mode`);
    const seen = (
      await db.query(
        `select c.relfilenode::text as snap, pg_relation_filenode(c.oid)::text as live,
                (select array_agg(a.attname::text order by a.attname::text) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as cols
           from pg_class c where c.oid = $1::regclass`,
        [rel2],
      )
    ).rows[0] as { snap: string; live: string; cols: string[] };
    if (seen.snap !== seen.live) throw new MoveError('data_changed', `data table ${d.id} was truncated or rewritten after the snapshot: suspend the workspace and export again`);
    refs.push({ d, rel: `data/${d.id}.ndjson`, rel2, cols: seen.cols });
  }
  for (const { d, rel, rel2, cols } of refs) {
    const pk = await primaryKey(db, rel2);
    const file = await LineFile.create(track(rel), opened);
    const hasher = new TableHasher();
    // the user cells: the system columns, and every member column of this table
    const userCols = ['created_by', 'updated_by', ...userTypes.filter((c) => c.t === d.id && c.type === 'member').map((c) => c.c)];
    const order = pk.map((c) => `${quoteIdent(c)}::text collate "C"`).join(', ');
    let first = true;
    for await (const raw of rowsOf(db, `select to_jsonb(t)::text from ${rel2} t order by ${order}`, [], batch)) {
      if (first) {
        first = false;
        if (Object.keys(JSON.parse(raw) as object).sort().join() !== cols.slice().sort().join()) throw new MoveError('data_changed', `data table ${d.id} has other columns than at the snapshot: suspend the workspace and export again`);
      }
      if (userCols.length > 0) for (const u of dataUsers(raw, userCols)) userIds.add(u);
      hasher.add(raw);
      await file.add(raw);
    }
    files[rel] = await file.close();
    const sum = hasher.done();
    data.push({ id: d.id, name: d.physical_name, file: rel, rows: sum.count, sha256: sum.sha256 });
    log(`data table ${d.id}: ${sum.count} rows`);
  }

  if (dataRows.length > 0) await db.query('reset role');

  // derived tables: not exported, compared on the target after its triggers rebuilt them
  const derived: Manifest['derived'] = {};
  for (const [t, skip] of Object.entries(DERIVED)) {
    const pk = await primaryKey(db, t);
    const h = new TableHasher(skip);
    for await (const raw of rowsOf(db, `select to_jsonb(t)::text from ${unquoted(t)} t where workspace_id = $1 order by ${pk.map((c) => `${quoteIdent(c)}::text collate "C"`).join(', ')}`, [ws.id], batch)) h.add(raw);
    const sum = h.done();
    derived[t] = { rows: sum.count, sha256: sum.sha256 };
  }

  // the workspace key, as it is
  const keyRows = (await db.query('select to_jsonb(k)::text as r from private.workspace_keys k where workspace_id = $1 order by version', [ws.id])).rows.map((r) => String(r.r));
  const keks = [...new Set((await db.query('select distinct kek_name::text as k from private.workspace_keys where workspace_id = $1', [ws.id])).rows.map((r) => String(r.k)))].sort();
  await writeWhole(track('keys.json'), arrayFile(keyRows), files, 'keys.json', opened);

  // attachments (the objects move with the files tool)
  const att = (await db.query(`select count(*) as n, coalesce(sum(size), 0)::text as bytes from public.row_attachments where workspace_id = $1 and deleted_at is null`, [ws.id])).rows[0]!;
  const fileRows = (await db.query(`select path, size::text as size from public.row_attachments where workspace_id = $1 and deleted_at is null order by path collate "C"`, [ws.id])).rows;
  await writeWhole(track('files.json'), arrayFile(fileRows.map((r) => JSON.stringify({ bucket: TABLE_FILES_BUCKET, path: r.path, size: Number(r.size) }))), files, 'files.json', opened);

  // people: the only file with a personal value
  const ids = [...userIds].filter((u) => UUID.test(u)).sort();
  const people = (await ctx.loadPeople(db, ids)).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (!people.some((p) => p.id === ws.owner_id)) throw new MoveError('owner_not_in_people', 'the workspace owner is not among the people: the import could not give the workspace an owner');
  await writeWhole(track('people.json'), arrayFile(people.map((p) => JSON.stringify(p))), files, 'people.json', opened);

  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    workspaceId: ws.id,
    workspaceStatus: ws.status,
    schemaFingerprint: schemaFingerprint(columns, triggers),
    tables,
    data: { schema, tables: data },
    derived,
    attachments: { count: Number(att.n), bytes: Number(att.bytes) },
    keks,
    scrubbed: [...counts].map(([k, c]) => ({ table: k.slice(0, k.lastIndexOf('.')), column: k.slice(k.lastIndexOf('.') + 1), ...c })).sort((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`)),
    activeRuns,
    people: people.length,
    files,
  };
  await writeWhole(track(MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, {}, MANIFEST_FILE, opened);
  log(`manifest: ${Object.keys(tables).length} tables, ${data.length} data tables, ${people.length} people, ${manifest.scrubbed.reduce((n, s) => n + s.removed + s.nulled, 0)} secret values scrubbed`);
  return manifest;
}

async function writeWhole(file: string, text: string, files: Record<string, string>, rel: string, opened: Set<LineFile>): Promise<void> {
  const f = await LineFile.create(file, opened);
  await f.add(text.replace(/\n$/, ''));
  files[rel] = await f.close();
}
