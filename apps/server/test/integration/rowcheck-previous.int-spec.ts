import { DbService } from '../../src/db/db.service';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { FakeRowAccess } from '../support/fake-access';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';

// PLAT-ROWCHECK-PREVIOUS: a row check that reads the previous value of a column ({ previous: key }). Not covered here, because each
// ends in the same RowWriter.write as the grid edit below: the form submit, the Inflow update by upsert key, a workflow effect, the
// restore of a table with calculated columns.

const SYSTEM = { kind: 'system' as const, userId: null, roles: [], attributes: {} };
type Issue = { kind: string; key: string; code: string; severity?: string; at: string; columns?: string[] };
type Row = { id: string; version: number; values: Record<string, unknown>; ruleIssues: Issue[] };
type Table = { id: string; columns: { key: string; id: string }[] };
// "an amount change needs a remark": passes when the amount is the same as before, or a remark is there. An insert counts as a change
// (previous is empty), so a new row needs a remark too.
const CHANGE = { or: [{ '==': [{ var: 'was' }, { var: 'amount' }] }, { '!': [{ '!': [{ var: 'remark' }] }] }] };
// the idiom that skips inserts and a first fill
const CHANGE_AFTER_FIRST = { or: [{ '!': [{ var: 'was' }] }, ...CHANGE.or] };
const check = (severity: 'block' | 'warn', over: object = {}) => ({
  key: 'amount_needs_remark',
  label: 'An amount change needs a remark',
  expression: CHANGE,
  inputs: { was: { previous: 'amount' }, amount: { column: 'amount' }, remark: { column: 'remark' } },
  severity,
  message: 'Say why the amount changed',
  columns: ['remark'],
  ...over,
});
const keys = (r: { ruleIssues?: { key: string }[] }): string[] => (r.ruleIssues ?? []).map((i) => i.key);
const dbg = (r: { status: number; body: unknown }) => ({ status: r.status, body: r.status < 300 ? null : r.body });

