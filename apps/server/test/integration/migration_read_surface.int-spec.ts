import { RuleDetailDTOSchema, uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { MigrationService } from '../../src/modules/migration/migration.service';
import { adminSql, adminTx, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, setColumnLevel } from '../support/factories';
import { as, http } from '../support/http';
import { relOf } from '../support/physical';
import { SEED } from '../support/tokens';

// The migration key's read surface: counts, distinct counts, legacy ids and workflows of its own workspace, with the window open, closed or
// never opened; aggregates and ids only, never a row body, a value in an error or audit entry, or a table of another workspace. Tags `[security]`, `[access]`.

jest.setTimeout(120_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const base = (ws: string) => `/v1/workspaces/${ws}/migration`;
const mint = async (ws: string, scopes: string[]): Promise<{ id: string; key: string }> => {
  const r = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'k', scopes });
  if (r.status !== 201) throw new Error(`mint failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; key: string };
};
// the whole body: a code and a message, no details (the table's sources are never listed)
const SOURCE_REQUIRED = { code: 'source_required', message: 'Name the legacy source: this table has no single one' };
const codeOf = (b: { code?: string; error?: { code?: string } }) => b.code ?? b.error?.code;
const reasonOf = (b: { details?: { reason?: string }; error?: { details?: { reason?: string } } }) => b.details?.reason ?? b.error?.details?.reason;

// values no response, error or audit entry may ever carry
const SECRET_TEXT = 'synthetic-secret-7f3a';
const SECRET_MOBILE = '4155550199';

interface Fixture {
  ws: string;
  tableId: string;
  tableKey: string;
  key: { id: string; key: string };
  rowIds: string[];
}

/** A workspace with one table of five rows written through a migration batch (with legacy ids of one source), then the window closed again. */
async function fixture(): Promise<Fixture> {
  const ws = (await makeWorkspace('alice')).id;
  const tableKey = `rs_${uuidv7().slice(-8)}`;
  const tbl = await makeTable(ws, 'alice', tableKey, [
    colReq('text', { key: 'name' }),
    colReq('long_text', { key: 'notes' }),
    colReq('number', { key: 'amount' }),
    colReq('checkbox', { key: 'flag' }),
    colReq('single_select', { key: 'kind' }),
    colReq('phone', { key: 'mobile' }),
    colReq('text', { key: 'code' }),
    colReq('sensitive', { key: 'secret', options: { validator: 'aadhaar' } }),
  ]);
  await setColumnLevel(ws, tbl.id, 'mobile', 'member', 'masked');
  const code = (tbl.columns ?? []).find((c) => c.key === 'code')?.id ?? (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'code'`, [tbl.id]))[0]!.id;
  expect((await as('alice').patch(`/v1/columns/${code}`).send({ mask: { kind: 'full' } })).status).toBe(200);
  const key = await mint(ws, ['migration:write']);
  await as('alice').post(`${base(ws)}/window`).send({ hours: 1 }).expect(201);
  const b = await http().post(`${base(ws)}/batches`).set(bearer(key.key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId: tbl.id, source: 'batch-label' });
  expect(b.status).toBe(201);
  const rowIds = Array.from({ length: 5 }, () => uuidv7());
  const values = [
    { name: SECRET_TEXT, notes: 'long words', amount: 10, flag: true, kind: 'a', mobile: SECRET_MOBILE, code: 'C-1' },
    { name: 'beta', notes: null, amount: 10, flag: false, kind: 'a', mobile: SECRET_MOBILE, code: 'C-2' },
    { name: 'Gamma', notes: null, amount: 20.5, flag: true, kind: 'b', mobile: null, code: null },
    { name: 'gamma', notes: null, amount: null, flag: false, kind: null, mobile: null, code: null },
    { name: null, notes: null, amount: 30, flag: true, kind: 'c', mobile: null, code: null },
  ];
  const w = await http().post(`${base(ws)}/batches/${(b.body as { id: string }).id}/rows`).set(bearer(key.key))
    .send({ rows: rowIds.map((id, i) => ({ id, values: values[i], legacy: { source: 'old-a', id: `L-${i}` } })) });
  expect(w.status).toBe(200);
  await as('alice').delete(`${base(ws)}/window`).expect(200);
  return { ws, tableId: tbl.id, tableKey, key, rowIds };
}

