// workspace-import: the directory a workspace-export wrote, into the target database, in ONE transaction, with the same ids, ending with the
// workspace SUSPENDED. A dry run (the default) does everything, proves it by reading it back, and rolls back. Everything before the transaction
// reads only (the directory, the target's catalog); the id probes, the people and the loads are inside it, so a refusal leaves nothing.
// A message names tables, counts and codes: never a row value, a phone, an email or a secret.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CATALOG_SQL, TRIGGERS_SQL, catalogProblems, type CatalogColumn, type CatalogTrigger } from './catalog';
import { MoveError } from './errors';
import { schemaFingerprint, type Query } from './export';
import { TableHasher } from './checksum';
import { loadDataRows, runNumbers, setRowSequences, setRunSequences, syncCodeSequences } from './load-rows';
import { linesOf, loadShared } from './load-shared';
import { MANIFEST_FILE, verifyExport, type Manifest } from './manifest';
import { mapPeople, type PeopleCounts } from './people-map';
import type { Person } from './people';
import { finishTables, replaySchema, type DataColumnRow, type DataTableRow } from './replay-schema';
import { checksumSkip } from './table-lists';
import { mapRowText, specOf } from './user-map';
import { verifyImport } from './verify';
import { quoteIdent } from '../../modules/tables/ddl/physical';

export interface ImportOptions {
  /** The export directory. */
  dir: string;
  /** The slug (and name) of the workspace on the target. */
  slug: string;
  name: string;
  /** The key of the new workspace (the data schema is `data_<key>`); the export's own when absent. */
  key?: string;
  /** Commit. Without it the whole import runs, is verified, and is rolled back. */
  execute?: boolean;
  /** Import although the export was made with workflow runs running (they are not imported as running). */
  allowActiveRuns?: boolean;
  /** Import an export that was made of a workspace that was not suspended (the export's `--allow-active`). */
  allowActiveExport?: boolean;
  /** The key-encryption key names the target can unwrap (`local:v1`, or the key name of its `SECRETS_KEK`: a key version of it is known too). */
  knownKeks: string[];
  log?: (line: string) => void;
  batchSize?: number;
}

export interface ImportResult {
  dryRun: boolean;
  workspaceId: string;
  tables: number;
  rows: number;
  dataTables: number;
  dataRows: number;
  people: PeopleCounts;
  mappedIds: number;
  /** rows of connectors, syncs, invokers and connections that arrived switched off, by table */
  disabled: Record<string, number>;
  keyRows: number;
  activeRuns: number;
  seconds: number;
}

const BATCH = 2000;
const OWNER_LOGIN = 'wb_owner';
const KEY_LIKE = /^[a-z][a-z0-9_]{1,40}$/;

const readJson = async <T>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8')) as T;

/** A file of one row a line (workspace.json, the tables). */
async function rowsFile<T>(file: string): Promise<T[]> {
  const out: T[] = [];
  for await (const line of linesOf(file)) out.push(JSON.parse(line) as T);
  return out;
}

/** A small file that is one json array (people, keys). */
const arrayOf = async <T>(file: string): Promise<T[]> => readJson<T[]>(file);

/** The key rows read back from the target are the rows of the file: the same count and the same bytes. */
export async function verifyKeys(db: Query, ws: string, fileRows: Record<string, unknown>[]): Promise<void> {
  const want = new TableHasher();
  for (const r of [...fileRows].sort((a, b) => Number(a.version) - Number(b.version))) want.add(JSON.stringify(r));
  const got = new TableHasher();
  const back = (await db.query('select to_jsonb(k)::text as r from private.workspace_keys k where workspace_id = $1 order by version', [ws])).rows as { r: string }[];
  for (const r of back) got.add(r.r);
  const [a, b] = [got.done(), want.done()];
  if (a.count !== b.count || a.sha256 !== b.sha256) throw new MoveError('verify_failed', `the import does not match the export (private.workspace_keys: ${a.count} rows on the target, ${b.count} expected)`);
}

