// workspace-import activate / refresh-views: what happens to an imported workspace after the import committed it SUSPENDED.
// `activate` checks the export directory against the hash the operator holds, re-reads the committed data by the imported ids, proves every
// workspace key opens under the target's key, counts what would fire at once and only then asks the platform's resume route to resume it.
// `refresh-views` queues one `build_report` per live report that has no view yet: the platform's workers build them (soon AFTER a resume, as
// the jobs of a suspended workspace are held). Nothing here changes a row of the import; the only writes are the build rows and queue messages.
// A message names tables, counts and codes: never a row value, a key, a token or a path.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { TableHasher } from './checksum';
import { MoveError } from './errors';
import { orderOf, primaryKey, rowsOf, unquoted, type Query } from './export';
import { linesOf } from './load-shared';
import { MANIFEST_FILE, verifyExport, type Manifest } from './manifest';
import { forcedRow, isNormalized, normalizedRow } from './normalize';
import { INCLUDED, checksumSkip } from './table-lists';
import { specOf } from './user-map';
import { nextRefreshAt } from '../../modules/reports/report-schedule';
import { quoteIdent, tableRefSql } from '../../modules/tables/ddl/physical';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const BATCH = 2000;
const OWNER_LOGIN = 'wb_owner';
const KEY_SEP = '\u0001';

export const RESUME_REASON = 'Resumed after a workspace import (workspace-import activate)';

/** What the operator is told after a successful `activate`. */
export interface ActivateResult {
  workspaceId: string;
  /** tables whose imported ids were all found, and the rows they hold */
  tablesChecked: number;
  rowsChecked: number;
  keysChecked: number;
  overdue: OverdueCounts;
  views: ViewsResult;
  /** the status the resume route answered, or `suspended` for `dryRun` */
  status: string;
}

export interface OverdueCounts {
  timers: number;
  syncs: number;
  reports: number;
  invokers: number;
  /** messages already on the queue for this workspace, by `queue/kind` (the crons act on a suspended workspace; `wb_platform` is not held by a suspension) */
  queued: Record<string, number>;
  total: number;
}

/** What the count does NOT cover: they start only when the workspace becomes active, so no number can be given before. */
export const NOT_COUNTED = 'not counted: birthday rules and config-drift checks start only when the workspace becomes active; the report builds of refresh-views are the operator\'s own';

export interface ViewsResult {
  reports: number;
  alreadyBuilt: number;
  queued: number;
  /** `report_refreshes` rows of trigger `build` by status: all `succeeded` (or `failed`) means the views are done */
  builds: Record<string, number>;
}

/** The parts of activation that need the server: its key store and key (Nest) and its resume route. */
export interface ActivateDeps {
  /** The versions of the workspace's keys that do not unwrap under the target's key (or are still wrapped by the dev key), and how many were tried. */
  checkKeys(ws: string): Promise<{ tried: number; failed: number[] }>;
  /** Calls the resume route; resolves to the status it answers. Throws when the server cannot be reached or refuses (`resume_failed`). */
  resume(ws: string): Promise<string>;
  /** Test seams: the directory check and the committed-data check (the real ones when absent). */
  loadManifest?: typeof loadManifest;
  verify?: typeof verifyCommitted;
}

export interface ActivateOptions {
  workspaceId: string;
  /** the export directory the import loaded, and the sha256 of its manifest.json that the operator holds */
  dir: string;
  manifestSha256: string;
  acceptOverdue: number;
  /** run every check and print what would happen; queue and resume nothing */
  dryRun?: boolean;
  log?: (line: string) => void;
  batchSize?: number;
}

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

async function asOwner(db: Query): Promise<void> {
  const who = (await db.query('select session_user::text as s')).rows[0]!.s;
  if (who !== OWNER_LOGIN) throw new MoveError('login_lacks_right', `the login must be ${OWNER_LOGIN}`);
}

async function workspaceRow(db: Query, ws: string): Promise<{ key: string; status: string }> {
  const row = (await db.query('select key, status from public.workspaces where id = $1', [ws])).rows[0];
  if (!row) throw new MoveError('workspace_not_found', 'no workspace with this id on the target');
  return { key: String(row.key), status: String(row.status) };
}

