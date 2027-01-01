import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { FILTER_OPS, FilterClauseSchema, SortSpecSchema, decodeFilters, decodeSort } from '@wb/types';
import { PERF_COLUMNS, PG_TYPES } from './rows-sql.mjs';
import { SCENARIOS, TARGET_MS, resolveScenario, templateSql, apiRequest } from './scenarios.mjs';
import { findSeqScans, summarize, checkReport, assertBigEnough, planToText, median, renderReport } from './plan.mjs';
import { parseArgs, loadCompiler, COMPILER_PATHS } from '../../perf-explain.mjs';

const fxPlan = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

// Optional local database (DB_URL) for the SQL validity check; the test skips when it is unset or unreachable.
let client;
let clientState;
async function db() {
  if (clientState) return clientState === 'ok' ? client : null;
  if (!process.env.DB_URL) return (clientState = 'none'), null;
  try {
    client = new pg.Client({ connectionString: process.env.DB_URL, connectionTimeoutMillis: 2000 });
    await client.connect();
    clientState = 'ok';
    return client;
  } catch {
    clientState = 'none';
    return null;
  }
}
after(async () => { if (clientState === 'ok') await client.end(); });

describe('[testing] perf plan checks', () => {
  test('findSeqScans finds nested seq scans on the target only', () => {
    assert.deepEqual(findSeqScans(fxPlan('bitmap-with-seq-on-other.json'), 't_abc'), []);
    assert.deepEqual(findSeqScans(fxPlan('seq-under-limit.json'), 't_abc'), ['Limit > Seq Scan']);
  });
  test('an indexed scenario with a seq scan fails the report; a non-indexed one only reports', () => {
    assert.equal(checkReport([{ scenario: { id: 'amount_between', indexed: true }, seqScans: ['Seq Scan'] }]).ok, false);
    assert.equal(checkReport([{ scenario: { id: 'urgent_true', indexed: false }, seqScans: ['Seq Scan'] }]).ok, true);
  });
  test('every indexed filter scenario must produce a plan', () =>
    assert.deepEqual(checkReport([{ scenario: { id: 'stage_in', indexed: true }, plan: null, error: 'statement timeout' }]).problems, ['stage_in: no plan (statement timeout)']));
  test('a table under 900k rows is refused', () => { assert.throws(() => assertBigEnough(12_000), /900000/); assert.doesNotThrow(() => assertBigEnough(1_000_000)); });
  test('scenarios cover every filterable column type of PERF_COLUMNS', () => {
    const covered = new Set(SCENARIOS.flatMap((s) => s.filters.map((f) => f.column)));
    for (const c of PERF_COLUMNS) assert.ok(covered.has(c.key), c.key);
  });

  test('findSeqScans accepts a Plan node, finds seq scans in init plans and marks parallel ones', () => {
    const [{ Plan }] = fxPlan('seq-under-limit.json');
    assert.deepEqual(findSeqScans(Plan, 't_abc'), ['Limit > Seq Scan']);
    assert.deepEqual(findSeqScans(Plan, 't_other'), []);
    const nested = {
      'Node Type': 'Aggregate',
      Plans: [
        { 'Node Type': 'Gather', Plans: [{ 'Node Type': 'Seq Scan', 'Parallel Aware': true, 'Relation Name': 't_abc' }] },
        { 'Node Type': 'Index Scan', 'Relation Name': 't_abc', 'Index Name': 'i', 'Parent Relationship': 'InitPlan' },
      ],
    };
    assert.deepEqual(findSeqScans(nested, 't_abc'), ['Aggregate > Gather > Parallel Seq Scan']);
    assert.throws(() => findSeqScans({}, 't_abc'), /plan/);
    assert.throws(() => findSeqScans(null, 't_abc'), /plan/);
  });

  test('summarize lists node types, indexes and timings', () => {
    const s = summarize(fxPlan('bitmap-with-seq-on-other.json'));
    assert.deepEqual(s.nodes, ['Limit', 'Sort', 'Hash Join', 'Bitmap Heap Scan', 'Bitmap Index Scan', 'Hash', 'Seq Scan']);
    assert.deepEqual(s.indexes, ['t_abc_c_id_idx']);
    assert.ok(s.executionMs > 0 && s.planningMs > 0);
    assert.equal(summarize(fxPlan('seq-under-limit.json')[0]).indexes.length, 0);
  });

  test('checkReport lists seq scans and errors, and fails on an indexed scenario missing from the results', () => {
    const plan = fxPlan('seq-under-limit.json');
    const r = checkReport([
      { scenario: { id: 'a', indexed: true }, plan, seqScans: ['Limit > Seq Scan'] },
      { scenario: { id: 'b', indexed: true }, plan, seqScans: [], error: 'boom' },
      { scenario: { id: 'c', indexed: false }, plan: null, error: 'timeout' },
      { scenario: { id: 'd', indexed: true }, plan, seqScans: [] },
    ], [{ id: 'a', indexed: true }, { id: 'b', indexed: true }, { id: 'c', indexed: false }, { id: 'd', indexed: true }, { id: 'e', indexed: true }]);
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, ['a: seq scan on the data table (Limit > Seq Scan)', 'b: error (boom)', 'e: no result']);
    assert.deepEqual(checkReport([{ scenario: { id: 'd', indexed: true }, plan, seqScans: [] }]), { ok: true, problems: [] });
    assert.equal(checkReport([]).ok, false, 'an empty report is not green');
  });

  test('median and planToText', () => {
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.equal(median([]), null);
    const text = planToText(fxPlan('bitmap-with-seq-on-other.json'));
    assert.match(text, /^Limit \(actual time=/);
    assert.match(text, /\n +-> Bitmap Index Scan using t_abc_c_id_idx/);
    assert.match(text, /-> Seq Scan on t_other/);
    assert.match(text, /Buffers: shared hit=\d+/);
    assert.match(text, /\nPlanning Time: [\d.]+ ms\nExecution Time: [\d.]+ ms$/);
  });
});

