// Pure plan checks and the Markdown report for scripts/perf-explain.mjs (R14).
//
// Plans are PostgreSQL `explain (analyze, buffers, format json)` output: either the raw result (`[{Plan, Planning Time,
// Execution Time, …}]`), its first element, or a bare Plan node.

import { TARGET_MS } from './scenarios.mjs';

/** A perf report from a table smaller than this is refused (the target is 1M rows per table). */
export const MIN_ROWS = 900_000;

/** `{root, top}`: the root Plan node and the top-level object carrying the timings (null for a bare node). */
function unwrap(plan) {
  let top = Array.isArray(plan) ? plan[0] : plan;
  if (!top || typeof top !== 'object') throw new Error('not an EXPLAIN plan');
  if (top.Plan && typeof top.Plan === 'object') return { root: top.Plan, top };
  if (typeof top['Node Type'] === 'string') return { root: top, top: null };
  throw new Error('not an EXPLAIN plan (no Plan / Node Type)');
}

const label = (n) => `${n['Parallel Aware'] ? 'Parallel ' : ''}${n['Node Type']}`;

function walk(node, visit, path = []) {
  const here = [...path, label(node)];
  visit(node, here);
  for (const child of node.Plans ?? []) walk(child, visit, here);
}

/** Paths (`'Limit > Seq Scan'`) of every Seq Scan node on `relname`, recursing into `Plans` (init plans, subplans too). */
export function findSeqScans(plan, relname) {
  const { root } = unwrap(plan);
  const out = [];
  walk(root, (n, path) => {
    if (n['Node Type'] === 'Seq Scan' && n['Relation Name'] === relname) out.push(path.join(' > '));
  });
  return out;
}

/** Node types in depth-first order, the distinct index names used, and the timings (0 when absent). */
export function summarize(plan) {
  const { root, top } = unwrap(plan);
  const nodes = [];
  const indexes = [];
  walk(root, (n) => {
    nodes.push(label(n));
    if (n['Index Name'] && !indexes.includes(n['Index Name'])) indexes.push(n['Index Name']);
  });
  return { nodes, indexes, executionMs: Number(top?.['Execution Time'] ?? 0), planningMs: Number(top?.['Planning Time'] ?? 0) };
}

/**
 * Fails when an indexed scenario has a seq scan on the data table, errored, or produced no plan; also when an indexed
 * scenario of `expected` has no result at all (a silently skipped scenario), or when there are no results.
 * @param {{scenario: {id: string; indexed: boolean}; plan?: unknown; seqScans?: string[]; error?: string | null}[]} results
 * @param {{id: string; indexed: boolean}[]} [expected]
 * @returns {{ok: boolean; problems: string[]}}
 */
export function checkReport(results, expected) {
  const problems = [];
  if (!results.length && !expected?.length) problems.push('no scenario results');
  for (const r of results) {
    if (!r.scenario.indexed) continue;
    const id = r.scenario.id;
    if (!r.plan) { problems.push(`${id}: no plan (${r.error ?? 'not run'})`); continue; }
    if (r.error) problems.push(`${id}: error (${r.error})`);
    if (r.seqScans?.length) problems.push(`${id}: seq scan on the data table (${r.seqScans.join('; ')})`);
  }
  if (expected) {
    const seen = new Set(results.map((r) => r.scenario.id));
    for (const s of expected) if (s.indexed && !seen.has(s.id)) problems.push(`${s.id}: no result`);
  }
  return { ok: problems.length === 0, problems };
}

/** Throws unless the table's row estimate is at least 900000. */
export function assertBigEnough(reltuples) {
  const n = Number(reltuples);
  if (!Number.isFinite(n) || n < MIN_ROWS) {
    throw new Error(`the perf table has ${Number.isFinite(n) ? Math.round(n) : reltuples} rows (pg_class.reltuples); at least ${MIN_ROWS} are required — run npm run seed:1m first`);
  }
}

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

// ---------------------------------------------------------------------------------------------------------------
// Text rendering of a JSON plan (close to EXPLAIN's text format).

const DETAIL_KEYS = ['Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'Rows Removed by Filter',
  'Rows Removed by Index Recheck', 'Sort Key', 'Sort Method', 'Group Key', 'Heap Fetches', 'Workers Planned', 'Workers Launched'];

function buffers(n) {
  const parts = [];
  for (const [k, name] of [['Shared', 'shared'], ['Local', 'local'], ['Temp', 'temp']]) {
    const hit = n[`${k} Hit Blocks`] ?? 0, read = n[`${k} Read Blocks`] ?? 0, dirtied = n[`${k} Dirtied Blocks`] ?? 0, written = n[`${k} Written Blocks`] ?? 0;
    const p = [hit && `hit=${hit}`, read && `read=${read}`, dirtied && `dirtied=${dirtied}`, written && `written=${written}`].filter(Boolean);
    if (p.length) parts.push(`${name} ${p.join(' ')}`);
  }
  return parts.length ? `Buffers: ${parts.join(', ')}` : null;
}