/**
 * The export directory is the one whose manifest hash the operator holds (from the go file), whole and unchanged, and is of this workspace.
 * The import records no manifest in the target (board row CP-D1-IMPORT-RECORDS-MANIFEST-HASH), so the hash comes with the call: a missing or
 * different one refuses.
 */
export async function loadManifest(dir: string, expectedSha: string, ws: string): Promise<Manifest> {
  if (!SHA256.test(expectedSha)) throw new MoveError('bad_arguments', '--manifest-sha256 must be the 64 hex characters of the sha256 of the export\'s manifest.json');
  let bytes: Buffer;
  try {
    bytes = await readFile(path.join(path.resolve(dir), MANIFEST_FILE));
  } catch {
    throw new MoveError('export_damaged', 'the export directory has no readable manifest.json');
  }
  if (sha256Hex(bytes) !== expectedSha) throw new MoveError('manifest_hash_differs', 'the manifest.json of the directory is not the one whose hash was given: it is not the export that was imported');
  const problems = await verifyExport(path.resolve(dir));
  if (problems.length > 0) throw new MoveError('export_damaged', `the export is damaged or incomplete (${problems.length} problems; first: ${problems[0]})`);
  const manifest = JSON.parse(bytes.toString('utf8')) as Manifest;
  if (manifest.workspaceId.toLowerCase() !== ws.toLowerCase()) throw new MoveError('workspace_differs', 'the export is of another workspace than --workspace');
  return manifest;
}

/** What a row of a file is called: its primary key columns, joined. */
const keyOf = (row: Record<string, unknown>, pk: string[]): string => pk.map((c) => String(row[c])).join(KEY_SEP);

/**
 * Reads the committed rows back by the ids of the export (WXI-A2). Rows a cron added (a refresh, a run) are not imported ids and are ignored;
 * a missing id fails; a table written exactly as exported (no user id mapped, nothing forced) is also compared with the manifest's checksum,
 * over the imported ids only, with the columns a cron writes left out. A table whose rows the import rewrites on the way in is checked by ids
 * only (the import proved its content inside its own transaction). Data tables by ids and count: no cron writes them.
 * Read only; names tables and counts, never a value.
 */
export async function verifyCommitted(db: Query, ws: string, dir: string, manifest: Manifest, batch = BATCH): Promise<{ tables: number; rows: number }> {
  const problems: string[] = [];
  let tables = 0;
  let rows = 0;
  await db.query('begin read only');
  try {
    await db.query("set local time zone 'UTC'");
    await db.query('set local statement_timeout = 0');
    for (const table of Object.keys(manifest.tables).sort()) {
      const inc = INCLUDED[table]!;
      const isWs = table === 'public.workspaces';
      const entry = manifest.tables[table]!;
      const pk = await primaryKey(db, table);
      const spec = specOf(table);
      // the ids of the file, and whether any row was rewritten on the way in
      const ids = new Set<string>();
      let rewritten = spec.userColumns.length > 0 || spec.jsonPaths.length > 0 || isNormalized(table);
      const keyIsMapped = pk.some((c) => spec.userColumns.includes(c));
      for await (const line of linesOf(path.join(path.resolve(dir), entry.file))) {
        ids.add(keyOf(JSON.parse(line) as Record<string, unknown>, pk));
        if (!rewritten && forcedRow(table, line).changed) rewritten = true;
      }
      const gone = [...Object.keys(inc.drop ?? {}), ...(inc.generated ?? [])];
      const skip = inc.skipRows;
      const filter = skip ? ` and not (${quoteIdent(skip.column)} = any ($3::text[]))` : '';
      const sql = `select (to_jsonb(t) - $2::text[])::text from ${unquoted(table)} t where ${quoteIdent(isWs ? 'id' : 'workspace_id')} = $1${filter} order by ${orderOf(table, pk)}`;
      const hasher = new TableHasher(checksumSkip(table));
      let found = 0;
      let all = 0;
      for await (const raw of rowsOf(db, sql, skip ? [ws, gone, skip.in] : [ws, gone], batch)) {
        all++;
        if (keyIsMapped) continue; // the key holds a mapped user id: the file's ids are not the target's
        if (!ids.has(keyOf(JSON.parse(raw) as Record<string, unknown>, pk))) continue; // a row a cron (or anyone) added
        found++;
        if (!rewritten) hasher.add(normalizedRow(table, raw));
      }
      if (keyIsMapped) {
        if (all < ids.size) problems.push(`table ${table}: ${all} rows on the target, ${ids.size} imported`);
      } else if (found !== ids.size) problems.push(`table ${table}: ${found} of ${ids.size} imported ids found`);
      else if (!rewritten) {
        const got = hasher.done();
        if (got.sha256 !== entry.sha256) problems.push(`table ${table}: ${got.count} imported rows, but they differ from the export`);
      }
      tables++;
      rows += ids.size;
    }
    // the data schema belongs to the data role
    const key = (await workspaceRow(db, ws)).key;
    const rels = new Map<string, string | null>();
    for (const d of manifest.data.tables) rels.set(d.id, await dataRel(db, ws, key, d.id));
    await db.query('set local role wb_ddl');
    for (const d of manifest.data.tables) {
      const rel = rels.get(d.id) ?? null;
      if (!rel) {
        problems.push(`data table ${d.id}: not found on the target`);
        continue;
      }
      const n = Number((await db.query(`select count(*) as n from ${rel}`)).rows[0]!.n);
      if (n !== d.rows) problems.push(`data table ${d.id}: ${n} rows on the target, ${d.rows} imported`);
      tables++;
      rows += d.rows;
    }
    await db.query('reset role');
  } finally {
    await db.query('rollback').catch(() => undefined);
  }
  if (problems.length > 0) throw new MoveError('verify_failed', `the committed data does not match the export (${problems.length} tables): ${problems.join('; ')}`);
  return { tables, rows };
}