export async function importWorkspace(db: Query, opts: ImportOptions): Promise<ImportResult> {
  const started = Date.now();
  const log = opts.log ?? (() => undefined);
  const batch = opts.batchSize ?? BATCH;
  const dir = path.resolve(opts.dir);

  // -- the directory ------------------------------------------------------------------------------------------------------------------
  const problems = await verifyExport(dir);
  if (problems.length > 0) throw new MoveError('export_damaged', `the export is damaged or incomplete (${problems.length} problems; first: ${problems[0]})`);
  const manifest = await readJson<Manifest>(path.join(dir, MANIFEST_FILE));
  // A suspended workspace takes no schema change, so its data tables and its catalog rows agree: that is what the export assumes. An export of
  // an active workspace was made with the exporter's `--allow-active` and is refused unless the operator says it knows (`--allow-active-export`).
  if (manifest.workspaceStatus !== 'suspended' && !opts.allowActiveExport) {
    throw new MoveError('export_not_suspended', `the export was made of a workspace that was ${manifest.workspaceStatus}, not suspended: export it again suspended, or give --allow-active-export`);
  }
  if (manifest.activeRuns > 0 && !opts.allowActiveRuns) throw new MoveError('active_runs', `the export holds ${manifest.activeRuns} runs that were running: give --allow-active-runs to import them as they are`);
  const ws = manifest.workspaceId;
  // the key rows are inserted as they are: each must be this workspace's, and wrapped by a key-encryption key the target knows (the rows that go in
  // are checked, not only the names the manifest lists)
  const keyRows = await arrayOf<Record<string, unknown>>(path.join(dir, 'keys.json'));
  if (keyRows.some((r) => typeof r.workspace_id !== 'string' || r.workspace_id.toLowerCase() !== ws.toLowerCase())) {
    throw new MoveError('key_foreign_workspace', 'a row of keys.json belongs to another workspace than the export\'s');
  }
  const known = (k: unknown): boolean => typeof k === 'string' && opts.knownKeks.some((n) => k === n || k.startsWith(`${n}/`));
  if (!manifest.keks.every(known) || !keyRows.every((r) => known(r.kek_name))) {
    throw new MoveError('unknown_kek', 'the workspace key was wrapped by a key-encryption key this target does not know: set it up first (the dev key and the key of SECRETS_KEK are known)');
  }
  const wsRow = (await rowsFile<Record<string, unknown>>(path.join(dir, 'workspace.json')))[0]!;
  // the export holds no key (given at import): the source's is the one its data schema is named after
  const key = opts.key ?? manifest.data.schema.replace(/^data_/, '');
  if (!KEY_LIKE.test(key)) throw new MoveError('bad_arguments', 'the workspace key is not a plain key (lower case letters, digits and underscores)');
  const schema = 'data_' + key; // the key passed KEY_LIKE: a plain schema name, never a table reference

  // -- the target (reads only) --------------------------------------------------------------------------------------------------------
  const who = (await db.query('select session_user::text as s')).rows[0]!.s;
  if (who !== OWNER_LOGIN) throw new MoveError('login_lacks_right', `the login must be ${OWNER_LOGIN}`);
  const columns = (await db.query(CATALOG_SQL)).rows as unknown as CatalogColumn[];
  const triggers = (await db.query(TRIGGERS_SQL)).rows as unknown as CatalogTrigger[];
  const listProblems = catalogProblems(columns, triggers);
  if (schemaFingerprint(columns, triggers) !== manifest.schemaFingerprint || listProblems.length > 0) {
    throw new MoveError('fingerprint_differs', 'the target has another platform schema than the source (another version): bring both to the same version');
  }
  const taken = (await db.query('select (select count(*) from public.workspaces where slug = $1) as slug, (select count(*) from public.workspaces where key = $2) as key', [opts.slug, key])).rows[0]!;
  if (Number(taken.slug) > 0) throw new MoveError('slug_taken', 'the slug is taken, possibly by a workspace scheduled for deletion: give another --slug');
  const role = `wb_ws_${ws.replaceAll('-', '')}`;
  const exists = (await db.query('select (select count(*) from pg_catalog.pg_namespace where nspname = $1) as s, (select count(*) from pg_catalog.pg_roles where rolname = $2) as r', [schema, role])).rows[0]!;
  if (Number(taken.key) > 0) throw new MoveError('key_taken', 'the key is taken (possibly by a workspace scheduled for deletion): give another --key');
  if (Number(exists.s) > 0) throw new MoveError('schema_taken', 'the data schema exists on the target: give another --key');
  if (Number(exists.r) > 0) throw new MoveError('role_taken', 'the per-workspace database role (wb_ws_<id>) exists on the target: roles are server-wide, so the same workspace id cannot be imported into a second database of one server; drop the role if it is left over from a deleted workspace, or import into another server');

  // -- the files, read before the transaction ----------------------------------------------------------------------------------------
  const people = await arrayOf<Person>(path.join(dir, 'people.json'));
  const dataTables = await rowsFile<DataTableRow>(path.join(dir, manifest.tables['public.data_tables']!.file));
  const dataColumns = await rowsFile<DataColumnRow>(path.join(dir, manifest.tables['public.data_columns']!.file));

  // -- the transaction ---------------------------------------------------------------------------------------------------------------------
  await db.query('begin');
  try {
    await db.query("set local time zone 'UTC'");
    // the import is one long transaction by design (P4): it must not be cut by a timeout of the session
    await db.query('set local statement_timeout = 0');
    await db.query('set local idle_in_transaction_session_timeout = 0');
    if ((await db.query('select count(*) as n from public.workspaces where id = $1', [ws])).rows[0]!.n !== '0') throw new MoveError('id_exists', 'a workspace with the id of the export exists on the target');

    const { map, counts } = await mapPeople(db, ws, people);
    log(`people: ${counts.created} created, ${counts.linked} linked, ${counts.mapped} with another id`);

    // the workspace row: the new slug, name and key; suspended; the owner through the map
    const mappedWs = mapRowText(JSON.stringify({ ...wsRow, slug: opts.slug, name: opts.name, key, status: 'suspended' }), specOf('public.workspaces'), map);
    const wsCols = Object.keys(JSON.parse(mappedWs.text) as object).map(quoteIdent).join(', ');
    // the export carries its own ledger_accounts rows (`@external` with its id, which its lines name): the workspace trigger must not add one first
    await db.query(`select set_config('wb.skip_ledger_system_accounts', 'on', true)`);
    await db
      .query(`insert into public.workspaces (${wsCols}) select ${wsCols} from jsonb_populate_record(null::public.workspaces, $1::jsonb)`, [mappedWs.text])
      .catch((e: { code?: string }) => {
        throw new MoveError('load_failed', `table public.workspaces: the row was refused (${e.code ?? 'error'})`);
      });
    await db.query(`select set_config('wb.skip_ledger_system_accounts', 'off', true)`); // for that one insert only
    const wsSum = new TableHasher(checksumSkip('public.workspaces'));
    wsSum.add(mappedWs.text);

    const tables = await replaySchema(db, ws, schema, dataTables, dataColumns);
    await db.query('reset role');
    log(`data schema ${schema}: ${tables.length} tables`);

    const shared = await loadShared(db, dir, manifest, columns, map, batch, log);
    shared.expected['public.workspaces'] = wsSum.done();

    const runs = await runNumbers(db, ws);
    await db.query('set local role wb_ddl');
    const data = await loadDataRows(db, dir, manifest, tables, map, batch, log);
    await finishTables(db, tables);
    await setRowSequences(db, tables);
    await syncCodeSequences(db, tables);
    const runSeqs = await setRunSequences(db, schema, runs);
    await db.query('reset role');
    log(`sequences: ${tables.length} row numbers, ${runSeqs} run sequences`);

    if (keyRows.length > 0) {
      await db.query('insert into private.workspace_keys select * from jsonb_populate_recordset(null::private.workspace_keys, $1::jsonb)', [JSON.stringify(keyRows)]).catch((e: { code?: string }) => {
        throw new MoveError('load_failed', `private.workspace_keys: the rows were refused (${e.code ?? 'error'})`);
      });
    }

    await verifyKeys(db, ws, keyRows);
    await verifyImport(db, { ws, manifest, shared: shared.expected, data: data.expected, tables, batch, exact: [...shared.exact, ...data.exact], unordered: shared.unordered });
    // a guard for an export without the @external row (an edited one: a real older export is refused by the fingerprint first): add what is missing (the same function the workspace trigger calls; it keeps rows that are there)
    await db.query('select private.ensure_ledger_system_accounts($1::uuid)', [ws]);

    const result: ImportResult = {
      dryRun: !opts.execute,
      workspaceId: ws,
      tables: Object.keys(manifest.tables).length,
      rows: shared.rows + 1,
      dataTables: tables.length,
      dataRows: data.rows,
      people: counts,
      mappedIds: shared.mappedIds + data.mappedIds,
      disabled: shared.disabled,
      keyRows: keyRows.length,
      activeRuns: manifest.activeRuns,
      seconds: Math.round((Date.now() - started) / 100) / 10,
    };
    await db.query(opts.execute ? 'commit' : 'rollback');
    return result;
  } catch (e) {
    await db.query('rollback').catch(() => undefined);
    throw e;
  }
}