export function planToText(plan) {
  const { root, top } = unwrap(plan);
  const lines = [];
  const visit = (n, depth) => {
    let head = label(n);
    if (n['Index Name']) head += ` using ${n['Index Name']}`;
    if (n['Relation Name']) head += ` on ${n['Relation Name']}${n.Alias && n.Alias !== n['Relation Name'] ? ` ${n.Alias}` : ''}`;
    if (n['Actual Total Time'] !== undefined) head += ` (actual time=${n['Actual Startup Time']}..${n['Actual Total Time']} rows=${n['Actual Rows']} loops=${n['Actual Loops']})`;
    else if (n['Actual Loops'] === 0) head += ' (never executed)';
    const pad = depth === 0 ? '' : `${'  '.repeat(depth)}-> `;
    const detailPad = depth === 0 ? '  ' : `${'  '.repeat(depth)}     `;
    lines.push(pad + head);
    for (const k of DETAIL_KEYS) if (n[k] !== undefined) lines.push(`${detailPad}${k}: ${Array.isArray(n[k]) ? n[k].join(', ') : n[k]}`);
    const b = buffers(n);
    if (b) lines.push(detailPad + b);
    for (const child of n.Plans ?? []) visit(child, depth + 1);
  };
  visit(root, 0);
  if (top?.['Planning Time'] !== undefined) lines.push(`Planning Time: ${top['Planning Time']} ms`);
  if (top?.['Execution Time'] !== undefined) lines.push(`Execution Time: ${top['Execution Time']} ms`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown report (docs/operations/perf/explain-1m.md). Deterministic for the same inputs; results keep their given order.

const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const ms = (x) => (Number.isFinite(x) ? x.toFixed(1) : '—');
const thousands = (n) => String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** `ok` | `slow` (over target, reported only) | `SEQ SCAN` | `seq scan (allowed)` | `error`. */
export function resultStatus(r) {
  if (!r.plan || r.error) return 'error';
  if (r.seqScans?.length) return r.scenario.indexed ? 'SEQ SCAN' : 'seq scan (allowed)';
  const target = TARGET_MS[r.scenario.kind] ?? TARGET_MS.list;
  const t = Number.isFinite(r.apiMs) ? r.apiMs : r.summary?.executionMs;
  return Number.isFinite(t) && t > target ? 'slow' : 'ok';
}

/**
 * @param {{postgres: string; workspace?: string; table: string; relname: string; rows: number; sqlSource: 'compiler'|'templates';
 *   sqlSourceNote?: string; runAt?: string}} env
 * @param {{scenario: {id: string; kind: string; indexed: boolean; note?: string}; plan?: unknown; seqScans?: string[];
 *   summary?: ReturnType<typeof summarize>; error?: string | null; apiMs?: number | null; apiError?: string | null;
 *   sql?: string; parameters?: unknown[]; source?: string}[]} results
 * @param {{id: string; indexed: boolean}[]} [expected]
 */
export function renderReport(env, results, expected) {
  const check = checkReport(results, expected);
  const out = [];
  out.push('# EXPLAIN (ANALYZE) on 1M rows', '');
  out.push('Generated by `npm run perf:explain` (`scripts/perf-explain.mjs`, R14). Each scenario is EXPLAINed with');
  out.push('`explain (analyze, buffers, format json)` as `wb_app` under RLS (alice\'s claims, `statement_timeout = 1500ms`,');
  out.push('rolled back), then timed 5× through `/v1` with alice\'s token (median).', '');
  out.push('## Environment', '');
  out.push(`- PostgreSQL: ${env.postgres}`);
  if (env.workspace) out.push(`- Workspace: \`${env.workspace}\``);
  out.push(`- Table: \`${env.table}\` (\`${env.relname}\`), rows (pg_class.reltuples): ${thousands(env.rows)}`);
  out.push(`- SQL source: ${env.sqlSource}${env.sqlSourceNote ? ` (${env.sqlSourceNote})` : ''}`);
  if (env.runAt) out.push(`- Run at: ${env.runAt}`);
  out.push(`- Targets: ${TARGET_MS.list} ms per page (list, search, count), ${TARGET_MS.facet} ms per facet list; over target is \`slow\` (reported, not failing).`);
  out.push('- A `Seq Scan` on the data table for an indexed scenario fails the run.', '');
  out.push('## Summary', '');
  out.push(`Check: **${check.ok ? 'PASS' : 'FAIL'}**`);
  if (!check.ok) { out.push(''); for (const p of check.problems) out.push(`- ${p}`); }
  out.push('');
  out.push('| Scenario | Indexed | Plan nodes | Index used | DB ms | API median ms | Target | Result |');
  out.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    const s = r.summary;
    out.push(`| ${[
      r.scenario.id, r.scenario.indexed ? 'yes' : 'no', s ? s.nodes.join(' > ') : '—', s?.indexes.length ? s.indexes.join(', ') : '—',
      ms(s?.executionMs), ms(r.apiMs), `${TARGET_MS[r.scenario.kind] ?? TARGET_MS.list} ms`, resultStatus(r),
    ].map(cell).join(' | ')} |`);
  }
  out.push('', '## Plans', '');
  for (const r of results) {
    out.push('<details>', `<summary>${r.scenario.id}</summary>`, '', '```text');
    if (r.scenario.note) out.push(`Note: ${r.scenario.note}`);
    if (r.source) out.push(`SQL source: ${r.source}`);
    if (r.sql) out.push(`SQL: ${r.sql}`);
    if (r.parameters) out.push(`Parameters: ${JSON.stringify(r.parameters)}`);
    if (r.apiError) out.push(`API: ${r.apiError}`);
    out.push('');
    if (r.error) out.push(`Error: ${r.error}`);
    if (r.plan) out.push(planToText(r.plan));
    out.push('```', '', '</details>', '');
  }
  return out.join('\n');
}
