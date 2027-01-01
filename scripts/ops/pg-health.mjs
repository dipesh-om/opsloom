#!/usr/bin/env node
// Weekly Postgres health report (markdown), READ-ONLY. Run it as wb_owner on BOTH the replica (read path) and the primary (write path, vacuum):
//
//   PG_HEALTH_DATABASE_URL=postgresql://wb_owner:...@10.2.80.6:5432/workflow_builder?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/etc/ssl/cloudsql-ca.pem \
//     node scripts/ops/pg-health.mjs [--out report.md] [--top 15]
//
// Sections: overview and cache hit ratio, top queries by total and by mean time (pg_stat_statements), tables read mostly by
// sequential scans (missing-index candidates), unused and duplicate indexes, dead tuples and autovacuum lag. Everything runs in
// one READ ONLY transaction; no statement writes. The URL and password are never printed. A non-loopback host needs the same
// verified TLS as platform-bootstrap / create-user (exactly one sslmode=verify-ca|verify-full with uselibpqcompat=true).
// Exit codes: 0 report written, 1 failed, 2 bad usage.
//
// Statistics are per instance: on the replica the query and scan counters cover only what ran there (reads), while dead tuples and
// autovacuum times exist on the primary only (that section says "run on primary" on a standby). The report states which role it ran on.
// Each section runs inside its own savepoint with a short lock_timeout: a failing section is skipped with its SQLSTATE and the rest
// of the report still prints. Only DML statement text from pg_stat_statements is shown (utility statements can carry passwords).
import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { tlsProblem } from '../platform-bootstrap.mjs';

/** Only normalised DML text is shown: utility statements (create/alter role ... password '...') are stored with their literals. */
const QUERY_TEXT = `case when query = '<insufficient privilege>' then query
              when query ~* '^\\s*(select|insert|update|delete|merge|with)\\s' then left(regexp_replace(query, '\\s+', ' ', 'g'), 200)
              else '<utility statement>' end`;
const SYSTEM = `n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'`;