/** The guarded name of a data table of the workspace, from the catalog rows the import loaded (the import's own way of naming it). */
async function dataRel(db: Query, ws: string, key: string, tableId: string): Promise<string | null> {
  const r = (await db.query('select physical_name, schema_version from public.data_tables where workspace_id = $1 and id = $2', [ws, tableId])).rows[0];
  if (!r || !/^[a-z][a-z0-9_]{1,40}$/.test(key)) return null;
  const schema = 'data_' + key;
  // table-ref-lint: guard-covered (a read only count of a suspended workspace's table)
  return tableRefSql({ id: tableId, schema, physicalName: String(r.physical_name), schemaVersion: Number(r.schema_version) }, () => 'null').rel;
}

/**
 * What would fire at once when the workspace is resumed (WXI-A4): the same conditions the `enqueue_due_*` crons use, plus the messages those
 * crons already queued for it while it was suspended (they act on a suspended workspace and the queue holds them). Build jobs of
 * `refresh-views` are not counted: they are the operator's own.
 */
export async function countOverdue(db: Query, ws: string): Promise<OverdueCounts> {
  const one = async (sql: string): Promise<number> => Number((await db.query(sql, [ws])).rows[0]!.n);
  const timers = await one("select count(*) as n from public.run_timers where workspace_id = $1 and status = 'pending' and due_at <= now()");
  const syncs = await one("select count(*) as n from public.inflow_syncs where workspace_id = $1 and enabled and trigger = 'schedule' and next_run_at <= now()");
  const reports = await one(
    `select count(*) as n from public.reports r
      where r.workspace_id = $1 and r.deleted_at is null and r.status = 'ready'
        and ((r.next_refresh_at is not null and r.next_refresh_at <= now())
             or (r.refresh_on_change and r.dirty_since is not null and r.dirty_since <= now() - make_interval(secs => r.debounce_seconds)
                 and (r.last_refresh_at is null or r.last_refresh_at <= now() - interval '5 minutes')))
        and not exists (select 1 from public.report_refreshes f where f.workspace_id = r.workspace_id and f.report_id = r.id and f.status in ('queued', 'running'))`,
  );
  const invokers = await one("select count(*) as n from public.invokers where workspace_id = $1 and kind = 'schedule' and enabled and next_run_at <= now()");
  const rows = (
    await db.query(
      "select queue, coalesce(message ->> 'kind', '?') as kind, count(*) as n from public.queue_outbox where workspace_id = $1 and state in ('pending', 'dispatched') and coalesce(message ->> 'kind', '') <> 'build_report' group by 1, 2 order by 1, 2",
      [ws],
    )
  ).rows;
  const queued: Record<string, number> = {};
  for (const r of rows) queued[`${String(r.queue)}/${String(r.kind)}`] = Number(r.n);
  const inQueue = Object.values(queued).reduce((a, b) => a + b, 0);
  return { timers, syncs, reports, invokers, queued, total: timers + syncs + reports + invokers + inQueue };
}