describe('[rules] row checks that read the previous values', () => {
  let t: TestApp;
  let ws: string;
  const tenant = () => ({ workspaceId: ws, actor: SYSTEM, requestId: 'r' });
  const setChecks = (table: Table, checks: object[]) => as('alice').patch(`/v1/tables/${table.id}`).send({ checks });
  const create = (table: Table, values: object) => as('alice').post(`/v1/tables/${table.id}/rows`).send({ values });
  const patch = (table: Table, row: { id: string; version: number }, values: object) => as('alice').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values, expectedVersion: row.version });
  const get = async (table: Table, id: string): Promise<Row> => ((await as('alice').get(`/v1/tables/${table.id}/rows/${id}`)).body as { row: Row }).row;
  const metaOf = (table: Table) => t.app.get(DbService).withTenant(tenant(), (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
  const recompute = async (table: Table, rowId: string) => {
    const meta = await metaOf(table);
    return t.app.get(DbService).withTenant(tenant(), (tx) => t.app.get(RowWriter).write(tx, meta, rowId, {}, 'recompute', SYSTEM, { calc: 'all' }));
  };
  const fixture = async (name: string, checks: object[]): Promise<Table> => {
    const table = await makeTable(ws, 'alice', name, [colReq('number', { key: 'amount' }), colReq('text', { key: 'remark' }), colReq('text', { key: 'note' })]);
    expect(dbg(await setChecks(table, checks))).toEqual({ status: 200, body: null });
    return table;
  };
  // a row with an amount and NO remark: insert with a remark, then clear the remark (the amount is not touched, so the check is skipped)
  const bare = async (table: Table, amount: number): Promise<Row> => {
    const r = (await create(table, { amount, remark: 'opening' })).body as Row;
    const c = await patch(table, r, { remark: null });
    expect(dbg(c)).toEqual({ status: 200, body: null });
    return c.body as Row;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('block check, first idiom', () => {
    test('an insert without a remark is refused (an insert counts as a change); clearing the remark alone passes (the check is skipped); a changed amount without a remark is refused and nothing is stored; with a remark it passes', async () => {
      const table = await fixture('prev_block', [check('block')]);
      const refused = await create(table, { amount: 10 });
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject({ code: 'invalid_values', details: { errors: { remark: 'Say why the amount changed' } } });
      const row = await bare(table, 10);
      const bad = await patch(table, row, { amount: 20 });
      expect(bad.status).toBe(422);
      expect(bad.body).toMatchObject({ code: 'invalid_values', details: { errors: { remark: 'Say why the amount changed' } } });
      expect((await get(table, row.id)).values.amount).toBe(10);
      expect((await patch(table, row, { note: 'x' })).status).toBe(200); // the amount is not in the write: skipped
      const again = await get(table, row.id);
      expect((await patch(table, again, { amount: 10 })).status).toBe(200); // the same amount is no change
      expect((await patch(table, again, { amount: 20, remark: 'why' })).status).toBe(200);
    });

    test('a bulk edit goes through the same check: both rows fail without a remark and nothing is kept; with a remark both update', async () => {
      const table = await fixture('prev_bulk', [check('block')]);
      const a = await bare(table, 1);
      const b = await bare(table, 2);
      const r = await as('alice').patch(`/v1/tables/${table.id}/rows`).send({ rowIds: [a.id, b.id], values: { amount: 99 } });
      expect(r.status).toBe(200);
      expect((r.body as { failed: unknown[] }).failed).toHaveLength(2);
      expect((await get(table, a.id)).values.amount).toBe(1);
      const ok = await as('alice').patch(`/v1/tables/${table.id}/rows`).send({ rowIds: [a.id, b.id], values: { amount: 99, remark: 'bulk' } });
      expect((ok.body as { updated: unknown[] }).updated).toHaveLength(2);
    });

    test('two writes in one transaction: the second sees the value the first left as its previous value', async () => {
      const table = await fixture('prev_two', [check('block')]);
      const row = (await create(table, { amount: 10, remark: 'opening' })).body as Row;
      const meta = await metaOf(table);
      const writer = t.app.get(RowWriter);
      await t.app.get(DbService).withTenant(tenant(), async (tx) => {
        await writer.write(tx, meta, row.id, { amount: 20, remark: 'first' }, 'api', SYSTEM, {});
        await writer.write(tx, meta, row.id, { remark: null }, 'api', SYSTEM, {}); // the amount is not in the write: skipped
        // the previous of this write is 20 (what the first one stored), so 20 -> 30 with no remark is refused
        await expect(writer.write(tx, meta, row.id, { amount: 30 }, 'api', SYSTEM, {})).rejects.toMatchObject({ code: 'invalid_values' });
        // the refusal is thrown inside the savepoint of the write, so the earlier writes of this transaction still stand
      });
      const stored = await get(table, row.id);
      expect(stored.values.amount).toBe(20);
      expect(stored.values.remark).toBeNull();
    });

    test('a recompute does not evaluate the check: a stored amount that differs from the one before does not fail it', async () => {
      const table = await fixture('prev_rec_block', [check('block')]);
      const row = await bare(table, 10);
      await adminSql(`update ${await relOf(adminSql, table.id)} set ${await columnPhysicalOf(adminSql, table.columns.find((c) => c.key === 'amount')!.id)} = 77 where id = $1`, [row.id]);
      const out = await recompute(table, row.id);
      expect(keys(out)).toEqual([]);
    });
  });

  describe('warn check, first idiom', () => {
    test('a change without a remark saves with the issue; the issue survives an unrelated edit with the same time; a remark later keeps it; the next change of the amount with a remark clears it', async () => {
      const table = await fixture('prev_warn', [check('warn')]);
      const row = await bare(table, 10);
      const flagged = (await patch(table, row, { amount: 20 })).body as Row;
      expect(keys(flagged)).toEqual(['amount_needs_remark']);
      const later = (await patch(table, flagged, { note: 'unrelated' })).body as Row;
      expect(keys(later)).toEqual(['amount_needs_remark']);
      expect(later.ruleIssues[0]!.at).toBe(flagged.ruleIssues[0]!.at); // kept as stored, not found again
      const withRemark = (await patch(table, later, { remark: 'explained' })).body as Row;
      expect(keys(withRemark)).toEqual(['amount_needs_remark']); // by design: the amount did not change
      const cleared = (await patch(table, withRemark, { amount: 25 })).body as Row;
      expect(keys(cleared)).toEqual([]);
    });

    test('a recompute keeps the stored issue byte for byte', async () => {
      const table = await fixture('prev_rec_warn', [check('warn')]);
      const row = await bare(table, 10);
      const flagged = (await patch(table, row, { amount: 20 })).body as Row;
      expect(keys(flagged)).toEqual(['amount_needs_remark']);
      const out = await recompute(table, row.id);
      expect(out.ruleIssues).toEqual(flagged.ruleIssues);
    });
  });

  describe('second idiom: skip inserts and a first fill', () => {
    test('an insert and a first fill pass; a later change of the amount without a remark is refused', async () => {
      const table = await fixture('prev_skip', [check('block', { expression: CHANGE_AFTER_FIRST })]);
      const row = (await create(table, { note: 'empty' })).body as Row;
      expect((await create(table, { amount: 10 })).status).toBe(201);
      const filled = await patch(table, row, { amount: 5 });
      expect(dbg(filled)).toEqual({ status: 200, body: null });
      expect((await patch(table, filled.body as Row, { amount: 6 })).status).toBe(422);
    });
  });

  describe('a calculated column', () => {
    test('a check can read the previous value of a calculated column, a calculated column cannot read previous', async () => {
      const table = await makeTable(ws, 'alice', 'prev_calc', [colReq('number', { key: 'amount' }), colReq('number', { key: 'total' }), colReq('text', { key: 'remark' })]);
      const totalId = table.columns.find((c) => c.key === 'total')!.id;
      const spec = (inputs: object) => ({ expression: { '+': [{ var: 'av' }, 1] }, pin: null, inputs, asOf: null });
      const bad = await as('alice').patch(`/v1/columns/${totalId}`).send({ calc: spec({ av: { previous: 'amount' } }) });
      expect(bad.status).toBe(422);
      const ok = await as('alice').patch(`/v1/columns/${totalId}`).send({ calc: spec({ av: { column: 'amount' } }) });
      expect(dbg(ok)).toEqual({ status: 200, body: null });
      const r = await setChecks(table, [check('block', { inputs: { was: { previous: 'total' }, amount: { column: 'total' }, remark: { column: 'remark' } } })]);
      expect(dbg(r)).toEqual({ status: 200, body: null });
      const created = await create(table, { amount: 1, remark: 'first' }); // total 2
      expect(dbg(created)).toEqual({ status: 201, body: null });
      const row = await patch(table, created.body as Row, { remark: null }); // total unchanged: skipped
      expect(dbg(row)).toEqual({ status: 200, body: null });
      expect((await patch(table, row.body as Row, { amount: 5 })).status).toBe(422); // total 2 -> 6, no remark
      expect((await patch(table, row.body as Row, { amount: 5, remark: 'changed' })).status).toBe(200);
    });

    test('a recompute in which a calculated column read through previous moves still does not evaluate the check, and keeps the issue stored', async () => {
      const table = await makeTable(ws, 'alice', 'prev_calc_rec', [colReq('number', { key: 'base' }), colReq('number', { key: 'total' }), colReq('text', { key: 'remark' })]);
      const totalId = table.columns.find((c) => c.key === 'total')!.id;
      const set = await as('alice').patch(`/v1/columns/${totalId}`).send({ calc: { expression: { '+': [{ var: 'av' }, 1] }, pin: null, inputs: { av: { column: 'base' } }, asOf: null } });
      expect(dbg(set)).toEqual({ status: 200, body: null });
      const onTotal = (severity: 'block' | 'warn', key: string) => ({
        key,
        label: key,
        expression: { or: [{ '==': [{ var: 'was' }, { var: 'now' }] }, { '!': [{ '!': [{ var: 'remark' }] }] }] },
        inputs: { was: { previous: 'total' }, now: { column: 'total' }, remark: { column: 'remark' } },
        severity,
        message: 'Say why the total changed',
        columns: ['remark'],
      });
      expect(dbg(await setChecks(table, [onTotal('block', 'total_needs_remark')]))).toEqual({ status: 200, body: null });
      const created = (await create(table, { base: 1, remark: 'x' })).body as Row; // total 2
      const row = (await patch(table, created, { remark: null })).body as Row;
      // the stored base moves behind the writer's back, so the recompute moves the total 2 -> 8; had the check run, no remark would fail it
      await adminSql(`update ${await relOf(adminSql, table.id)} set ${await columnPhysicalOf(adminSql, table.columns.find((c) => c.key === 'base')!.id)} = 7 where id = $1`, [row.id]);
      const out = await recompute(table, row.id);
      expect(keys(out)).toEqual([]);
      expect((await get(table, row.id)).values.total).toBe(8);

      // a stored warn issue of the same check is kept as it is stored, whatever the recompute moves
      expect(dbg(await setChecks(table, [onTotal('warn', 'total_warn')]))).toEqual({ status: 200, body: null });
      const flagged = (await patch(table, await get(table, row.id), { base: 20 })).body as Row; // total 8 -> 21, no remark
      expect(keys(flagged)).toEqual(['total_warn']);
      await adminSql(`update ${await relOf(adminSql, table.id)} set ${await columnPhysicalOf(adminSql, table.columns.find((c) => c.key === 'base')!.id)} = 30 where id = $1`, [row.id]);
      const again = await recompute(table, row.id);
      expect((await get(table, row.id)).values.total).toBe(31);
      expect(again.ruleIssues).toEqual(flagged.ruleIssues);
    });
  });

  describe('the engine writes the status column right after a create', () => {
    test('the warn issue of the first write is kept by the status write that follows', async () => {
      const table = await fixture('prev_status', [check('warn')]);
      const wf = await makeWorkflow(ws, 'alice', {
        key: 'prev_status_wf',
        states: [
          { key: 'start', name: 'start', kind: 'initial' },
          { key: 'done', name: 'done', kind: 'final' },
        ],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        binding: { tableId: table.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'on_create' },
      });
      expect(wf.workflowId).toBeTruthy();
      const created = await create(table, { amount: 10 }); // an insert counts as a change and there is no remark: the warn issue is stored
      expect(dbg(created)).toEqual({ status: 201, body: null });
      const stored = await get(table, (created.body as Row).id);
      expect(stored.values.stage).toBeTruthy(); // the engine's own write ran
      expect(keys(stored)).toEqual(['amount_needs_remark']);
    });
  });

  describe('save time', () => {
    test('removing a column a check reads through previous is refused, and a rename (POST /rename) keeps the check working', async () => {
      const table = await fixture('prev_guard', [check('block')]);
      const amount = table.columns.find((c) => c.key === 'amount')!;
      const del = await as('alice').delete(`/v1/columns/${amount.id}`);
      expect(del.status).toBeGreaterThanOrEqual(400);
      const ren = await as('alice').post(`/v1/columns/${amount.id}/rename`).send({ key: 'sum' });
      expect(dbg(ren)).toEqual({ status: 200, body: null });
      const stored = (await as('alice').get(`/v1/tables/${table.id}`)).body as { checks: { inputs: object }[] };
      expect(stored.checks[0]!.inputs).toMatchObject({ was: { previous: 'sum' }, amount: { column: 'sum' } });
      const row = (await create(table, { sum: 1, remark: 'a' })).body as Row;
      const cleared = (await patch(table, row, { remark: null })).body as Row;
      expect((await patch(table, cleared, { sum: 2 })).status).toBe(422);
    });

    test('a previous input of a sensitive column is refused, and so is one of a column the table does not have', async () => {
      const table = await makeTable(ws, 'alice', 'prev_refuse', [colReq('number', { key: 'amount' }), colReq('sensitive', { key: 'uid' }), colReq('text', { key: 'remark' })]);
      const sens = await setChecks(table, [check('block', { inputs: { was: { previous: 'uid' }, amount: { column: 'amount' }, remark: { column: 'remark' } } })]);
      expect(sens.status).toBe(422);
      expect(sens.body).toMatchObject({ code: 'invalid_calc', details: { problems: expect.arrayContaining([expect.objectContaining({ code: 'sensitive_input' })]) } });
      const ghost = await setChecks(table, [check('block', { inputs: { was: { previous: 'ghost' }, amount: { column: 'amount' }, remark: { column: 'remark' } } })]);
      expect(ghost.body).toMatchObject({ code: 'invalid_calc', details: { problems: expect.arrayContaining([expect.objectContaining({ code: 'unknown_column' })]) } });
    });
  });
});

describe('[rules] row checks that read the previous values: a calculated column the writer cannot see', () => {
  const fake = new FakeRowAccess();
  let t: TestApp;
  afterEach(() => fake.reset());
  beforeAll(async () => {
    t = await createTestApp({ providers: [fake.provider()] });
    fake.delegateTo(t.app.get(AccessService));
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  // A writer can never change a column they cannot see, so a hidden column is read through previous only when it is calculated: the
  // writer edits `base`, the hidden `total` moves, and the check reads the value `total` had before. `total` is read ONLY through previous.
  test('a block check reads the previous value of a hidden calculated column: a generic refusal, never the check text; the warn issue lists the column and is hidden from that reader', async () => {
    const ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const table = await makeTable(ws, 'alice', 'prev_hidden', [colReq('number', { key: 'base' }), colReq('number', { key: 'total' }), colReq('text', { key: 'remark' })]);
    const totalId = table.columns.find((c) => c.key === 'total')!.id;
    const calc = { expression: { '+': [{ var: 'av' }, 1] }, pin: null, inputs: { av: { column: 'base' } }, asOf: null };
    expect(dbg(await as('alice').patch(`/v1/columns/${totalId}`).send({ calc }))).toEqual({ status: 200, body: null });
    const hc = (severity: 'block' | 'warn', key: string) => ({
      key,
      label: key,
      expression: { or: [{ '!': [{ var: 'was' }] }, { '!': [{ '!': [{ var: 'remark' }] }] }] },
      inputs: { was: { previous: 'total' }, remark: { column: 'remark' } },
      severity,
      message: 'Secret text of the check',
      columns: ['remark'],
    });
    expect(dbg(await as('alice').patch(`/v1/tables/${table.id}`).send({ checks: [hc('block', 'hb')] }))).toEqual({ status: 200, body: null });
    // an insert has no previous, so the row is stored; the remark is cleared again (the total does not move, so the check is skipped)
    const created = (await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { base: 1, remark: 'x' } })).body as Row;
    const cleared = await as('alice').patch(`/v1/tables/${table.id}/rows/${created.id}`).send({ values: { remark: null }, expectedVersion: created.version });
    expect(dbg(cleared)).toEqual({ status: 200, body: null });
    const row = cleared.body as Row;
    fake.grant('carol', table.id, { actions: ['view', 'create', 'edit'], columns: { base: 'edit', total: 'hidden', remark: 'edit' } });
    const r = await as('carol').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values: { base: 5 }, expectedVersion: row.version });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { _value: 'This row does not pass a check on this table' } } });
    expect(JSON.stringify(r.body)).not.toContain('Secret text');
    expect((r.body as { details: { errors: object } }).details.errors).not.toHaveProperty('remark');

    // as a warn check the row saves; the issue names the hidden column in `columns`, so that reader does not see it
    expect(dbg(await as('alice').patch(`/v1/tables/${table.id}`).send({ checks: [hc('warn', 'hw')] }))).toEqual({ status: 200, body: null });
    const w = await as('carol').patch(`/v1/tables/${table.id}/rows/${row.id}`).send({ values: { base: 6 }, expectedVersion: row.version });
    expect(w.status).toBe(200);
    expect(JSON.stringify((w.body as { ruleIssues?: unknown }).ruleIssues ?? [])).not.toContain('hw');
    const seen = (await as('alice').get(`/v1/tables/${table.id}/rows/${row.id}`)).body as { row: Row };
    expect(seen.row.ruleIssues).toMatchObject([{ key: 'hw', columns: expect.arrayContaining(['total']) }]);
    const carolSees = (await as('carol').get(`/v1/tables/${table.id}/rows/${row.id}`)).body as { row?: { ruleIssues?: unknown } };
    expect(JSON.stringify(carolSees.row?.ruleIssues ?? [])).not.toContain('hw');
  });
});
