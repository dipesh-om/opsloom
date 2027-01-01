#!/usr/bin/env node
// EXPLAIN (ANALYZE) plan checks and API timings on the 1M-row perf table, saved to the docs (R14).
//
//   node scripts/perf-explain.mjs [--table perf_orders] [--workspace acme] [--out docs/operations/perf/explain-1m.md]
//
// Reads the table's metadata from the DB and refuses a table under 900000 rows (pg_class.reltuples). For every
// scenario of scripts/lib/perf/scenarios.mjs it builds the SQL with B's `compileListSql` / `compileFacetSql`
// (decision C-3) when they can be imported, else with the scenario templates, and runs
// `explain (analyze, buffers, format json)` inside `begin; set local role wb_app; set_config('request.jwt.claims', …);
// set local statement_timeout = '1500ms'; …; rollback`. Then it times the same scenario 5× through `/v1` with alice's
// token (median). Writes the Markdown report and exits 1 when an indexed scenario seq-scans the data table, errored or
// produced no plan.
//
// Env: DB_URL (postgres, local stack), PLATFORM_URL (required, no default; alice signs in there through Better
// Auth, `/v1/auth/sign-in/email`), BUILDER_URL (the sign-in Origin, required). Every URL must be local.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { LIMITS, encodeCursor } from '@wb/types';
import { ALICE, KEY_RE, api, assertLocal, fail, loadTableCatalog, signIn } from './seed-1m.mjs';
import { ident, hex } from './lib/perf/rows-sql.mjs';
import { SCENARIOS, resolveScenario, templateSql, compilerQuery, cursorValue, apiRequest } from './lib/perf/scenarios.mjs';
import { findSeqScans, summarize, checkReport, assertBigEnough, median, renderReport } from './lib/perf/plan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CAROL = 'carol@example.com';
const API_RUNS = 5;
/** B's `modules/rows/query/compile.ts` (human decision 2026-09-28; 02 §3 is amended to it), then the old 02 name. */
export const COMPILER_PATHS = ['apps/server/src/modules/rows/query/compile.ts', 'apps/server/src/modules/query/compile.ts'];
/**
 * The compiled server (`npm -w @wb/server run build`), tried FIRST: the `.ts` source imports its siblings without file
 * extensions, which Node's type stripping cannot resolve, and a failed attempt leaves the shared ESM dependencies
 * (kysely) half loaded, so the build output is what a plain `node` can import. Rebuild before running the report.
 */
export const BUILT_COMPILER_PATH = 'apps/server/dist/modules/rows/query/compile.js';

