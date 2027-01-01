#!/usr/bin/env node
// DOCS-T3: the data model snapshot. Applies db/bootstrap.sql and db/migrations/*.sql to a scratch Postgres (the same helper the
// baseline check uses), reads the catalog, and writes apps/docs/data/tables.json. `--check` regenerates it and exits 1 when the
// committed file differs. The pages are rendered from the snapshot by render-tables.mjs, so the site builds with no database.
//
//   node apps/docs/scripts/gen-tables.mjs [--out <file>] [--check] [--out-dir <generated dir>]
//
// Needs a Postgres 17 (DB_SUPERUSER_URL, default 127.0.0.1:55432) and pg_dump 17 (PG_DUMP), like scripts/db-baseline.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { withScratchFromFiles } from '../../../scripts/db-baseline.mjs';
import { SCHEMAS } from '../../../scripts/lib/db/baseline.mjs';
import { renderTables } from './render-tables.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const DEFAULT_OUT = path.join(here, '../data/tables.json');
const REGENERATE = 'npm run docs:gen:tables';

/** The module that owns a table: the server module directory that names it most (in SQL text or a query-builder call). Ties go to the first name; none -> 'other' with a warning. */
export function moduleFor(table, sources, warnings) {
  const t = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`\\bpublic\\.${t}\\b`, 'g'),
    new RegExp(`\\b(?:from|join|into|update)\\s+"?${t}"?\\b`, 'gi'),
    new RegExp(`\\b(?:selectFrom|insertInto|updateTable|deleteFrom)\\(\\s*['"]${t}(?:\\s+as\\s+\\w+)?['"]`, 'g'),
  ];
  let best = null;
  let bestCount = 0;
  for (const mod of [...sources.keys()].sort()) {
    let n = 0;
    for (const text of sources.get(mod)) for (const re of patterns) n += (text.match(re) ?? []).length;
    if (n > bestCount) {
      best = mod;
      bestCount = n;
    }
  }
  if (best !== null) return best;
  warnings.push(`table ${table} is named by no server module: listed under "other"`);
  return 'other';
}

/** `CHECK ((col)::text = ANY (ARRAY['a', 'b']))` or `col IN ('a','b')` -> {column, values}; anything else -> null. */
export function parseCheck(def) {
  const m = /^CHECK \(+\(?"?([a-z_][a-z0-9_]*)"?\)?(?:::\w+(?: \w+)?)? (?:= ANY \(+ARRAY\[|IN \()((?:\s*'[^']*'(?:::[\w ]+)?\s*,?)+)/.exec(def);
  if (!m) return null;
  const values = [...m[2].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  return values.length > 0 ? { column: m[1], values } : null;
}

function serverSources() {
  const dir = path.join(root, 'apps/server/src/modules');
  const out = new Map();
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.ts$/.test(e.name) && !/\.(spec|int-spec)\.ts$/.test(e.name) ? [path.join(d, e.name)] : []));
  for (const m of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    out.set(m, walk(path.join(dir, m)).sort().map((f) => fs.readFileSync(f, 'utf8')));
  }
  return out;
}

/** Job kinds the engine registers (`registerEngineHandler('kind', ...)`), with the file and line that does. */
export function jobKinds() {
  const base = path.join(root, 'apps/server/src');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.ts$/.test(e.name) && !/\.(spec|int-spec)\.ts$/.test(e.name) ? [path.join(d, e.name)] : []));
  const jobs = [];
  for (const f of walk(base).sort()) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((l, i) => {
      const m = /registerEngineHandler\(\s*'([a-z0-9_.]+)'/.exec(l);
      if (m) jobs.push({ kind: m[1], file: path.relative(root, f).split(path.sep).join('/'), line: i + 1 });
    });
  }
  return jobs.sort((a, b) => a.kind.localeCompare(b.kind) || a.file.localeCompare(b.file));
}

/** The catalog of the platform schemas -> `{tables, stateMachines, jobs}`; all lists are sorted so the output is stable. */
export async function snapshotTables(client, { sources = serverSources(), warnings = [] } = {}) {
  const q = async (text, params = []) => (await client.query(text, params)).rows;
  const tables = await q(
    `select n.nspname as schema, c.relname as name, c.oid
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any($1) and c.relkind in ('r', 'p') and not c.relispartition
      order by 1, 2`,
    [SCHEMAS],
  );
  const out = [];
  const machines = [];
  for (const t of tables) {
    const columns = (
      await q(
        `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable, pg_get_expr(d.adbin, d.adrelid) as "default"
           from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped order by a.attnum`,
        [t.oid],
      )
    ).map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, default: c.default }));
    const fks = (
      await q(
        `select (select array_agg(a.attname::text order by k.ord) from unnest(c.conkey) with ordinality k(n, ord) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n) as cols,
                rn.nspname || '.' || rc.relname || '(' || (select string_agg(a.attname, ', ' order by k.ord) from unnest(c.confkey) with ordinality k(n, ord) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n) || ')' as ref
           from pg_constraint c join pg_class rc on rc.oid = c.confrelid join pg_namespace rn on rn.oid = rc.relnamespace
          where c.conrelid = $1 and c.contype = 'f' order by c.conname`,
        [t.oid],
      )
    ).map((f) => ({ cols: f.cols, ref: f.ref }));
    const indexes = (
      await q(
        `select ic.relname as name, i.indisunique as "unique",
                (select array_agg(pg_get_indexdef(i.indexrelid, k.ord::int, true) order by k.ord) from generate_series(1, i.indnkeyatts) k(ord)) as cols
           from pg_index i join pg_class ic on ic.oid = i.indexrelid where i.indrelid = $1 order by ic.relname`,
        [t.oid],
      )
    ).map((i) => ({ name: i.name, unique: i.unique, cols: i.cols }));
    for (const c of await q(`select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1 and contype = 'c' order by conname`, [t.oid])) {
      const parsed = parseCheck(c.def);
      if (parsed) machines.push({ table: `${t.schema}.${t.name}`, column: parsed.column, values: parsed.values });
    }
    out.push({
      schema: t.schema,
      name: t.name,
      module: moduleFor(t.name, sources, warnings),
      columns,
      fks,
      indexes,
      json: columns.filter((c) => c.type === 'json' || c.type === 'jsonb').map((c) => c.name),
    });
  }
  machines.sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  return { tables: out, stateMachines: machines, jobs: jobKinds() };
}