/** Each section: title, optional `only` ('primary'), the read-only SQL (top N is $1) and a one-line explanation. */
export const SECTIONS = [
  {
    title: 'Cache hit ratio (database)',
    note: 'Share of block reads served from shared_buffers since the stats reset. Below ~99% on a warm OLTP database deserves a look.',
    sql: `select datname as database, blks_hit, blks_read,
            round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2) as hit_pct,
            xact_commit, xact_rollback, deadlocks, temp_files, pg_size_pretty(temp_bytes) as temp_bytes, stats_reset
          from pg_stat_database where datname = current_database()`,
  },
  {
    title: 'Tables with the lowest heap cache hit ratio',
    note: 'Heap blocks only, tables with real traffic.',
    sql: `select schemaname || '.' || relname as "table", heap_blks_hit, heap_blks_read,
            round(100.0 * heap_blks_hit / nullif(heap_blks_hit + heap_blks_read, 0), 2) as hit_pct
          from pg_statio_user_tables where heap_blks_hit + heap_blks_read >= 1000
          order by 100.0 * heap_blks_hit / nullif(heap_blks_hit + heap_blks_read, 0) asc nulls last limit $1`,
  },
  {
    title: 'Top queries by total time',
    note: 'pg_stat_statements, DML text only (other statements show as <utility statement>), constants normalised. Without pg_read_all_stats a role sees <insufficient privilege>. Per instance: the replica shows read-path queries, the primary the write path.',
    statements: true,
    sql: (rel) => `select queryid, calls, round(total_exec_time::numeric, 1) as total_ms, round(mean_exec_time::numeric, 2) as mean_ms,
            round(max_exec_time::numeric, 1) as max_ms, rows,
            round(100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0), 1) as hit_pct,
            ${QUERY_TEXT} as query
          from ${rel} where dbid = (select oid from pg_database where datname = current_database())
          order by total_exec_time desc limit $1`,
  },
  {
    title: 'Top queries by mean time (5+ calls)',
    note: 'Slow per call, whatever the volume. Same text rules and per-instance scope as above.',
    statements: true,
    sql: (rel) => `select queryid, calls, round(mean_exec_time::numeric, 2) as mean_ms, round(total_exec_time::numeric, 1) as total_ms,
            round(max_exec_time::numeric, 1) as max_ms, rows,
            ${QUERY_TEXT} as query
          from ${rel} where calls >= 5 and dbid = (select oid from pg_database where datname = current_database())
          order by mean_exec_time desc limit $1`,
  },
  {
    title: 'Missing-index candidates (sequential scans dominate)',
    note: 'Tables of 10k+ rows with 100+ seq scans and at least 10x more seq scans than index scans. A candidate, not a verdict: check the query first.',
    sql: `select n.nspname || '.' || c.relname as "table", c.reltuples::bigint as est_rows, pg_size_pretty(pg_relation_size(c.oid)) as size,
            s.seq_scan, coalesce(s.idx_scan, 0) as idx_scan, s.seq_tup_read
          from pg_stat_user_tables s join pg_class c on c.oid = s.relid join pg_namespace n on n.oid = c.relnamespace
          where c.reltuples >= 10000 and s.seq_scan >= 100 and s.seq_scan >= 10 * coalesce(s.idx_scan, 0)
          order by s.seq_tup_read desc limit $1`,
  },
  {
    title: 'Unused indexes (never scanned, 1 MB+)',
    note: 'idx_scan = 0 since the stats reset, excluding invalid, unique, primary-key, exclusion and constraint-backing indexes and indexes supporting a foreign key. Per instance: on the replica this covers reads only, so writes, FK checks and queue polling do not count; run it on the primary and compare before dropping anything. last_idx_scan is empty when never scanned; stats_reset shows how long the window is.',
    sql: `select s.schemaname || '.' || s.relname as "table", s.indexrelname as "index", pg_size_pretty(pg_relation_size(s.indexrelid)) as size,
            s.last_idx_scan, (select stats_reset from pg_stat_database where datname = current_database()) as stats_reset
          from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid
          where s.idx_scan = 0 and i.indisvalid and not i.indisunique and not i.indisprimary and not i.indisexclusion
            and not exists (select 1 from pg_constraint k where k.conindid = s.indexrelid)
            and not exists (select 1 from pg_constraint k where k.contype = 'f' and k.conrelid = i.indrelid
              and (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(k.conkey)] <@ k.conkey
              and k.conkey <@ (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(k.conkey)])
            and pg_relation_size(s.indexrelid) >= 1048576
          order by pg_relation_size(s.indexrelid) desc limit $1`,
  },
  {
    title: 'Duplicate indexes',
    note: 'Valid indexes on the same table with the same columns, operator classes, collations, options, predicate and expressions. (unique) and (primary key) mark the ones that enforce a constraint: drop the other one.',
    sql: `select n.nspname || '.' || t.relname as "table", string_agg(ic.relname || case when i.indisprimary then ' (primary key)' when i.indisunique then ' (unique)' else '' end, ', ' order by ic.relname) as indexes,
            pg_size_pretty(sum(pg_relation_size(i.indexrelid))) as total_size
          from pg_index i join pg_class ic on ic.oid = i.indexrelid join pg_class t on t.oid = i.indrelid
            join pg_namespace n on n.oid = t.relnamespace
          where ${SYSTEM} and i.indisvalid
          group by n.nspname, t.relname, i.indrelid, i.indkey::text, i.indclass::text, i.indcollation::text, i.indoption::text, coalesce(pg_get_expr(i.indpred, i.indrelid), ''), coalesce(pg_get_expr(i.indexprs, i.indrelid), '')
          having count(*) > 1 order by sum(pg_relation_size(i.indexrelid)) desc limit $1`,
  },
  {
    title: 'Dead tuples and autovacuum lag',
    only: 'primary',
    note: 'Run on the PRIMARY (a standby does not track this). Dead-tuple ratio above ~10% on a big table, or a last autovacuum days old, means autovacuum is not keeping up (tune per table). There is no bloat estimate; dead tuples are the proxy.',
    sql: `select schemaname || '.' || relname as "table", n_live_tup, n_dead_tup,
            round(100.0 * n_dead_tup / nullif(n_live_tup + n_dead_tup, 0), 1) as dead_pct,
            n_mod_since_analyze, last_autovacuum, last_autoanalyze, autovacuum_count
          from pg_stat_user_tables where n_dead_tup >= 1000 order by n_dead_tup desc limit $1`,
  },
];

/** Markdown table; cells are flattened and `|` is escaped so a query cannot break the layout. */
export function renderTable(rows) {
  if (rows.length === 0) return '_none_';
  const cols = Object.keys(rows[0]);
  const cell = (v) => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v)).replace(/\s+/g, ' ').replace(/\|/g, '\\|');
  return [`| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${cols.map((c) => cell(r[c])).join(' | ')} |`)].join('\n');
}