/** @returns {{table: string; workspace: string; out: string}} */
export function parseArgs(argv) {
  const o = { table: 'perf_orders', workspace: 'acme', out: 'docs/operations/perf/explain-1m.md' };
  const args = [...argv];
  while (args.length) {
    let a = args.shift();
    let v;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { v = a.slice(eq + 1); a = a.slice(0, eq); }
    const value = () => {
      if (v === undefined) v = args.shift();
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--table':
        o.table = value();
        if (!KEY_RE.test(o.table)) throw new Error(`--table must be a table key (${KEY_RE}), got ${JSON.stringify(o.table)}`);
        break;
      case '--workspace': o.workspace = value(); break;
      case '--out': o.out = value(); break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/** B's compilers, or `{reason}` when neither path can be imported (the file is TS and imports server modules). */
export async function loadCompiler(root = ROOT) {
  const reasons = [];
  for (const rel of [BUILT_COMPILER_PATH, ...COMPILER_PATHS]) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) { reasons.push(`${rel}: not found`); continue; }
    try {
      const ns = await import(pathToFileURL(file).href);
      const mod = typeof ns.compileListSql === 'function' ? ns : (ns.default ?? ns); // CommonJS build: exports are on `default`
      if (typeof mod.compileListSql !== 'function' || typeof mod.compileFacetSql !== 'function') {
        reasons.push(`${rel}: no compileListSql/compileFacetSql export`);
        continue;
      }
      return { path: rel, compileListSql: mod.compileListSql, compileFacetSql: mod.compileFacetSql };
    } catch (e) {
      reasons.push(`${rel}: ${String(e?.message ?? e).split('\n')[0]}`);
    }
  }
  return { reason: reasons.join('; ') };
}

// ---------------------------------------------------------------------------------------------------------------

async function loadTable(db, workspace, key) {
  const { rows: [ws] } = await db.query('select id from public.workspaces where slug = $1 or id::text = $1', [workspace]);
  if (!ws) throw new Error(`workspace ${workspace} not found`);
  const { rows: [t] } = await db.query(
    'select id from public.data_tables where workspace_id = $1 and key = $2 and archived_at is null', [ws.id, key]);
  if (!t) throw new Error(`table ${key} not found in ${workspace} (run npm run seed:1m first)`);
  const { physicalName, schema, table, columns } = await loadTableCatalog(db, t.id);
  const meta = { schema, table, columns: columns.map((c) => ({ key: c.key, physical: c.physical_name, type: c.type })) };
  templateSql(meta, { id: 'probe', kind: 'list', indexed: true, filters: [] }); // validates every column identifier
  const { rows: [rel] } = await db.query(
    `select c.reltuples::bigint as n from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = $1 and c.relname = $2`,
    [schema, table]);
  return { workspaceId: ws.id, tableId: t.id, physicalName, meta, columns, reltuples: Number(rel?.n ?? 0) };
}

async function loadRefs(db, info) {
  const { rows: users } = await db.query('select id, email::text as email from identity.users where email = any($1::text[])', [[ALICE.email, CAROL]]);
  const byEmail = Object.fromEntries(users.map((u) => [u.email, u.id]));
  if (!byEmail[ALICE.email] || !byEmail[CAROL]) throw new Error('seed users alice/carol not found');
  const link = info.columns.find((c) => c.key === 'customer');
  let firstCustomer;
  if (link?.link_table_id) {
    const lt = await loadTableCatalog(db, link.link_table_id);
    firstCustomer = (await db.query(`select id from ${ident(lt.schema)}.${ident(lt.table)} where archived_at is null order by row_no limit 1`)).rows[0]?.id;
  }
  if (!firstCustomer) throw new Error('perf_customers has no rows (run npm run seed:1m first)');
  return { alice: byEmail[ALICE.email], carol: byEmail[CAROL], firstCustomer };
}

/** TableMeta (§ tables.ts) for B's compiler: A's TableDTO from `/v1` plus the physical names from the DB. */
async function compilerMeta(call, info) {
  const dto = await call(`/v1/tables/${info.tableId}`);
  const physical = new Map(info.columns.map((c) => [c.id, c.physical_name]));
  const { rows: sys } = await info.db.query('select id, physical_name from public.data_columns where table_id = $1 and is_system', [info.tableId]);
  for (const r of sys) physical.set(r.id, r.physical_name);
  return {
    table: dto,
    schema: info.meta.schema,
    physicalName: info.physicalName,
    columnsByKey: new Map(dto.columns.filter((c) => !c.deletedAt).map((c) => [c.key, { ...c, physicalName: physical.get(c.id) }])),
    hasRowSubscribers: false,
    rowSequence: `${info.meta.schema}.s_${hex(info.tableId)}`,
  };
}

/** GET-only `/v1` caller for the timings and TableMeta. */
function apiClient(base, token) {
  const call = api(base, token);
  return (p) => call('GET', p);
}

/** Last row of page 1 for a keyset page-2 scenario (template SQL, inside the caller's transaction). */
async function pageOneTail(db, meta, s) {
  const first = templateSql(meta, { ...s, page: undefined });
  const { rows } = await db.query(first.sql, first.parameters);
  const last = rows.at(-1);
  if (!last) throw new Error('page 1 is empty');
  const col = s.sort.column === 'row_no' ? { physical: 'row_no', type: 'auto_number' } : meta.columns.find((c) => c.key === s.sort.column);
  return { raw: last[col.physical], id: last.id, type: col.type };
}

/** Page-1 tail with B's compiler (`__k` is the cursor value it selects): the template's naive `desc nulls last` order times out on a nullable sort. */
async function pageOneTailCompiled(db, compiler, cmeta, s) {
  const q = await compiler.compileListSql(cmeta, compilerQuery({ ...s, page: undefined }), null);
  const { rows } = await db.query(q.sql, q.parameters ?? []);
  const last = rows[LIMITS.pageSizeDefault - 1];
  if (!last) throw new Error('page 1 is empty');
  return { raw: last.__k, id: last.id, type: s.sort.column === 'row_no' ? 'auto_number' : cmeta.columnsByKey.get(s.sort.column).type };
}

async function explainScenario(db, info, compiler, cmeta, s, claims) {
  const out = { scenario: s, plan: null, seqScans: [], error: null, source: 'templates' };
  try {
    await db.query('begin');
    await db.query('set local role wb_app');
    await db.query("select set_config('request.jwt.claims', $1, true)", [claims]);
    await db.query(`set local statement_timeout = '${LIMITS.statementTimeoutMs}ms'`);
    // templates resolve relative dates with current_date, i.e. in the session time zone
    if (s.tz) await db.query("select set_config('TimeZone', $1, true)", [s.tz]);
    let tail = null;
    if (s.page === 2) tail = compiler && cmeta ? await pageOneTailCompiled(db, compiler, cmeta, s) : await pageOneTail(db, info.meta, s);
    let q;
    if (compiler && cmeta && s.kind !== 'count') {
      out.source = `compiler (${compiler.path})`;
      if (s.kind === 'facet') q = await compiler.compileFacetSql(cmeta, s.facetColumn, compilerQuery(s), null);
      else {
        const after = tail ? encodeCursor({ value: cursorValue(tail.type, tail.raw), id: tail.id, sort: s.sort }) : undefined;
        q = await compiler.compileListSql(cmeta, compilerQuery(s, { after }), null);
      }
      q = { sql: q.sql, parameters: q.parameters ?? [] };
    } else {
      if (compiler && cmeta) out.source = 'templates (count has no compiler entry point)';
      q = templateSql(info.meta, s, tail ? { after: { value: tail.raw, id: tail.id } } : {});
    }
    out.sql = q.sql;
    out.parameters = q.parameters;
    const { rows } = await db.query(`explain (analyze, buffers, format json) ${q.sql}`, q.parameters);
    const plan = rows[0]['QUERY PLAN'];
    out.plan = typeof plan === 'string' ? JSON.parse(plan) : plan;
    out.seqScans = findSeqScans(out.plan, info.meta.table);
    out.summary = summarize(out.plan);
  } catch (e) {
    out.error = String(e?.message ?? e);
  } finally {
    await db.query('rollback').catch(() => {});
  }
  return out;
}

async function timeScenario(call, info, s) {
  const columnIds = Object.fromEntries(info.columns.map((c) => [c.key, c.id]));
  let after;
  if (s.page === 2) {
    const first = await call(apiRequest(info.tableId, columnIds, { ...s, page: undefined }).url);
    after = first?.nextCursor;
    if (!after) throw new Error('page 1 has no nextCursor');
  }
  const { url } = apiRequest(info.tableId, columnIds, s, { after });
  const times = [];
  for (let i = 0; i < API_RUNS; i++) {
    const t0 = performance.now();
    await call(url);
    times.push(performance.now() - t0);
  }
  return median(times);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const DB_URL = process.env.DB_URL || 'postgresql://postgres:postgres@127.0.0.1:55322/postgres';
  const PLATFORM_URL = (process.env.PLATFORM_URL || fail('PLATFORM_URL is not set: set it to the API of the stack you own')).replace(/\/$/, '');
  assertLocal(DB_URL, 'DB_URL');
  assertLocal(PLATFORM_URL, 'PLATFORM_URL');

  // dates and timestamps as text, so keyset values round-trip exactly
  const types = { getTypeParser: (oid, format) => ([1082, 1114, 1184].includes(oid) ? (v) => v : pg.types.getTypeParser(oid, format)) };
  const db = new pg.Client({ connectionString: DB_URL, types });
  await db.connect();
  try {
    const info = { ...(await loadTable(db, args.workspace, args.table)), db };
    assertBigEnough(info.reltuples);
    const refs = await loadRefs(db, info);
    const { rows: [{ server_version: version }] } = await db.query('show server_version');

    let call = null;
    let apiNote = null;
    try {
      call = apiClient(PLATFORM_URL, (await signIn(PLATFORM_URL)).token);
    } catch (e) {
      apiNote = e.message;
      console.error(`API timings skipped: ${apiNote}`);
    }

    const compiler = await loadCompiler();
    let cmeta = null;
    let sqlSourceNote;
    if (compiler.reason) sqlSourceNote = `B's compiler not importable: ${compiler.reason}`;
    else if (!call) sqlSourceNote = `compiler found at ${compiler.path} but TableMeta needs the API: ${apiNote}`;
    else {
      try {
        cmeta = await compilerMeta(call, info);
        sqlSourceNote = `${compiler.path}; count uses the template`;
      } catch (e) {
        sqlSourceNote = `compiler found at ${compiler.path} but TableMeta could not be built: ${e.message}`;
      }
    }
    const sqlSource = cmeta ? 'compiler' : 'templates';
    console.log(`SQL source: ${sqlSource} (${sqlSourceNote})`);

    const claims = JSON.stringify({ sub: refs.alice, role: 'authenticated' });
    const results = [];
    for (const raw of SCENARIOS) {
      const s = resolveScenario(raw, refs);
      const r = await explainScenario(db, info, cmeta ? compiler : null, cmeta, s, claims);
      r.apiMs = null;
      if (call) {
        try { r.apiMs = await timeScenario(call, info, s); } catch (e) { r.apiError = e.message; }
      } else r.apiError = apiNote;
      results.push(r);
      const db_ms = r.summary ? `${r.summary.executionMs.toFixed(1)} ms` : 'no plan';
      console.log(`${s.id}: ${db_ms}${r.apiMs != null ? `, API ${r.apiMs.toFixed(1)} ms` : ''}${r.seqScans.length ? ' SEQ SCAN' : ''}${r.error ? ` error: ${r.error}` : ''}`);
    }

    const env = {
      postgres: `PostgreSQL ${version}`, workspace: args.workspace, table: args.table, relname: info.meta.table,
      rows: info.reltuples, sqlSource, sqlSourceNote,
    };
    const md = renderReport(env, results, SCENARIOS);
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, md);
    console.log(`wrote ${args.out}`);
    const check = checkReport(results, SCENARIOS);
    if (!check.ok) {
      for (const p of check.problems) console.error(`FAIL ${p}`);
      process.exitCode = 1;
    }
  } finally {
    await db.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