/** One line for the operator: the number and where it comes from. */
export function describeOverdue(o: OverdueCounts): string {
  const queued = Object.entries(o.queued).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  const platform = Object.keys(o.queued).some((k) => k.startsWith('wb_platform/')) ? '; wb_platform messages are counted but a suspension does not hold them: they go out whether or not the workspace is resumed' : '';
  return `${o.total} (due now: timers ${o.timers}, syncs ${o.syncs}, reports ${o.reports}, invokers ${o.invokers}; already queued: ${queued})${platform}; ${NOT_COUNTED}`;
}

/** `refresh-views`' view of the workspace's builds: `report_refreshes` of trigger `build`, by status. */
async function buildStatus(db: Query, ws: string): Promise<Record<string, number>> {
  const rows = (await db.query("select status, count(*) as n from public.report_refreshes where workspace_id = $1 and trigger = 'build' group by status order by status", [ws])).rows;
  return Object.fromEntries(rows.map((r) => [String(r.status), Number(r.n)]));
}

/**
 * Queues one `build_report` for every live report of the workspace that has no view yet (WXI-A1), through the outbox, as `ReportBuilder`'s own
 * `queueBuild` does (the report's row locked first, a queued scheduled refresh skipped so the build takes its one active slot). Idempotent: a
 * report with a view, or with a build already queued or running, is left alone; other workspaces are not looked at. The jobs of a suspended
 * workspace are held, so the platform's workers build the views soon AFTER it is resumed. Run it again to see the builds finish.
 */
export async function refreshViews(db: Query, ws: string, opts: { dryRun?: boolean } = {}): Promise<ViewsResult> {
  await asOwner(db);
  const { key, status } = await workspaceRow(db, ws);
  if (status !== 'suspended') throw new MoveError('not_suspended', `the workspace is ${status}, not suspended: its report builds are the platform's own once it is active`);
  const result: ViewsResult = { reports: 0, alreadyBuilt: 0, queued: 0, builds: {} };
  await db.query('begin');
  try {
    const reports = (await db.query('select id, key from public.reports where workspace_id = $1 and deleted_at is null and live_definition is not null order by id', [ws])).rows as { id: string; key: string }[];
    result.reports = reports.length;
    for (const r of reports) {
      if (!/^[a-z][a-z0-9_]{0,60}$/.test(r.key)) continue; // a key the platform would refuse to build too
      // the catalog is readable by the login; the data schema itself is not (it belongs to the data role)
      const built = (await db.query('select exists (select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2) as b', ['data_' + key, `r_${r.key}`])).rows[0]!.b === true;
      if (built) {
        result.alreadyBuilt++;
        continue;
      }
      if (opts.dryRun) {
        result.queued++;
        continue;
      }
      await db.query('select 1 from public.reports where workspace_id = $1 and id = $2 for update', [ws, r.id]);
      const active = (await db.query("select id, trigger, status from public.report_refreshes where workspace_id = $1 and report_id = $2 and status in ('queued', 'running') for update", [ws, r.id])).rows[0];
      if (active) {
        if (active.trigger === 'build' || active.status === 'running') continue;
        await db.query("update public.report_refreshes set status = 'skipped', finished_at = now() where workspace_id = $1 and id = $2 and status = 'queued'", [ws, active.id]);
        if (active.trigger === 'schedule') {
          // the scan nulled next_refresh_at when it queued this refresh: set it again, or the report's schedule is lost (as queueBuild does)
          const rep = (await db.query('select schedule_cron, status from public.reports where workspace_id = $1 and id = $2', [ws, r.id])).rows[0];
          if (rep && rep.status !== 'failed') {
            const next = nextRefreshAt((rep.schedule_cron as string | null) ?? null, new Date());
            await db.query('update public.reports set next_refresh_at = $3::timestamptz where workspace_id = $1 and id = $2', [ws, r.id, next ? next.toISOString() : null]);
          }
        }
      }
      const ref = (await db.query("insert into public.report_refreshes (workspace_id, report_id, trigger, status) values ($1, $2, 'build', 'queued') on conflict do nothing returning id", [ws, r.id])).rows[0];
      if (!ref) continue;
      await db.query(
        `select private.queue_send('wb_maintenance', jsonb_build_object('workspaceId', $1::uuid, 'kind', 'build_report', 'jobId', '', 'idempotencyKey', 'build_report:' || $3::text,
           'depth', 0, 'rootRunId', null, 'payload', jsonb_build_object('reportId', $2::uuid, 'refreshId', $3::uuid)), 0)`,
        [ws, r.id, ref.id],
      );
      result.queued++;
    }
    result.builds = await buildStatus(db, ws);
    await db.query('commit');
  } catch (e) {
    await db.query('rollback').catch(() => undefined);
    if (e instanceof MoveError) throw e;
    throw new MoveError('views_failed', `queueing the report builds failed (${(e as { code?: string }).code ?? 'error'}); nothing was queued`);
  }
  return result;
}