describe('[testing] perf scenarios', () => {
  const byId = new Map(SCENARIOS.map((s) => [s.id, s]));
  const typeOf = new Map(PERF_COLUMNS.map((c) => [c.key, c.type]));

  test('scenario ids are unique and every clause is a frozen FilterClause valid for its column type', () => {
    assert.equal(byId.size, SCENARIOS.length);
    for (const s of SCENARIOS) {
      assert.ok(['list', 'facet', 'search', 'count'].includes(s.kind), s.id);
      assert.equal(typeof s.indexed, 'boolean', s.id);
      for (const f of s.filters) {
        assert.doesNotThrow(() => FilterClauseSchema.parse(f), s.id);
        assert.ok(FILTER_OPS[typeOf.get(f.column)].includes(f.op), `${s.id}: ${f.column} ${f.op}`);
      }
      if (s.sort) assert.doesNotThrow(() => SortSpecSchema.parse(s.sort), s.id);
      if (s.kind === 'facet') assert.ok(typeOf.has(s.facetColumn), s.id);
      if (s.kind === 'search') assert.ok(s.search, s.id);
    }
  });

  test('the plan scenarios are present with their indexed flags', () => {
    const indexed = ['default_page', 'stage_in', 'amount_between', 'price_gt', 'due_between', 'due_last_7_days', 'seen_at_day',
      'name_eq', 'name_contains', 'email_starts', 'tags_has_any', 'owner_in', 'customer_in', 'stage_and_amount',
      'sort_amount_asc', 'sort_amount_asc_page2', 'sort_due_desc', 'sort_due_desc_page2', 'search_w4242',
      'facet_stage_amount', 'facet_owner', 'count_total'];
    const reported = ['urgent_true', 'urgent_false', 'doc_is_empty', 'facet_name'];
    for (const id of indexed) assert.equal(byId.get(id)?.indexed, true, id);
    for (const id of reported) assert.equal(byId.get(id)?.indexed, false, id);
    assert.deepEqual(byId.get('due_last_7_days').filters, [{ column: 'due', op: 'eq', value: { relative: 'last_7_days' } }]);
    assert.deepEqual(byId.get('stage_and_amount').filters, [{ column: 'stage', op: 'in', value: ['s03'] }, { column: 'amount', op: 'between', value: [100, 5100] }]);
    assert.equal(byId.get('sort_due_desc_page2').page, 2);
    assert.deepEqual(byId.get('default_page').sort, { column: 'row_no', dir: 'desc' });
  });

  test('resolveScenario fills the runtime references and refuses unknown ones', () => {
    const refs = { carol: '33333333-3333-4333-8333-333333333333', firstCustomer: '00000000-0000-4000-8000-000000000001' };
    assert.deepEqual(resolveScenario(byId.get('owner_in'), refs).filters, [{ column: 'owner', op: 'in', value: [refs.carol] }]);
    assert.deepEqual(resolveScenario(byId.get('customer_in'), refs).filters[0].value, [refs.firstCustomer]);
    assert.equal(byId.get('owner_in').filters[0].value[0], '$carol', 'SCENARIOS is not mutated');
    assert.throws(() => resolveScenario(byId.get('owner_in'), {}), /\$carol/);
  });

  const META = {
    schema: 'data_x',
    table: 'orders',
    columns: PERF_COLUMNS.map((c) => ({ key: c.key, physical: c.key, type: c.type })),
  };
  const phys = (key) => META.columns.find((c) => c.key === key).physical;
  const T = `"${META.schema}"."${META.table}" r`;
  const refs = { carol: '33333333-3333-4333-8333-333333333333', firstCustomer: '00000000-0000-4000-8000-000000000001' };
  const sqlOf = (id, opts) => templateSql(META, resolveScenario(byId.get(id), refs), opts);

  test('template list SQL: one statement, alias r, values only as parameters, stable order and limit 100', () => {
    const { sql, parameters } = sqlOf('stage_and_amount');
    assert.equal(sql,
      `select r.id, r.row_no, ${META.columns.map((c) => `r."${c.physical}"`).join(', ')} from ${T}` +
      ` where r.archived_at is null and r."${phys('stage')}" = any($1::text[]) and r."${phys('amount')}" between $2::numeric and $3::numeric` +
      ` order by r.row_no desc, r.id desc limit 100`);
    assert.deepEqual(parameters, [['s03'], 100, 5100]);
  });

  test('template SQL escapes LIKE metacharacters and never inlines a value', () => {
    const evil = { id: 'x', kind: 'list', indexed: true, filters: [{ column: 'name', op: 'contains', value: "50%_off'; drop table x; --" }] };
    const { sql, parameters } = templateSql(META, evil);
    assert.ok(!sql.includes('drop table'), sql);
    assert.match(sql, /r\."name" ilike \$1 escape '\\'/);
    assert.deepEqual(parameters, ["%50\\%\\_off'; drop table x; --%"]);
    assert.deepEqual(sqlOf('email_starts').parameters, ['user123%']);
    assert.deepEqual(sqlOf('name_eq').parameters, ['w1234 81dc9bdb52d04dc20036dbd8313ed055']);
    assert.deepEqual(sqlOf('owner_in').parameters, [[refs.carol]]);
    assert.match(sqlOf('owner_in').sql, /= any\(\$1::uuid\[\]\)/);
    assert.match(sqlOf('tags_has_any').sql, /&& \$1::text\[\]/);
    assert.match(sqlOf('urgent_true').sql, new RegExp(`r\\."${phys('urgent')}" is true`));
    assert.match(sqlOf('urgent_false').sql, new RegExp(`r\\."${phys('urgent')}" is not true`));
    assert.match(sqlOf('doc_is_empty').sql, new RegExp(`\\(r\\."${phys('doc')}" is null or jsonb_array_length\\(r\\."${phys('doc')}"\\) = 0\\)`));
    assert.match(sqlOf('due_last_7_days').sql, new RegExp(`r\\."${phys('due')}" >= current_date - 6 and r\\."${phys('due')}" < current_date \\+ 1`));
    assert.deepEqual(sqlOf('due_last_7_days').parameters, []);
  });

  test('template SQL for sort, keyset page, search, facet and count', () => {
    assert.match(sqlOf('sort_amount_asc').sql, new RegExp(`order by r\\."${phys('amount')}" asc nulls last, r\\.id asc limit 100$`));
    const p2 = sqlOf('sort_amount_asc_page2', { after: { value: '4242', id: refs.firstCustomer } });
    assert.match(p2.sql, new RegExp(`and \\(r\\."${phys('amount')}", r\\.id\\) > \\(\\$1::numeric, \\$2::uuid\\) order by`));
    assert.deepEqual(p2.parameters, ['4242', refs.firstCustomer]);
    assert.match(sqlOf('sort_due_desc_page2', { after: { value: '2024-03-01', id: refs.firstCustomer } }).sql, /\) < \(\$1::date, \$2::uuid\)/);
    assert.throws(() => sqlOf('sort_due_desc_page2'), /after/);
    const s = sqlOf('search_w4242');
    assert.match(s.sql, /r\.search_text ilike \$1 escape '\\'/);
    assert.deepEqual(s.parameters, ['%w4242%']);
    const f = sqlOf('facet_stage_amount');
    assert.equal(f.sql, `select r."${phys('stage')}" as v, count(*) as n from ${T} where r.archived_at is null and r."${phys('amount')}" between $1::numeric and $2::numeric group by 1 order by count(*) desc, 1 asc nulls last limit 200`);
    assert.equal(sqlOf('facet_owner').sql, `select r."${phys('owner')}" as v, count(*) as n from ${T} where r.archived_at is null group by 1 order by count(*) desc, 1 asc nulls last limit 200`);
    assert.equal(sqlOf('count_total').sql, `select count(*) as n from (select 1 from ${T} where r.archived_at is null and r."${phys('stage')}" = any($1::text[]) limit 100001) x`);
  });

  test('template SQL refuses identifiers that are not stored physical names and unknown columns', () => {
    assert.throws(() => templateSql({ ...META, table: 'orders; drop' }, byId.get('stage_in')), /identifier/);
    assert.throws(() => templateSql({ ...META, schema: 'Public' }, byId.get('stage_in')), /identifier/);
    const bad = { ...META, columns: META.columns.map((c) => (c.key === 'stage' ? { ...c, physical: 'c_x"; drop' } : c)) };
    assert.throws(() => templateSql(bad, byId.get('stage_in')), /identifier/);
    assert.throws(() => templateSql(META, { id: 'x', kind: 'list', indexed: true, filters: [{ column: 'nope', op: 'eq', value: 1 }] }), /unknown column/);
    assert.throws(() => templateSql(META, { id: 'x', kind: 'list', indexed: true, filters: [{ column: 'amount', op: 'contains', value: '1' }] }), /not allowed/);
  });

  test('template SQL for every scenario is valid Postgres against a generated-shape table', async (t) => {
    const c = await db();
    if (!c) return t.skip('no local database');
    try {
      await c.query('begin');
      await c.query(`create schema "${META.schema}"`);
      const cols = META.columns.map((x) => `"${x.physical}" ${PG_TYPES[x.type]}`).join(', ');
      await c.query(`create table "${META.schema}"."${META.table}" (id uuid primary key, row_no bigint not null, archived_at timestamptz, search_text text, ${cols})`);
      for (const s of SCENARIOS) {
        const q = templateSql(META, resolveScenario(s, refs), s.page === 2 ? { after: { value: s.sort.column === 'due' ? '2024-03-01' : '10', id: refs.firstCustomer } } : {});
        await assert.doesNotReject(c.query(`explain ${q.sql}`, q.parameters), s.id);
      }
    } finally {
      await c.query('rollback');
    }
  });

  test('apiRequest encodes filters and sort with the @wb/types serializers', () => {
    const cols = Object.fromEntries(PERF_COLUMNS.map((c, i) => [c.key, `col-${i}`]));
    const r = apiRequest('tbl', cols, resolveScenario(byId.get('sort_amount_asc_page2'), refs), { after: 'CUR' });
    assert.equal(r.path, '/v1/tables/tbl/rows');
    assert.deepEqual(decodeFilters(r.params.get('filters')), []);
    assert.deepEqual(decodeSort(r.params.get('sort')), { column: 'amount', dir: 'asc' });
    assert.equal(r.params.get('after'), 'CUR');
    assert.equal(r.params.get('limit'), '100');
    const f = apiRequest('tbl', cols, byId.get('facet_stage_amount'));
    assert.equal(f.path, '/v1/tables/tbl/facets/col-8');
    assert.deepEqual(decodeFilters(f.params.get('filters')), byId.get('facet_stage_amount').filters);
    assert.equal(f.params.get('limit'), '200');
    assert.equal(apiRequest('tbl', cols, byId.get('search_w4242')).params.get('search'), 'w4242');
    assert.deepEqual(TARGET_MS, { list: 300, search: 300, count: 300, facet: 500 });
  });
});

