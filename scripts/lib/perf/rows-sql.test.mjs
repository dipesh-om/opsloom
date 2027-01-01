import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { AddColumnRequestSchema, ColumnTypeEnum } from '@wb/types';
import {
  PERF_COLUMNS,
  PERF_CUSTOMER_COLUMNS,
  PG_TYPES,
  valueExpr,
  rowsInsertSql,
  ident,
  rowsInsertQuery,
  uuidArray,
  parseTriggerConfig,
  buildMeta,
  sequenceName,
} from './rows-sql.mjs';

const WS = 'aaaaaaaa000000000000000000000001';
const TBL = '0192f0a0b1c27d3e8f9a0b1c2d3e4f50';
const hex = (n) => n.toString(16).padStart(32, '0');
const MEMBERS = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333333'];
const TARGETS = Array.from({ length: 1000 }, (_, i) => `00000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`);
const CTX = { members: MEMBERS, targetIds: uuidArray(TARGETS), actor: MEMBERS[0] };
const COLS = PERF_COLUMNS.map((c) => ({ key: c.key, physical: c.key, type: c.type }));
const META = {
  schema: 'data_x',
  table: 'orders',
  columns: COLS,
  searchCfg: { ws: WS, table: TBL, search: COLS.filter((c) => ['text', 'email', 'long_text', 'single_select', 'multi_select'].includes(c.type)).map((c) => c.physical), keys: Object.fromEntries(COLS.map((c) => [c.physical, c.key])) },
};

// Read-only evaluation against the local database; null when DB_URL is unset or unreachable.
let client;
let clientState; // undefined | 'ok' | 'none'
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
async function sqlEval(t, sql, params = []) {
  const c = await db();
  if (!c) { t.skip('no local database'); return null; }
  return (await c.query(sql, params)).rows;
}