/** The whole activation (the spec's steps 0-3, then the resume of WXI-A5). Every refusal leaves the workspace suspended. */
export async function activateWorkspace(db: Query, opts: ActivateOptions, deps: ActivateDeps): Promise<ActivateResult> {
  const log = opts.log ?? (() => undefined);
  const ws = opts.workspaceId.toLowerCase();
  if (!UUID.test(ws)) throw new MoveError('bad_arguments', '--workspace is not a uuid');
  if (!Number.isInteger(opts.acceptOverdue) || opts.acceptOverdue < 0) throw new MoveError('bad_arguments', '--accept-overdue must be a whole number, 0 or more');
  await asOwner(db);
  await db.query("set time zone 'UTC'");
  const manifest = await (deps.loadManifest ?? loadManifest)(opts.dir, opts.manifestSha256, ws);
  const row = await workspaceRow(db, ws);
  if (row.status !== 'suspended') throw new MoveError('not_suspended', `the workspace is ${row.status}, not suspended: only an imported, suspended workspace is activated`);

  const checked = await (deps.verify ?? verifyCommitted)(db, ws, opts.dir, manifest, opts.batchSize);
  log(`verified by imported ids: ${checked.tables} tables, ${checked.rows} rows`);

  const keys = await deps.checkKeys(ws);
  if (keys.failed.length > 0) {
    throw new MoveError('keys_not_unwrapped', `workspace ${ws}: key version ${keys.failed.join(', ')} does not unwrap under the target's key (still wrapped by the dev key? run rewrap-dev-kek first)`);
  }
  if (keys.tried === 0) throw new MoveError('keys_not_unwrapped', `workspace ${ws} has no key to check`);
  log(`keys: ${keys.tried} open under the target's key`);

  const overdue = await countOverdue(db, ws);
  if (overdue.total !== opts.acceptOverdue) {
    throw new MoveError(
      'overdue_differs',
      `${describeOverdue(overdue)} would fire at once on resume; --accept-overdue was ${opts.acceptOverdue}: run again with --accept-overdue ${overdue.total} if that burst is acceptable`,
    );
  }

  const views = await refreshViews(db, ws, { dryRun: opts.dryRun });
  log(`report views: ${views.reports} reports, ${views.alreadyBuilt} built, ${views.queued} ${opts.dryRun ? 'would be queued' : 'queued'}; the workers build them soon AFTER the resume`);
  if (opts.dryRun) return { workspaceId: ws, tablesChecked: checked.tables, rowsChecked: checked.rows, keysChecked: keys.tried, overdue, views, status: 'suspended' };

  let status: string;
  try {
    status = await deps.resume(ws);
  } catch (e) {
    // a timeout can come after the server resumed it: say what the database says now, never what was hoped
    const now = await workspaceRow(db, ws).then((r) => r.status, () => 'unknown');
    const why = e instanceof MoveError ? e.message.replace(/: the workspace stays suspended$/, '') : 'the server cannot be reached or refused';
    throw new MoveError(
      'resume_failed',
      now === 'suspended' ? `${why}: the workspace is still suspended` : `${why}; the workspace status on the target is NOW '${now}'${now === 'active' ? ': it WAS resumed, check it before running anything again' : ''}`,
    );
  }
  return { workspaceId: ws, tablesChecked: checked.tables, rowsChecked: checked.rows, keysChecked: keys.tried, overdue, views, status };
}