/** null when the snapshots are equal, else a one-line description of the first part that differs. */
export function checkSnapshot(live, committed) {
  for (const part of ['tables', 'stateMachines', 'jobs']) {
    const a = JSON.stringify(live[part] ?? null);
    const b = JSON.stringify(committed?.[part] ?? null);
    if (a === b) continue;
    const la = live[part] ?? [];
    const lb = committed?.[part] ?? [];
    const key = (x) => x.name ?? x.kind ?? `${x.table}.${x.column}`;
    const at = la.find((x, i) => JSON.stringify(x) !== JSON.stringify(lb[i]));
    return `${part} differ (live ${la.length}, committed ${lb.length}${at ? `; first difference near ${key(at)}` : ''})`;
  }
  return null;
}

function parseArgs(argv) {
  const o = { out: DEFAULT_OUT, check: false, pages: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') o.check = true;
    else if (a === '--out') o.out = path.resolve(argv[++i] ?? '');
    else if (a === '--pages') o.pages = path.resolve(argv[++i] ?? '');
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

async function main() {
  try {
    const o = parseArgs(process.argv.slice(2));
    const warnings = [];
    const live = await withScratchFromFiles(path.join(root, 'db'), {}, async (url) => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        return await snapshotTables(client, { warnings });
      } finally {
        await client.end();
      }
    });
    for (const w of warnings) console.warn(`warning: ${w}`);
    if (o.check) {
      const committed = fs.existsSync(o.out) ? JSON.parse(fs.readFileSync(o.out, 'utf8')) : null;
      const diff = checkSnapshot(live, committed);
      if (diff) throw new Error(`${path.relative(root, o.out)} is stale: ${diff}. Run \`${REGENERATE}\` and commit it.`);
      console.log('tables snapshot ok: apps/docs/data/tables.json equals what the migrations produce');
      return;
    }
    fs.mkdirSync(path.dirname(o.out), { recursive: true });
    fs.writeFileSync(o.out, `${JSON.stringify(live, null, 2)}\n`);
    console.log(`wrote ${path.relative(root, o.out)} (${live.tables.length} tables)`);
    if (o.pages) console.log(`rendered ${renderTables(live, o.pages).length} pages into ${path.relative(root, o.pages)}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