describe('[testing] 1M seeder SQL', () => {
  test('PERF_COLUMNS are AddColumnRequests with the frozen keys and types', () => {
    assert.deepEqual(PERF_COLUMNS.map((c) => `${c.key}:${c.type}`), [
      'name:text', 'email:email', 'notes:long_text', 'amount:number', 'price:currency', 'due:date', 'seen_at:datetime',
      'urgent:checkbox', 'stage:single_select', 'tags:multi_select', 'owner:member', 'customer:link', 'doc:file',
    ]);
    // strict parse against the frozen @wb/types schema (the link target id is filled in by the seeder)
    for (const c of [...PERF_COLUMNS, ...PERF_CUSTOMER_COLUMNS]) {
      assert.doesNotThrow(() => AddColumnRequestSchema.parse(c.type === 'link' ? { ...c, linkTableId: 'x' } : c), c.key);
      assert.ok(ColumnTypeEnum.options.includes(c.type));
    }
    const stage = PERF_COLUMNS.find((c) => c.key === 'stage');
    assert.deepEqual(stage.options.choices.map((o) => o.value), Array.from({ length: 20 }, (_, i) => `s${String(i + 1).padStart(2, '0')}`));
    const tags = PERF_COLUMNS.find((c) => c.key === 'tags');
    assert.deepEqual(tags.options.choices.map((o) => o.value), Array.from({ length: 10 }, (_, i) => `t${String(i + 1).padStart(2, '0')}`));
  });

  test('every PERF column type has a value expression', () => {
    for (const c of PERF_COLUMNS) assert.ok(valueExpr(c.type, 'g', CTX).length > 0, c.type);
    assert.equal(valueExpr('file', 'g', CTX), 'null');
    assert.throws(() => valueExpr('status', 'g', CTX), /unsupported column type/);
    assert.throws(() => valueExpr('text', 'g; drop', CTX), /series variable/);
  });

  test('member and link expressions refuse values that are not uuids', () => {
    assert.throws(() => valueExpr('member', 'g', { ...CTX, members: ["x'); drop"] }), /uuid/);
    assert.throws(() => valueExpr('member', 'g', { ...CTX, members: [] }), /members/);
    assert.throws(() => valueExpr('link', 'g', { ...CTX, targetIds: 'select 1' }), /targetIds/);
    assert.throws(() => uuidArray(['nope']), /uuid/);
  });

  test('every value expression evaluates to its column type', async (t) => {
    const cols = PERF_COLUMNS.map((c) => `(${valueExpr(c.type, 'g', CTX)})::${PG_TYPES[c.type]} as ${c.key}`).join(', ');
    const rows = await sqlEval(t, `select ${cols} from generate_series(1, 2000) g`);
    if (!rows) return;
    assert.equal(rows.length, 2000);
    assert.ok(rows.every((r) => r.doc === null));
    assert.ok(rows.every((r) => MEMBERS.includes(r.owner)));
    assert.ok(rows.every((r) => TARGETS.includes(r.customer)));
    assert.equal(rows.filter((r) => r.urgent).length, 200);
    assert.ok(rows.every((r) => /^w\d+ [0-9a-f]{32}$/.test(r.name)));
    assert.ok(rows.every((r) => Number(r.amount) >= 0 && Number(r.amount) < 100000));
    assert.ok(rows.every((r) => Number(r.price) >= 0 && Number(r.price) < 50000));
  });

  test('single_select spreads over 20 choices (≈5% each)', async (t) => {
    const rows = await sqlEval(t, `select ${valueExpr('single_select', 'g', CTX)} v, count(*) from generate_series(1, 20000) g group by 1`);
    if (!rows) return;
    assert.equal(rows.length, 20);
    for (const r of rows) assert.equal(Number(r.count), 1000);
  });

  test('multi_select picks 1–3 distinct choices of t01…t10', async (t) => {
    const rows = await sqlEval(t, `select ${valueExpr('multi_select', 'g', CTX)} v from generate_series(1, 3000) g`);
    if (!rows) return;
    const lens = new Set();
    for (const { v } of rows) {
      lens.add(v.length);
      assert.equal(new Set(v).size, v.length);
      for (const x of v) assert.match(x, /^t(0[1-9]|10)$/);
    }
    assert.deepEqual([...lens].sort(), [1, 2, 3]);
  });

  test('ident accepts stored lower-case names and rejects everything else', () => {
    assert.equal(ident('orders'), '"orders"');
    assert.equal(ident('data_x'), '"data_x"');
    assert.throws(() => ident('Order'), /identifier/);
    assert.throws(() => ident('a"b'), /identifier/);
    assert.throws(() => ident('1abc'), /identifier/);
    assert.throws(() => ident('a'.repeat(64)), /identifier/);
    assert.throws(() => ident(undefined), /identifier/);
  });

  test('rowsInsertSql refuses unsafe identifiers', () => {
    assert.throws(() => rowsInsertSql({ ...META, table: 'orders; drop' }, 1, 10, CTX), /identifier/);
    assert.throws(() => rowsInsertSql({ ...META, schema: 'Public' }, 1, 10, CTX), /identifier/);
    assert.throws(() => rowsInsertSql({ ...META, columns: [{ physical: 'c_x"; drop', type: 'text' }] }, 1, 10, CTX), /identifier/);
  });

  test('rowsInsertSql binds the series bounds as parameters and fills search_text', () => {
    const s = rowsInsertSql(META, 1, 123457, CTX);
    assert.match(s, /generate_series\(\$1::bigint, \$2::bigint\)/);
    assert.match(s, /private\.row_search_text\(/);
    assert.ok(!s.includes('123457'), 'bounds are not inlined');
    assert.match(s, /^insert into "data_x"\."orders" \(row_no, /);
    assert.match(s, /select v\.g, /);
    for (const c of COLS) assert.ok(s.includes(`"${c.physical}"`), c.physical);
    // only the configured search columns reach the search_text record
    assert.match(s, new RegExp(`jsonb_build_object\\('${COLS[0].physical}', v\\."${COLS[0].physical}"`));
    assert.ok(!s.includes(`'${COLS[3].physical}', v.`), 'number column is not in the search record');
    assert.deepEqual(rowsInsertQuery(META, 5, 9, CTX).values, [5, 9]);
    assert.throws(() => rowsInsertSql(META, 10, 1, CTX), /bounds/);
    assert.throws(() => rowsInsertSql({ ...META, searchCfg: { ...META.searchCfg, search: ['nope'] } }, 1, 2, CTX), /search column/);
  });

  test('the trigger config is read from pg_trigger.tgargs and turned into insert metadata', () => {
    const cfg = { ws: WS, table: TBL, search: ['full_name'], keys: { full_name: 'name' } };
    const buf = Buffer.concat([Buffer.from(JSON.stringify(cfg)), Buffer.from([0])]);
    assert.deepEqual(parseTriggerConfig(buf), cfg);
    assert.deepEqual(parseTriggerConfig('\\x' + buf.toString('hex')), cfg);
    assert.throws(() => parseTriggerConfig(Buffer.alloc(0)), /trigger config/);
    const meta = buildMeta({
      schema: 'data_x',
      physicalName: 'orders',
      columns: [{ key: 'name', type: 'text', physical_name: 'full_name' }],
      tgargs: buf,
    });
    assert.deepEqual(meta, { schema: 'data_x', table: 'orders', columns: [{ key: 'name', physical: 'full_name', type: 'text' }], searchCfg: cfg });
    assert.equal(buildMeta({ schema: 'data_x', physicalName: 'data_x.orders', columns: [], tgargs: buf }).table, 'orders');
    assert.throws(() => buildMeta({ schema: 'Bad', physicalName: 'orders', columns: [], tgargs: buf }), /identifier/);
    assert.equal(sequenceName('data_x', '0192f0a0-b1c2-7d3e-8f9a-0b1c2d3e4f50'), `"data_x"."s_${TBL}"`);
  });
});