/** Runs every section on `client` (already connected) inside one READ ONLY transaction and returns the markdown. */
export async function buildReport(client, { top = 15, now = new Date() } = {}) {
  await client.query('begin read only');
  try {
    // a held lock elsewhere must not stall this report (or, on a replica, WAL replay behind our share locks) for long
    await client.query(`set local lock_timeout = '2s'`);
    await client.query(`set local idle_in_transaction_session_timeout = '120s'`);
    const info = (await client.query(`select version() as version, pg_is_in_recovery() as recovery, current_database() as db,
      pg_size_pretty(pg_database_size(current_database())) as size, current_user as role`)).rows[0];
    const stmt = (await client.query(`select n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_stat_statements'`)).rows[0];
    const out = [`# Postgres health report (${info.recovery ? 'REPLICA' : 'PRIMARY'})`, '', `- ran on: ${info.recovery ? 'REPLICA (standby): read-path queries and scans only; vacuum section skipped, run the report on the primary too' : 'PRIMARY: write-path queries, vacuum and dead tuples; run the report on the replica too for the read path'}`,
      `- generated: ${now.toISOString()}`, `- database: ${info.db} (${info.size}), role: ${info.role}`, `- ${info.version.split(' on ')[0]}`, ''];
    for (const s of SECTIONS) {
      out.push(`## ${s.title}`, '', s.note, '');
      if (s.only === 'primary' && info.recovery) out.push('_Skipped: run on primary (dead tuples and autovacuum times are not tracked on a standby)._', '');
      else if (s.statements && !stmt) out.push('_pg_stat_statements is not installed in this database._', '');
      else {
        const sql = typeof s.sql === 'function' ? s.sql(`"${stmt.schema.replace(/"/g, '""')}".pg_stat_statements`) : s.sql;
        await client.query('savepoint pgh_section');
        try {
          out.push(renderTable((await client.query(sql, sql.includes('$1') ? [top] : [])).rows), '');
          await client.query('release savepoint pgh_section');
        } catch (err) {
          // a failed section (privilege, lock timeout, missing preload) is skipped on its own; only the SQLSTATE is shown
          await client.query('rollback to savepoint pgh_section');
          out.push(`_Skipped (${typeof err?.code === 'string' ? err.code : 'error'}${err?.code === '42501' ? ': missing privilege' : err?.code === '55000' ? ': pg_stat_statements is not preloaded' : err?.code === '55P03' || err?.code === '57014' ? ': timed out or locked' : ''})._`, '');
        }
      }
    }
    return out.join('\n');
  } finally {
    await client.query('rollback');
  }
}

function parseArgs(argv) {
  const o = { top: 15 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') o.out = argv[++i];
    else if (argv[i] === '--top') o.top = Number(argv[++i]);
    else return { error: `unknown argument ${argv[i]}` };
  }
  if (!Number.isInteger(o.top) || o.top < 1 || o.top > 100) return { error: '--top must be an integer 1-100' };
  if (o.out !== undefined && !o.out) return { error: '--out needs a path' };
  return o;
}

/** Connects (refusing an unverified remote host), builds the report, always disconnects. Returns {code, message}. */
export async function run({ url, top, newClient = (u) => new pg.Client({ connectionString: u, application_name: 'wb-pg-health', statement_timeout: 60_000, options: '-c default_transaction_read_only=on' }) }) {
  const problem = tlsProblem(url);
  if (problem) return { code: 1, message: `refusing: ${problem}` };
  const client = newClient(url);
  try {
    await client.connect();
    return { code: 0, message: await buildReport(client, { top }) };
  } catch (err) {
    // pg errors can echo connection details; print only the SQLSTATE or a fixed text
    return { code: 1, message: `pg-health failed${err?.code ? ` (${err.code})` : ''}` };
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.PG_HEALTH_DATABASE_URL;
  if (args.error || !url) {
    console.error(`${args.error ?? 'PG_HEALTH_DATABASE_URL is required'}\nusage: PG_HEALTH_DATABASE_URL=<url of the replica as wb_owner> node scripts/ops/pg-health.mjs [--out <file>] [--top N]`);
    process.exit(2);
  }
  const r = await run({ url, top: args.top });
  if (r.code !== 0) {
    console.error(r.message);
    process.exit(r.code);
  }
  console.log(r.message);
  if (args.out) {
    try {
      // 0600 on create AND on an existing file (the mode argument of open only applies to a new one)
      const fd = openSync(args.out, 'w', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeSync(fd, `${r.message}\n`);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      console.error(`could not write --out (${err?.code ?? 'error'})`);
      process.exit(1);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