describe('[testing] perf report', () => {
  const plan = fxPlan('bitmap-with-seq-on-other.json');
  const seq = fxPlan('seq-under-limit.json');
  const env = { postgres: 'PostgreSQL 17.6', table: 'perf_orders', relname: 't_abc', rows: 1_000_000, sqlSource: 'templates', sqlSourceNote: 'compiler not found', workspace: 'acme' };
  const results = [
    { scenario: { id: 'stage_in', kind: 'list', indexed: true }, plan, seqScans: [], summary: summarize(plan), apiMs: 42.4, sql: 'select 1', parameters: [['s03']] },
    { scenario: { id: 'facet_owner', kind: 'facet', indexed: true }, plan, seqScans: [], summary: summarize(plan), apiMs: 812, sql: 'select 2', parameters: [] },
    { scenario: { id: 'urgent_true', kind: 'list', indexed: false }, plan: seq, seqScans: ['Limit > Seq Scan'], summary: summarize(seq), apiMs: null, sql: 'select 3', parameters: [] },
    { scenario: { id: 'amount_between', kind: 'list', indexed: true }, plan: null, seqScans: [], error: 'canceling statement due to statement timeout', apiMs: null, sql: 'select 4', parameters: [] },
  ];

  test('renders the environment, the summary table with the frozen columns and one collapsed plan per scenario', () => {
    const md = renderReport(env, results);
    assert.match(md, /^# /);
    assert.match(md, /PostgreSQL 17\.6/);
    assert.match(md, /1000000|1,000,000/);
    assert.match(md, /SQL source: templates \(compiler not found\)/);
    assert.ok(md.includes('| Scenario | Indexed | Plan nodes | Index used | DB ms | API median ms | Target | Result |'));
    const row = (id) => md.split('\n').find((l) => l.startsWith(`| ${id} |`));
    assert.match(row('stage_in'), /\| yes \| Limit > Sort > Hash Join > Bitmap Heap Scan > Bitmap Index Scan > Hash > Seq Scan \| t_abc_c_id_idx \| [\d.]+ \| 42\.4 \| 300 ms \| ok \|$/);
    assert.match(row('facet_owner'), /\| 500 ms \| slow \|$/);
    assert.match(row('urgent_true'), /\| no \| .* \| — \| [\d.]+ \| — \| 300 ms \| seq scan \(allowed\) \|$/);
    assert.match(row('amount_between'), /\| error \|$/);
    assert.equal((md.match(/<details>/g) ?? []).length, 4);
    assert.match(md, /<summary>stage_in<\/summary>\n\n```text\n/);
    assert.match(md, /canceling statement due to statement timeout/);
    assert.match(md, /Check: \*\*FAIL\*\*/);
    assert.match(md, /- amount_between: no plan \(canceling statement due to statement timeout\)/);
  });

  test('is deterministic and escapes pipes in cells', () => {
    assert.equal(renderReport(env, results), renderReport(env, results.map((r) => ({ ...r }))));
    const md = renderReport(env, [{ ...results[0], scenario: { id: 'a|b', kind: 'list', indexed: true } }]);
    assert.ok(md.includes('| a\\|b |'));
    assert.match(md, /Check: \*\*PASS\*\*/);
  });
});

describe('[testing] perf-explain CLI', () => {
  test('loadCompiler tries B\'s path first (human decision 2026-09-28), then the 02 path, and falls back with the reason', async () => {
    assert.deepEqual(COMPILER_PATHS, ['apps/server/src/modules/rows/query/compile.ts', 'apps/server/src/modules/query/compile.ts']);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-perf-'));
    try {
      const none = await loadCompiler(root);
      assert.match(none.reason, /modules\/rows\/query\/compile\.ts: not found; .*modules\/query\/compile\.ts: not found/);
      const write = (rel, body) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
      write(COMPILER_PATHS[0], "import { x } from './missing';\nexport const compileListSql = () => x;\n");
      write(COMPILER_PATHS[1], 'export function compileListSql(m: unknown, q: unknown, p: unknown) { return { sql: "select 1", parameters: [] }; }\nexport function compileFacetSql() { return { sql: "select 2", parameters: [] }; }\n');
      const found = await loadCompiler(root);
      assert.equal(found.path, COMPILER_PATHS[1]);
      assert.deepEqual(found.compileListSql(), { sql: 'select 1', parameters: [] });
      const root2 = path.join(root, 'other'); // a fresh path: ESM caches the module above by URL
      fs.mkdirSync(path.join(root2, path.dirname(COMPILER_PATHS[0])), { recursive: true });
      fs.writeFileSync(path.join(root2, COMPILER_PATHS[0]), 'export const other = 1;\n');
      const bad = await loadCompiler(root2);
      assert.match(bad.reason, /rows\/query\/compile\.ts: no compileListSql\/compileFacetSql export/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('parseArgs applies the defaults and reads every flag', () => {
    assert.deepEqual(parseArgs([]), { table: 'perf_orders', workspace: 'acme', out: 'docs/operations/perf/explain-1m.md' });
    assert.deepEqual(parseArgs(['--table', 'perf_x', '--workspace=globex-test', '--out', '/tmp/x.md']), { table: 'perf_x', workspace: 'globex-test', out: '/tmp/x.md' });
    assert.throws(() => parseArgs(['--nope']), /unknown option/);
    assert.throws(() => parseArgs(['--table']), /--table/);
    assert.throws(() => parseArgs(['--table', 'Bad Key']), /--table/);
  });
});