const post = (f: Fixture, route: string, body: unknown, key = f.key.key) => http().post(`${base(f.ws)}/${route}`).set(bearer(key)).send(body as object);
const auditOf = async (ws: string) => adminSql<{ action: string; data: unknown }>(`select action, data from public.audit_log where workspace_id = $1 and action like 'migration.read.%' order by created_at`, [ws]);

describe('[security] [access] migration read surface', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  });

  test('count: all rows, by table id or key, and eq, null and not_null filters, with the window closed', async () => {
    const all = await post(f, 'count', { table: f.tableId });
    expect([all.status, all.body]).toEqual([200, { workspaceId: f.ws, tableId: f.tableId, count: 5 }]);
    expect((await post(f, 'count', { table: f.tableKey })).body).toEqual({ workspaceId: f.ws, tableId: f.tableId, count: 5 });
    const n = async (where: unknown) => {
      const r = await post(f, 'count', { table: f.tableKey, where });
      expect(r.status).toBe(200);
      expect(Object.keys(r.body).sort()).toEqual(['count', 'tableId', 'workspaceId']);
      return (r.body as { count: number }).count;
    };
    expect(await n({ column: 'amount', value: 10 })).toBe(2);
    expect(await n({ column: 'amount', op: 'eq', value: '20.5' })).toBe(1);
    expect(await n({ column: 'flag', value: true })).toBe(3);
    expect(await n({ column: 'kind', value: 'a' })).toBe(2);
    expect(await n({ column: 'name', value: 'GAMMA' })).toBe(2); // text compares as the row filters do: case-insensitively
    expect(await n({ column: 'amount', op: 'null' })).toBe(1);
    expect(await n({ column: 'name', op: 'not_null' })).toBe(4);
    // masked by column access and by a column mask: null and not_null are answered
    expect(await n({ column: 'mobile', op: 'not_null' })).toBe(2);
    expect(await n({ column: 'code', op: 'null' })).toBe(3);
    const nn = await post(f, 'count-not-null', { table: f.tableKey, column: 'mobile' });
    expect([nn.status, nn.body]).toEqual([200, { workspaceId: f.ws, tableId: f.tableId, count: 2 }]);
  });

  test('a sensitive column answers no count at all: null, not_null and count-not-null are refused too (its presence is not revealed)', async () => {
    for (const [route, body] of [
      ['count', { table: f.tableKey, where: { column: 'secret', op: 'null' } }],
      ['count', { table: f.tableKey, where: { column: 'secret', op: 'not_null' } }],
      ['count', { table: f.tableKey, where: { column: 'secret', value: 'x' } }],
      ['count-not-null', { table: f.tableKey, column: 'secret' }],
      ['distinct-count', { table: f.tableKey, column: 'secret' }],
    ] as const) {
      const r = await post(f, route, body);
      expect([route, r.status, codeOf(r.body), reasonOf(r.body)]).toEqual([route, 422, 'invalid_filter', 'column_protected']);
    }
  });

  test('calculated columns refuse eq and distinct (column_computed); one reading a masked column refuses null and not_null too', async () => {
    const tbl = await makeTable(f.ws, 'alice', `rs_c_${uuidv7().slice(-8)}`, [colReq('number', { key: 'amount' }), colReq('phone', { key: 'mobile' })]);
    await setColumnLevel(f.ws, tbl.id, 'mobile', 'member', 'masked');
    const addCalc = async (key: string, type: string, input: string) => {
      const r = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key, label: key, type, calc: { expression: { var: 'src' }, pin: null, inputs: { src: { column: input } }, asOf: null } });
      expect(r.status).toBe(201);
    };
    await addCalc('plain', 'number', 'amount');
    await addCalc('mcopy', 'phone', 'mobile');
    await addCalc('mcopy2', 'phone', 'mcopy'); // through another calculation
    for (const column of ['plain', 'mcopy', 'mcopy2']) {
      for (const [route, body] of [
        ['count', { table: tbl.id, where: { column, value: '1' } }],
        ['distinct-count', { table: tbl.id, column }],
      ] as const) {
        const r = await post(f, route, body);
        expect([column, route, r.status, codeOf(r.body), reasonOf(r.body)]).toEqual([column, route, 422, 'invalid_filter', 'column_computed']);
      }
    }
    for (const column of ['mcopy', 'mcopy2']) {
      for (const [route, body] of [
        ['count', { table: tbl.id, where: { column, op: 'null' } }],
        ['count', { table: tbl.id, where: { column, op: 'not_null' } }],
        ['count-not-null', { table: tbl.id, column }],
      ] as const) {
        const r = await post(f, route, body);
        expect([column, route, r.status, codeOf(r.body), reasonOf(r.body)]).toEqual([column, route, 422, 'invalid_filter', 'column_protected']);
      }
    }
    // a calculation over plain columns answers presence
    expect((await post(f, 'count', { table: tbl.id, where: { column: 'plain', op: 'null' } })).body).toEqual({ workspaceId: f.ws, tableId: tbl.id, count: 0 });
    expect((await post(f, 'count-not-null', { table: tbl.id, column: 'plain' })).body).toEqual({ workspaceId: f.ws, tableId: tbl.id, count: 0 });
  });

  test('a calculated column whose input column is no longer live refuses null and not_null (column_protected), fail closed', async () => {
    const tbl = await makeTable(f.ws, 'alice', `rs_d_${uuidv7().slice(-8)}`, [colReq('number', { key: 'amount' })]);
    const r0 = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'plain', label: 'plain', type: 'number', calc: { expression: { var: 'src' }, pin: null, inputs: { src: { column: 'amount' } }, asOf: null } });
    expect(r0.status).toBe(201);
    expect((await post(f, 'count', { table: tbl.id, where: { column: 'plain', op: 'null' } })).status).toBe(200);
    // the delete route refuses a column a calculation reads (column_in_use), so the state is made directly: the input is no longer live
    const amount = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'amount'`, [tbl.id]))[0]!.id;
    const tomb = `d_${amount.replace(/-/g, '')}`;
    await adminSql(`alter table ${await relOf(adminSql, tbl.id)} rename column amount to ${tomb}`);
    await adminSql(`update public.data_columns set physical_name = $2, hidden = true, deleted_at = now() where id = $1`, [amount, tomb]);
    for (const [route, body, reason] of [
      ['count', { table: tbl.id, where: { column: 'plain', op: 'null' } }, 'column_protected'],
      ['count', { table: tbl.id, where: { column: 'plain', op: 'not_null' } }, 'column_protected'],
      ['count-not-null', { table: tbl.id, column: 'plain' }, 'column_protected'],
      ['count', { table: tbl.id, where: { column: 'plain', value: 1 } }, 'column_computed'],
      ['distinct-count', { table: tbl.id, column: 'plain' }, 'column_computed'],
    ] as const) {
      const r = await post(f, route, body);
      expect([route, r.status, codeOf(r.body), reasonOf(r.body)]).toEqual([route, 422, 'invalid_filter', reason]);
    }
  });

  test('the column access of another table of the workspace does not change a read: only the read table\'s own masked columns count', async () => {
    const plain = await makeTable(f.ws, 'alice', `rs_p_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })]);
    const masked = await makeTable(f.ws, 'alice', `rs_m_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })]);
    for (const tbl of [plain, masked]) await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'x' } }).expect(201);
    // the same column key, masked on the other table only
    await setColumnLevel(f.ws, masked.id, 'name', 'member', 'masked');
    expect((await post(f, 'count', { table: plain.id, where: { column: 'name', value: 'x' } })).body).toEqual({ workspaceId: f.ws, tableId: plain.id, count: 1 });
    expect((await post(f, 'distinct-count', { table: plain.id, column: 'name' })).body).toEqual({ workspaceId: f.ws, tableId: plain.id, count: 1 });
    // the masked table itself still refuses
    for (const [route, body] of [
      ['count', { table: masked.id, where: { column: 'name', value: 'x' } }],
      ['distinct-count', { table: masked.id, column: 'name' }],
    ] as const) {
      const r = await post(f, route, body);
      expect([route, r.status, codeOf(r.body), reasonOf(r.body)]).toEqual([route, 422, 'invalid_filter', 'column_protected']);
    }
  });

  test('a calculated column whose reads are auto-bound (rule inputs named like columns) and reach a masked column: eq and distinct column_computed, null counts column_protected', async () => {
    const created = await as('alice').post(`/v1/workspaces/${f.ws}/rules`).send({ key: 'rs_diff_pc', name: 'rs_diff_pc', kind: 'expression' });
    expect(created.status).toBe(201);
    const ruleId = RuleDetailDTOSchema.parse(created.body).rule.id;
    await as('alice').put(`/v1/workspaces/${f.ws}/rules/${ruleId}/draft`).send({
      inputs: { price: { type: 'number', required: true }, cost: { type: 'number', required: true } },
      params: {},
      body: { '-': [{ var: 'price' }, { var: 'cost' }] },
      output: { type: 'number' },
      tests: [{ name: 'd', input: { price: 3, cost: 1 }, expect: 2 }],
    }).expect(200);
    expect((await as('alice').post(`/v1/workspaces/${f.ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
    const tbl = await makeTable(f.ws, 'alice', `rs_ab_${uuidv7().slice(-8)}`, [colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'auto' })]);
    const autoId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'auto'`, [tbl.id]))[0]!.id;
    // no explicit input: price and cost are bound by name
    expect((await as('alice').patch(`/v1/columns/${autoId}`).send({ calc: { rule: 'rs_diff_pc', pin: null, inputs: {}, asOf: null } })).status).toBe(200);
    // over unmasked inputs the null counts are answered
    expect((await post(f, 'count', { table: tbl.id, where: { column: 'auto', op: 'null' } })).status).toBe(200);
    await setColumnLevel(f.ws, tbl.id, 'cost', 'member', 'masked');
    for (const [route, body, reason] of [
      ['count', { table: tbl.id, where: { column: 'auto', value: 1 } }, 'column_computed'],
      ['distinct-count', { table: tbl.id, column: 'auto' }, 'column_computed'],
      ['count', { table: tbl.id, where: { column: 'auto', op: 'null' } }, 'column_protected'],
      ['count', { table: tbl.id, where: { column: 'auto', op: 'not_null' } }, 'column_protected'],
      ['count-not-null', { table: tbl.id, column: 'auto' }, 'column_protected'],
    ] as const) {
      const r = await post(f, route, body);
      expect([route, r.status, codeOf(r.body), reasonOf(r.body)]).toEqual([route, 422, 'invalid_filter', reason]);
    }
  });

  test('archived rows are counted; distinct-count on text is case-sensitive while eq is not', async () => {
    const tbl = await makeTable(f.ws, 'alice', `rs_a_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })]);
    const ids: string[] = [];
    for (const name of ['A', 'a', 'b', null]) ids.push((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name } }).expect(201)).body.id as string);
    expect((await as('alice').post(`/v1/tables/${tbl.id}/rows/archive`).send({ rowIds: [ids[2]] })).status).toBeLessThan(300);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from ${await relOf(adminSql, tbl.id)} where archived_at is not null`))[0]!.n).toBe(1);
    const c = async (route: string, body: object) => (await post(f, route, { table: tbl.id, ...body })).body as { count: number };
    expect((await c('count', {})).count).toBe(4);
    expect((await c('count-not-null', { column: 'name' })).count).toBe(3);
    expect((await c('count', { where: { column: 'name', value: 'b' } })).count).toBe(1);
    expect((await c('distinct-count', { column: 'name' })).count).toBe(3);
    expect((await c('count', { where: { column: 'name', value: 'a' } })).count).toBe(2);
  });

  test('every read runs under the statement timeout (15 s by default): a read blocked past it is refused', async () => {
    const svc = t.app.get(MigrationService);
    expect(svc.readStatementTimeout).toBe('15000ms');
    svc.readStatementTimeout = '300ms';
    try {
      const rel = await relOf(adminSql, f.tableId);
      let blocked: { status: number; body: unknown } | undefined;
      await adminTx(async (q) => {
        await q(`lock table ${rel} in access exclusive mode`);
        const started = Date.now();
        const r = await post(f, 'count', { table: f.tableId });
        blocked = { status: r.status, body: r.body };
        expect(Date.now() - started).toBeLessThan(10_000);
      });
      expect([blocked!.status, blocked!.body]).toEqual([422, { code: 'statement_timeout', message: 'The query took too long' }]);
      expect(JSON.stringify(blocked!.body)).not.toContain(SECRET_TEXT);
    } finally {
      svc.readStatementTimeout = '15000ms';
    }
    expect((await post(f, 'count', { table: f.tableId })).body).toEqual({ workspaceId: f.ws, tableId: f.tableId, count: 5 });
  });

  test('distinct-count: the distinct non-null values of a column', async () => {
    const r = await post(f, 'distinct-count', { table: f.tableId, column: 'kind' });
    expect([r.status, r.body]).toEqual([200, { workspaceId: f.ws, tableId: f.tableId, count: 3 }]);
    expect((await post(f, 'distinct-count', { table: f.tableKey, column: 'amount' })).body).toEqual({ workspaceId: f.ws, tableId: f.tableId, count: 3 });
  });

  test('a protected column refuses eq and distinct; a free-text column refuses eq; a value of the wrong type is refused; none repeats the value', async () => {
    for (const [route, body, reason] of [
      ['count', { table: f.tableKey, where: { column: 'mobile', value: SECRET_MOBILE } }, 'column_protected'],
      ['count', { table: f.tableKey, where: { column: 'code', value: 'C-1' } }, 'column_protected'],
      ['distinct-count', { table: f.tableKey, column: 'mobile' }, 'column_protected'],
      ['distinct-count', { table: f.tableKey, column: 'code' }, 'column_protected'],
      ['count', { table: f.tableKey, where: { column: 'notes', value: SECRET_TEXT } }, 'eq_not_supported'],
      ['count', { table: f.tableKey, where: { column: 'amount', value: SECRET_TEXT } }, 'value_type'],
      ['count', { table: f.tableKey, where: { column: 'flag', value: SECRET_TEXT } }, 'value_type'],
    ] as const) {
      const r = await post(f, route, body);
      expect([route, r.status, codeOf(r.body), reasonOf(r.body)]).toEqual([route, 422, 'invalid_filter', reason]);
      expect(JSON.stringify(r.body)).not.toContain(SECRET_MOBILE);
      expect(JSON.stringify(r.body)).not.toContain(SECRET_TEXT);
    }
    // a value over 200 characters is refused by the request shape, without repeating it
    const long = `${SECRET_TEXT}${'x'.repeat(200)}`;
    const r = await post(f, 'count', { table: f.tableKey, where: { column: 'name', value: long } });
    expect([r.status, codeOf(r.body)]).toEqual([422, 'validation_failed']);
    expect(JSON.stringify(r.body)).not.toContain(SECRET_TEXT);
  });

  test('unknown table: 404; unknown column: 422 unknown_column; injection strings name nothing and run nothing', async () => {
    const before = (await adminSql<{ n: number }>(`select count(*)::int n from ${await relOf(adminSql, f.tableId)}`))[0]!.n;
    for (const table of ['x"; DROP TABLE y; --', "a' OR '1'='1", 'no_such_table', uuidv7()]) {
      const r = await post(f, 'count', { table });
      expect([table, r.status, codeOf(r.body)]).toEqual([table, 404, 'not_found']);
      expect(JSON.stringify(r.body)).not.toContain(table);
    }
    for (const column of ['x"; DROP TABLE y; --', "a' OR '1'='1", 'no_such_column', 'id', 'Name']) {
      for (const [route, body] of [
        ['count', { table: f.tableKey, where: { column, op: 'not_null' } }],
        ['count-not-null', { table: f.tableKey, column }],
        ['distinct-count', { table: f.tableKey, column }],
      ] as const) {
        const r = await post(f, route, body);
        expect([column, route, r.status, codeOf(r.body)]).toEqual([column, route, 422, 'unknown_column']);
        expect(JSON.stringify(r.body)).not.toContain(column);
      }
    }
    expect((await adminSql<{ n: number }>(`select count(*)::int n from ${await relOf(adminSql, f.tableId)}`))[0]!.n).toBe(before);
  });

  test('legacy-ids: the row each imported id became, the missing ones, duplicates once; 5000 ids answered, 5001 refused', async () => {
    const r = await post(f, 'legacy-ids', { table: f.tableKey, source: 'old-a', ids: ['L-0', 'L-3', 'L-0', 'NOPE', 'L-9'] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ map: { 'L-0': f.rowIds[0], 'L-3': f.rowIds[3] }, missing: ['NOPE', 'L-9'] });
    // another source of the same ids knows nothing
    expect((await post(f, 'legacy-ids', { table: f.tableId, source: 'old-b', ids: ['L-0'] })).body).toEqual({ map: {}, missing: ['L-0'] });
    const many = Array.from({ length: 5000 }, (_, i) => `L-${i}`);
    const ok = await post(f, 'legacy-ids', { table: f.tableId, source: 'old-a', ids: many });
    expect(ok.status).toBe(200);
    expect(Object.keys((ok.body as { map: object }).map)).toHaveLength(5);
    expect((ok.body as { missing: string[] }).missing).toHaveLength(4995);
    const over = await post(f, 'legacy-ids', { table: f.tableId, source: 'old-a', ids: [...many, 'L-x'] });
    expect([over.status, codeOf(over.body)]).toEqual([422, 'validation_failed']);
  });

  test('legacy-ids without source: the table\'s one legacy source; none or several answer 400 source_required without naming them', async () => {
    const one = await post(f, 'legacy-ids', { table: f.tableKey, ids: ['L-1'] });
    expect([one.status, one.body]).toEqual([200, { map: { 'L-1': f.rowIds[1] }, missing: [] }]);
    // a table with no legacy ids
    const empty = await makeTable(f.ws, 'alice', `rs_e_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })]);
    const none = await post(f, 'legacy-ids', { table: empty.id, ids: ['L-1'] });
    expect([none.status, none.body]).toEqual([400, SOURCE_REQUIRED]);
    // a second source on the fixture's table, with the same legacy id as the first
    const zRow = uuidv7();
    await adminSql(`insert into public.migration_legacy_ids (workspace_id, table_id, legacy_source, legacy_id, row_id, batch_id) select workspace_id, table_id, 'old-z', 'L-1', $2, batch_id from public.migration_legacy_ids where table_id = $1 and legacy_id = 'L-4' and legacy_source = 'old-a'`, [f.tableId, zRow]);
    const several = await post(f, 'legacy-ids', { table: f.tableId, ids: ['L-1'] });
    expect([several.status, several.body]).toEqual([400, SOURCE_REQUIRED]);
    expect(JSON.stringify(several.body)).not.toContain('old-a');
    expect(JSON.stringify(several.body)).not.toContain('old-z');
    // a source named explicitly answers that source's mappings only
    expect((await post(f, 'legacy-ids', { table: f.tableId, source: 'old-z', ids: ['L-1', 'L-2'] })).body).toEqual({ map: { 'L-1': zRow }, missing: ['L-2'] });
    expect((await post(f, 'legacy-ids', { table: f.tableId, source: 'old-a', ids: ['L-1'] })).body).toEqual({ map: { 'L-1': f.rowIds[1] }, missing: [] });
    await adminSql(`delete from public.migration_legacy_ids where table_id = $1 and legacy_source = 'old-z'`, [f.tableId]);
  });

  test('workflows: id, key and the key of the table each is attached to', async () => {
    const statusCol = await makeTable(f.ws, 'alice', `rs_w_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })]);
    await as('alice').post(`/v1/tables/${statusCol.id}/columns`).send({ key: 'state', label: 'State', type: 'status' });
    const bound = await makeWorkflowFixture(f.ws, { status: 'draft', transitions: [], bindTo: { tableId: statusCol.id, statusColumnKey: 'state' } });
    const free = await makeWorkflowFixture(f.ws, { status: 'draft', transitions: [] });
    const r = await http().get(`${base(f.ws)}/workflows`).set(bearer(f.key.key));
    expect(r.status).toBe(200);
    const items = (r.body as { items: { id: string; key: string; family: string | null }[] }).items;
    const keys = await adminSql<{ id: string; key: string }>(`select id, key from public.workflows where workspace_id = $1`, [f.ws]);
    expect(items.map((i) => i.id).sort()).toEqual(keys.map((k) => k.id).sort());
    for (const i of items) expect(Object.keys(i).sort()).toEqual(['family', 'id', 'key']);
    const bindOk = (await adminSql<{ n: number }>(`select count(*)::int n from public.table_workflows where workflow_id = $1`, [bound.id]))[0]!.n;
    expect(items.find((i) => i.id === bound.id)?.family).toBe(bindOk === 1 ? statusCol.key : null);
    expect(items.find((i) => i.id === free.id)?.family).toBeNull();
  });

  test('no response carries a row body, and the audit records route, table, column and counts only', async () => {
    const responses = [
      await post(f, 'count', { table: f.tableKey }),
      await post(f, 'count', { table: f.tableKey, where: { column: 'name', value: SECRET_TEXT } }),
      await post(f, 'distinct-count', { table: f.tableKey, column: 'name' }),
      await post(f, 'legacy-ids', { table: f.tableKey, source: 'old-a', ids: ['L-0', 'L-1'] }),
      await http().get(`${base(f.ws)}/workflows`).set(bearer(f.key.key)),
    ];
    for (const r of responses) {
      expect(r.status).toBe(200);
      const s = JSON.stringify(r.body);
      for (const v of [SECRET_TEXT, SECRET_MOBILE, 'long words', 'beta', 'C-1']) expect(s).not.toContain(v);
    }
    const audit = await auditOf(f.ws);
    const actions = new Set(audit.map((a) => a.action));
    for (const a of ['migration.read.count', 'migration.read.count_not_null', 'migration.read.distinct_count', 'migration.read.legacy_ids', 'migration.read.workflows']) expect(actions).toContain(a);
    const text = JSON.stringify(audit);
    for (const v of [SECRET_TEXT, SECRET_MOBILE, 'L-0', 'L-1', 'NOPE', 'C-1']) expect(text).not.toContain(v);
    const eq = audit.filter((a) => a.action === 'migration.read.count' && (a.data as { column?: string }).column === 'name' && (a.data as { op?: string }).op === 'eq').at(-1)!.data as Record<string, unknown>;
    expect(eq).toMatchObject({ route: 'count', tableId: f.tableId, column: 'name', op: 'eq', count: 1, apiKeyId: f.key.id });
    const legacy = audit.filter((a) => a.action === 'migration.read.legacy_ids').at(-1)!.data as Record<string, unknown>;
    expect(legacy).toMatchObject({ tableId: f.tableId, asked: 2, found: 2, missing: 0 });
  });

  test('a table of another workspace is not readable by id or by key', async () => {
    const other = await fixture();
    for (const table of [other.tableId, other.tableKey]) {
      const r = await post(f, 'count', { table });
      expect([r.status, codeOf(r.body)]).toEqual([404, 'not_found']);
      expect((await post(f, 'legacy-ids', { table, source: 'old-a', ids: ['L-0'] })).status).toBe(404);
    }
  });

  test('a key of another workspace, another scope, a session, no credential, a revoked or expired key are refused', async () => {
    const other = await fixture();
    const crossed = await http().post(`${base(f.ws)}/count`).set(bearer(other.key.key)).send({ table: f.tableId });
    expect([crossed.status, crossed.body]).toEqual([403, { code: 'forbidden', message: 'This API key cannot act in that workspace' }]);
    expect(JSON.stringify(crossed.body)).not.toContain(f.tableId);
    const reader = await mint(f.ws, ['config:read']);
    expect((await post(f, 'count', { table: f.tableId }, reader.key)).status).toBe(403);
    expect((await http().get(`${base(f.ws)}/workflows`).set(bearer(reader.key))).status).toBe(403);
    expect((await as('alice').post(`${base(f.ws)}/count`).send({ table: f.tableId })).status).toBe(403);
    expect((await http().post(`${base(f.ws)}/count`).send({ table: f.tableId })).status).toBe(401);
    // the workspace has one migration key at a time: expire it, revoke it, then mint and revoke another
    const g = await fixture();
    expect((await post(g, 'count', { table: g.tableId })).status).toBe(200);
    await adminTx(async (q) => {
      await q(`set local session_replication_role = replica`);
      await q(`update public.api_keys set created_at = now() - interval '10 days', expires_at = now() - interval '1 day' where id = $1`, [g.key.id]);
    });
    const expired = await post(g, 'count', { table: g.tableId });
    // expired in the database: the read gate's live check of the key row answers 403 (not the 401 of a revoked key)
    expect([expired.status, expired.body]).toEqual([403, { code: 'forbidden', message: 'The migration key is no longer valid' }]);
    const k2 = await mint(g.ws, ['migration:write']);
    expect((await post(g, 'count', { table: g.tableId }, k2.key)).status).toBe(200);
    await as('alice').post(`/v1/workspaces/${g.ws}/api-keys/${k2.id}/revoke`).send({ reason: 'test' }).expect(200);
    for (const [route, body] of [['count', { table: g.tableId }], ['distinct-count', { table: g.tableId, column: 'kind' }], ['legacy-ids', { table: g.tableId, ids: ['L-0'] }]] as const) {
      expect((await post(g, route, body, k2.key)).status).toBe(401);
    }
    expect((await http().get(`${base(g.ws)}/workflows`).set(bearer(k2.key))).status).toBe(401);
  });

  test('when the key\'s minter is no longer an active owner the reads are refused as the write routes are; reinstated, they answer again', async () => {
    const ws = (await makeWorkspace('alice', { dave: 'admin' })).id;
    const tbl = await makeTable(ws, 'alice', `rs_o_${uuidv7().slice(-8)}`, [colReq('number', { key: 'amount' })]);
    const key = await mint(ws, ['migration:write']);
    const g = { ws, tableId: tbl.id, tableKey: tbl.key, key, rowIds: [] };
    const reads = async () => [
      await post(g, 'count', { table: tbl.id }),
      await post(g, 'legacy-ids', { table: tbl.id, source: 's', ids: ['a'] }),
    ];
    const member = (user: 'alice' | 'dave', role: string, status = 'active') =>
      adminSql(`update public.workspace_members set role = $3, status = $4 where workspace_id = $1 and user_id = $2`, [ws, SEED.users[user], role, status]);
    const refusedAsWrites = async () => {
      // the write route, under a window opened by the current owner (dave), gives this body
      expect((await as('dave').post(`${base(ws)}/window`).send({ hours: 1 })).status).toBe(201);
      const w = await http().post(`${base(ws)}/batches`).set(bearer(key.key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId: tbl.id, source: 's' });
      const NO_KEY = { code: 'forbidden', message: 'The migration key is no longer valid' };
      expect([w.status, w.body]).toEqual([403, NO_KEY]);
      for (const r of await reads()) expect([r.status, r.body]).toEqual([403, NO_KEY]);
      expect((await as('dave').delete(`${base(ws)}/window`)).status).toBe(200);
    };
    for (const r of await reads()) expect(r.status).toBe(200);
    // demoted: ownership moves to dave
    await member('alice', 'admin');
    await member('dave', 'owner');
    await refusedAsWrites();
    // reinstated
    await member('dave', 'admin');
    await member('alice', 'owner');
    for (const r of await reads()) expect(r.status).toBe(200);
    // suspended (no longer an active owner): the reads are refused the same way (no write route can run here: the window needs an active owner)
    await member('alice', 'owner', 'suspended');
    for (const r of await reads()) expect([r.status, r.body]).toEqual([403, { code: 'forbidden', message: 'The migration key is no longer valid' }]);
    await member('alice', 'owner');
    for (const r of await reads()) expect(r.status).toBe(200);
  });

  test('a workspace whose window was never opened answers the reads too; current-deployment keeps needing the window', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const tbl = await makeTable(ws, 'alice', `rs_n_${uuidv7().slice(-8)}`, [colReq('number', { key: 'amount' })]);
    const key = await mint(ws, ['migration:write']);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.migration_windows where workspace_id = $1`, [ws]))[0]!.n).toBe(0);
    const g = { ws, tableId: tbl.id, tableKey: tbl.key, key, rowIds: [] };
    expect((await post(g, 'count', { table: tbl.id })).body).toEqual({ workspaceId: ws, tableId: tbl.id, count: 0 });
    expect((await post(g, 'count-not-null', { table: tbl.id, column: 'amount' })).body).toEqual({ workspaceId: ws, tableId: tbl.id, count: 0 });
    expect((await post(g, 'distinct-count', { table: tbl.id, column: 'amount' })).body).toEqual({ workspaceId: ws, tableId: tbl.id, count: 0 });
    expect((await post(g, 'legacy-ids', { table: tbl.id, source: 's', ids: ['a'] })).body).toEqual({ map: {}, missing: ['a'] });
    expect((await http().get(`${base(ws)}/workflows`).set(bearer(key.key))).body).toEqual({ items: [] });
    expect((await http().get(`${base(ws)}/current-deployment`).set(bearer(key.key))).status).toBe(403);
  });
});
