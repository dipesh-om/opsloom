import { RuleDetailDTOSchema, uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { PlatformError } from '../../src/common/errors';
import { CALC_SOURCE, type CalcSource } from '../../src/modules/rules/calc-source.port';
import { CalcRecomputeConsumer } from '../../src/modules/rules/calc-recompute.consumer';
import { RowEvents } from '../../src/modules/rows/row-events';
import { CalcStep } from '../../src/modules/tables/calc/calc-step';
import { TypeChangeConfig } from '../../src/modules/tables/ddl/type-backfill.consumer';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { failCalcStepFor, runMaintenanceJobs } from '../support/jobs';
import { SEED } from '../support/tokens';
import { columnPhysicalOf, relOf } from '../support/physical';

// Track R Task 50: the live CalcSource, the calc_recompute job (a rule publish, a column type change), and the table rules
// route on real data. Tags per suite (the catalog takes one tag per describe).

jest.setTimeout(240_000);

const PAST = '2020-01-01';
const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const TODAY = day(0);
const YESTERDAY = day(-1);
const hex = (id: string): string => id.replace(/-/g, '');

type T = { id: string; columns: { key: string; id: string }[] };
const rel = (_ws: string, tbl: T): Promise<string> => relOf(adminSql, tbl.id);
const phys = (tbl: T, key: string): Promise<string> => columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === key)!.id);

/** `km * 10 + bonus` (a number rule), the shape of the travel allowance of spec 12.6 */
const FUEL = (bonus: number) => ({
  inputs: { km: { type: 'number', required: true } },
  params: {},
  body: { '+': [{ '*': [{ var: 'km' }, 10] }, bonus] },
  output: { type: 'number' },
  tests: [{ name: 'ten km', input: { km: 10 }, expect: 100 + bonus }],
});
const DOUBLE = {
  inputs: { qty: { type: 'number', required: true } },
  params: {},
  body: { '*': [{ var: 'qty' }, 2] },
  output: { type: 'number' },
  tests: [{ name: 'two', input: { qty: 2 }, expect: 4 }],
};
const POSITIVE = {
  inputs: { val: { type: 'number', required: true } },
  params: {},
  body: { '>': [{ var: 'val' }, 0] },
  output: { type: 'boolean' },
  tests: [{ name: 'one', input: { val: 1 }, expect: true }],
};
const DIFF = {
  inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } },
  params: {},
  body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] },
  output: { type: 'number' },
  tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }],
};

const run = (requestId = 'recompute-test') => ({ msgId: 'x', attempt: 1, queue: 'wb_maintenance' as const, requestId, idempotencyKey: requestId, signal: new AbortController().signal });

describe('[rules] calc_recompute after a publish (Track R Task 50)', () => {
  let t: TestApp;
  let ws: string;
  let consumer: CalcRecomputeConsumer;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    consumer = t.app.get(CalcRecomputeConsumer, { strict: false });
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterEach(() => {
    consumer.config = { pageSize: 5_000, chunkSize: 100, budgetMs: 25_000 };
    consumer.hooks = {};
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function createRule(key: string, body: object, from = PAST): Promise<string> {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await publishVersion(id, body, from);
    return id;
  }
  async function publishVersion(ruleId: string, body: object, from: string): Promise<void> {
    await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(body).expect(200);
    const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: from });
    expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
  }
  const fuelSpec = (rule: string, pin: number | null = null) => ({ rule, pin, inputs: { km: { column: 'km' } }, asOf: { column: 'day' } });

  /** A table of dated rows with a fuel column `allowance` (an empty table: the column is ready at once). */
  async function fuelTable(rule: string, rows: { km: number; day: string }[], pin: number | null = null): Promise<{ tbl: T; colId: string; ids: string[] }> {
    const tbl = (await makeTable(ws, 'alice', `fuel_${++seq}`, [colReq('number', { key: 'km' }), colReq('date', { key: 'day' }), colReq('number', { key: 'allowance' })])) as T;
    const colId = tbl.columns.find((c) => c.key === 'allowance')!.id;
    const set = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: fuelSpec(rule, pin) });
    expect({ status: set.status, calcStatus: (set.body as { calcStatus?: string }).calcStatus }).toEqual({ status: 200, calcStatus: 'ready' });
    const ids: string[] = [];
    for (const r of rows) {
      const c = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: r });
      expect(c.status).toBe(201);
      ids.push((c.body as { id: string }).id);
    }
    await adminSql(`delete from public.row_history where table_id = $1`, [tbl.id]);
    return { tbl, colId, ids };
  }
  const cell = async (tbl: T, id: string, key = 'allowance'): Promise<number | null> => {
    const r = await adminSql<{ v: string | null }>(`select ${await phys(tbl, key)}::text v from ${await rel(ws, tbl)} where id = $1`, [id]);
    return r[0]!.v === null ? null : Number(r[0]!.v);
  };
  const versionOf = async (tbl: T, id: string): Promise<number> => Number((await adminSql<{ v: string }>(`select version::text v from ${await rel(ws, tbl)} where id = $1`, [id]))[0]!.v);
  const history = (tbl: T, id: string) =>
    adminSql<{ origin: string; rule_ref: { key: string; versionNo: number } | null; changes: { column: string }[] }>(
      `select origin, rule_ref, changes from public.row_history where table_id = $1 and row_id = $2 order by created_at`,
      [tbl.id, id],
    );
  const recomputeJobs = (tableId: string) => adminSql<{ status: string; payload: Record<string, unknown> }>(`select status, payload from public.jobs where kind = 'calc_recompute' and payload ->> 'tableId' = $1 order by created_at`, [tableId]);

  test('spec 12.6 scenario 2: v2 effective today recomputes today, leaves yesterday, names v2 in history and Explain', async () => {
    const ruleId = await createRule('travel_allowance', FUEL(0));
    const { tbl, ids } = await fuelTable('travel_allowance', [
      { km: 100, day: YESTERDAY },
      { km: 100, day: TODAY },
    ]);
    const [old, today] = ids as [string, string];
    expect([await cell(tbl, old), await cell(tbl, today)]).toEqual([1000, 1000]);

    const touched: string[][] = [];
    consumer.hooks.beforeChunk = async (chunk) => {
      touched.push(chunk);
    };
    const oldVersion = await versionOf(tbl, old);
    await publishVersion(ruleId, FUEL(25), TODAY);
    expect(await recomputeJobs(tbl.id)).toHaveLength(1);
    await runMaintenanceJobs(t);

    expect(await cell(tbl, today)).toBe(1025);
    expect(await cell(tbl, old)).toBe(1000);
    // rows before the effective date are never rewritten, nor even read into a chunk
    expect(await versionOf(tbl, old)).toBe(oldVersion);
    expect(touched.flat()).toEqual([today]);
    expect(await history(tbl, old)).toEqual([]);
    expect(await history(tbl, today)).toEqual([{ origin: 'recompute', rule_ref: { key: 'travel_allowance', versionNo: 2 }, changes: [expect.objectContaining({ column: 'allowance' })] }]);
    expect((await recomputeJobs(tbl.id)).map((j) => j.status)).toEqual(['done']);

    const explain = await as('alice').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: tbl.id, rowId: today, columnKey: 'allowance' });
    expect({ status: explain.status, body: explain.status === 200 ? null : explain.body }).toEqual({ status: 200, body: null });
    expect(explain.body).toMatchObject({ trace: { rule: { key: 'travel_allowance', versionNo: 2 }, value: 1025 }, stored: 1025, matchesStored: true });
    const explainOld = await as('alice').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: tbl.id, rowId: old, columnKey: 'allowance' });
    expect(explainOld.body).toMatchObject({ trace: { rule: { key: 'travel_allowance', versionNo: 1 }, value: 1000 }, matchesStored: true });
  });

  test('a recompute fires no automation: no run, no row.updated; one rows.upserted page of origin recompute', async () => {
    const ruleId = await createRule('fuel_quiet', FUEL(0));
    const { tbl, ids } = await fuelTable('fuel_quiet', [
      { km: 1, day: TODAY },
      { km: 2, day: TODAY },
    ]);
    const publish = jest.spyOn(t.app.get(RowEvents), 'publishPage');
    const single = jest.spyOn(t.app.get(RowEvents), 'publish');
    await publishVersion(ruleId, FUEL(5), TODAY);
    await runMaintenanceJobs(t);
    expect(await cell(tbl, ids[0]!)).toBe(15);
    expect(single).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![2].slice().sort()).toEqual([...ids].sort());
    expect(publish.mock.calls[0]![3]).toMatchObject({ origin: 'recompute' });
    expect((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workspace_id = $1`, [ws]))[0]!.n).toBe('0');
  });

  test('the same message twice changes nothing the second time (idempotent), and a repeated enqueue key is one job', async () => {
    const ruleId = await createRule('fuel_idem', FUEL(0));
    const { tbl, ids } = await fuelTable('fuel_idem', [{ km: 7, day: TODAY }]);
    await publishVersion(ruleId, FUEL(3), TODAY);
    const [job] = await adminSql<{ payload: unknown; idempotency_key: string }>(`select payload, idempotency_key from public.jobs where kind = 'calc_recompute' and payload ->> 'tableId' = $1`, [tbl.id]);
    await runMaintenanceJobs(t);
    expect(await cell(tbl, ids[0]!)).toBe(73);
    const v = await versionOf(tbl, ids[0]!);
    const h = (await history(tbl, ids[0]!)).length;
    const msg = { workspaceId: ws, kind: 'calc_recompute', jobId: uuidv7(), idempotencyKey: job!.idempotency_key, depth: 0, rootRunId: null, payload: job!.payload };
    await consumer.perform({ requestHash: 'x', idempotent: true, msg }, run());
    expect(await versionOf(tbl, ids[0]!)).toBe(v);
    expect((await history(tbl, ids[0]!)).length).toBe(h);
    expect(await recomputeJobs(tbl.id)).toHaveLength(1);
  });

  test('resumable and time-budgeted: a message that is out of time hands the rest on from its last finished row', async () => {
    const ruleId = await createRule('fuel_pages', FUEL(0));
    const { tbl, ids } = await fuelTable(
      'fuel_pages',
      Array.from({ length: 7 }, (_, i) => ({ km: i + 1, day: TODAY })),
    );
    consumer.config = { pageSize: 100, chunkSize: 2, budgetMs: 1_000 };
    let clock = 0;
    consumer.hooks.now = () => clock;
    consumer.hooks.afterChunk = async () => {
      clock += 2_000; // every chunk uses the whole budget: the message stops starting chunks
    };
    await publishVersion(ruleId, FUEL(1), TODAY);
    await runMaintenanceJobs(t);
    // 7 rows in chunks of 2 = 4 chunks; each message runs one chunk and hands the rest on
    const jobs = await recomputeJobs(tbl.id);
    expect(jobs.length).toBe(4);
    expect(jobs.every((j) => j.status === 'done')).toBe(true);
    expect(jobs.map((j) => j.payload.afterId ?? null)).toEqual([null, expect.any(String), expect.any(String), expect.any(String)]);
    for (const [i, id] of ids.entries()) expect(await cell(tbl, id)).toBe((i + 1) * 10 + 1);
  });

  test('archived rows are never rewritten', async () => {
    const ruleId = await createRule('fuel_arch', FUEL(0));
    const { tbl, ids } = await fuelTable('fuel_arch', [
      { km: 1, day: TODAY },
      { km: 2, day: TODAY },
    ]);
    const [live, archived] = ids as [string, string];
    await adminSql(`update ${await rel(ws, tbl)} set archived_at = now() where id = $1`, [archived]);
    const v = await versionOf(tbl, archived);
    await publishVersion(ruleId, FUEL(9), TODAY);
    await runMaintenanceJobs(t);
    expect(await cell(tbl, live)).toBe(19);
    expect(await cell(tbl, archived)).toBe(20);
    expect(await versionOf(tbl, archived)).toBe(v);
  });

  test('a pinned column is not recomputed by a publish', async () => {
    const ruleId = await createRule('fuel_pin', FUEL(0));
    const { tbl, ids } = await fuelTable('fuel_pin', [{ km: 1, day: TODAY }], 1);
    await publishVersion(ruleId, FUEL(9), TODAY);
    expect(await recomputeJobs(tbl.id)).toEqual([]);
    expect(await cell(tbl, ids[0]!)).toBe(10);
  });

  test('a column deleted before the job runs ends it quietly', async () => {
    const ruleId = await createRule('fuel_gone', FUEL(0));
    const { tbl, colId, ids } = await fuelTable('fuel_gone', [{ km: 1, day: TODAY }]);
    await publishVersion(ruleId, FUEL(9), TODAY);
    expect((await as('alice').delete(`/v1/columns/${colId}`)).status).toBeLessThan(300);
    await runMaintenanceJobs(t);
    expect((await recomputeJobs(tbl.id)).map((j) => j.status)).toEqual(['done']);
    expect((await adminSql<{ n: string }>(`select count(*) n from public.row_history where table_id = $1 and origin = 'recompute'`, [tbl.id]))[0]!.n).toBe('0');
    void ids;
  });

  test('a calc changed before the job runs: the recompute stops, the new calc is the backfill\'s', async () => {
    const ruleId = await createRule('fuel_chg', FUEL(0));
    await createRule('fuel_other', FUEL(100));
    const { tbl, colId, ids } = await fuelTable('fuel_chg', [{ km: 1, day: TODAY }]);
    await publishVersion(ruleId, FUEL(9), TODAY);
    const swapped = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: fuelSpec('fuel_other') });
    expect(swapped.status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await cell(tbl, ids[0]!)).toBe(110); // fuel_other: 1 * 10 + 100, not fuel_chg v2
    expect((await recomputeJobs(tbl.id)).map((j) => j.status)).toEqual(['done']);
    expect((await history(tbl, ids[0]!)).filter((h) => h.rule_ref?.key === 'fuel_chg')).toEqual([]);
  });

  test('the runner being down is not an empty cell: the job retries, nothing is written, then it completes', async () => {
    const ruleId = await createRule('fuel_down', FUEL(0));
    const { tbl, ids } = await fuelTable('fuel_down', [{ km: 1, day: TODAY }]);
    await publishVersion(ruleId, FUEL(4), TODAY);
    const step = t.app.get(CalcStep, { strict: false });
    failCalcStepFor(step, tbl.id, new PlatformError('not_ready', 'The rule runner is not available'));
    await runMaintenanceJobs(t, { tolerateErrors: true, maxDeliveries: 1 });
    expect(await cell(tbl, ids[0]!)).toBe(10);
    expect((await recomputeJobs(tbl.id)).map((j) => j.status)).toEqual(['failed']);
    jest.restoreAllMocks();
    await runMaintenanceJobs(t);
    expect(await cell(tbl, ids[0]!)).toBe(14);
  });

  test('a job that runs out of attempts leaves an audit entry with the reason and nothing else changed', async () => {
    const ruleId = await createRule('fuel_dead', FUEL(0));
    const { tbl, ids } = await fuelTable('fuel_dead', [{ km: 1, day: TODAY }]);
    await publishVersion(ruleId, FUEL(4), TODAY);
    const step = t.app.get(CalcStep, { strict: false });
    failCalcStepFor(step, tbl.id, new PlatformError('not_ready', 'The rule runner is not available'));
    await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
    expect(await cell(tbl, ids[0]!)).toBe(10);
    const a = await adminSql<{ data: { reason: string; columnKey: string } }>(`select data from audit_log where workspace_id = $1 and action = 'column.calc_recompute_failed' and data ->> 'tableId' = $2`, [ws, tbl.id]);
    expect(a).toHaveLength(1);
    expect(a[0]!.data.reason).toBe('calc_recompute_failed (not_ready)');
    expect(a[0]!.data.columnKey).toBe('allowance');
  });

  test('[security] a message of another workspace cannot make a recompute write to this one\'s table', async () => {
    const ruleId = await createRule('fuel_tenant', FUEL(0));
    const { tbl, ids } = await fuelTable('fuel_tenant', [{ km: 1, day: TODAY }]);
    await publishVersion(ruleId, FUEL(4), TODAY);
    const other = (await makeWorkspace('alice')).id;
    const msg = {
      workspaceId: other,
      kind: 'calc_recompute',
      jobId: uuidv7(),
      idempotencyKey: 'foreign',
      depth: 0,
      rootRunId: null,
      payload: { tableId: tbl.id, columnKey: 'allowance', fromDate: TODAY, ruleKey: 'fuel_tenant', versionNo: 2 },
    };
    await consumer.perform({ requestHash: 'x', idempotent: true, msg }, run('foreign'));
    expect(await cell(tbl, ids[0]!)).toBe(10);
    await runMaintenanceJobs(t);
  });

  describe('state locks', () => {
    async function lockedTable(): Promise<{ tbl: T; ids: string[]; approved: string; draft: string }> {
      const ruleId = await createRule(`fuel_lock_${++seq}`, FUEL(0));
      const key = (await adminSql<{ key: string }>(`select key from rules where id = $1`, [ruleId]))[0]!.key;
      const { tbl, colId, ids } = await fuelTable(key, [
        { km: 1, day: TODAY },
        { km: 2, day: TODAY },
        { km: 3, day: TODAY },
      ]);
      const db = t.app.get(DbService);
      const tables = t.app.get(TablesService);
      const wf = uuidv7();
      await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, wf, `wf_${wf.slice(-8)}`]);
      const ctx = { workspaceId: ws, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'lock-setup' };
      const status = await db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'state', label: 'State' }, wf));
      await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [ws, uuidv7(), tbl.id, wf, status.id]);
      // 'approved' locks the calculated column itself
      await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'approved', $3, 'read')`, [ws, wf, colId]);
      const sc = await columnPhysicalOf(adminSql, status.id);
      await adminSql(`update ${await rel(ws, tbl)} set ${sc} = 'approved' where id = $1`, [ids[0]]);
      await adminSql(`update ${await rel(ws, tbl)} set ${sc} = 'approved' where id = $1`, [ids[2]]);
      await adminSql(`delete from public.row_history where table_id = $1`, [tbl.id]);
      void key;
      return { tbl, ids, approved: ids[0]!, draft: ids[1]! };
    }

    test('[security] a recompute skips rows locked by their state, leaves them as they were and records them; other rows recompute', async () => {
      const { tbl, ids } = await lockedTable();
      const ruleKey = (await adminSql<{ rk: string }>(`select calc ->> 'rule' rk from data_columns where table_id = $1 and key = 'allowance'`, [tbl.id]))[0]!.rk;
      const ruleId = (await adminSql<{ id: string }>(`select id from rules where workspace_id = $1 and key = $2`, [ws, ruleKey]))[0]!.id;
      const before = await Promise.all(ids.map((i) => versionOf(tbl, i)));
      await publishVersion(ruleId, FUEL(50), TODAY);
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!)).toBe(10); // approved: untouched
      expect(await cell(tbl, ids[2]!)).toBe(30); // approved: untouched
      expect(await cell(tbl, ids[1]!)).toBe(70); // draft: recomputed
      expect(await versionOf(tbl, ids[0]!)).toBe(before[0]);
      expect(await versionOf(tbl, ids[2]!)).toBe(before[2]);
      expect(await history(tbl, ids[0]!)).toEqual([]);
      const audit = await adminSql<{ data: { count: number; rowIds: string[]; reason: string; columnKey: string } }>(
        `select data from audit_log where workspace_id = $1 and action = 'rows.calc_recompute_skipped' and data ->> 'tableId' = $2`,
        [ws, tbl.id],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]!.data).toMatchObject({ count: 2, reason: 'state_locked', columnKey: 'allowance' });
      expect([...audit[0]!.data.rowIds].sort()).toEqual([ids[0]!, ids[2]!].sort());
      // an unlocked row of the same table is recomputed when the state moves on and the recompute is asked for again
      await adminSql(`update ${await rel(ws, tbl)} set ${await columnPhysicalOf(adminSql, (await adminSql<{ id: string }>(`select id from data_columns where table_id = $1 and key = 'state'`, [tbl.id]))[0]!.id)} = 'paid' where id = $1`, [ids[0]]);
      const [job] = await adminSql<{ payload: unknown; idempotency_key: string }>(`select payload, idempotency_key from public.jobs where kind = 'calc_recompute' and payload ->> 'tableId' = $1`, [tbl.id]);
      const msg = { workspaceId: ws, kind: 'calc_recompute', jobId: uuidv7(), idempotencyKey: job!.idempotency_key, depth: 0, rootRunId: null, payload: job!.payload };
      await consumer.perform({ requestHash: 'x', idempotent: true, msg }, run('relock'));
      expect(await cell(tbl, ids[0]!)).toBe(60); // 'paid' has no lock in this fixture
    });
  });
});

async function publishVersionIn(ws: string, ruleId: string, body: object, from: string): Promise<void> {
  await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(body).expect(200);
  const pub = await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: from });
  expect({ status: pub.status, body: pub.status === 201 ? null : pub.body }).toEqual({ status: 201, body: null });
}

describe('[rules] calc_recompute after a column type change (Track R Task 50)', () => {
  let t: TestApp;
  let ws: string;
  let typeCfg: TypeChangeConfig;

  beforeAll(async () => {
    t = await createTestApp();
    typeCfg = t.app.get(TypeChangeConfig);
    ws = (await makeWorkspace('alice')).id;
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'dbl', name: 'dbl', kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await publishVersionIn(ws, id, DOUBLE, PAST);
  });
  afterEach(() => {
    typeCfg.warnRows = 1_000_000;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const recomputeJobs = (tableId: string) => adminSql<{ status: string; payload: { columnKey: string; fromDate: string | null } }>(`select status, payload from public.jobs where kind = 'calc_recompute' and payload ->> 'tableId' = $1 order by created_at`, [tableId]);
  const stored = async (tbl: T, key: string): Promise<string | null> => (await adminSql<{ v: string | null }>(`select ${await phys(tbl, key)}::text v from ${await rel(ws, tbl)} limit 1`))[0]!.v;

  /** `q` (number) feeding `total = q & ''` (text); one row q = 1.239 */
  async function qTable(name: string): Promise<{ tbl: T; q: string }> {
    const tbl = (await makeTable(ws, 'alice', name, [colReq('number', { key: 'q' }), colReq('text', { key: 'total' })])) as T;
    const q = tbl.columns.find((c) => c.key === 'q')!.id;
    const set = await as('alice').patch(`/v1/columns/${tbl.columns.find((c) => c.key === 'total')!.id}`).send({ calc: { expression: { cat: [{ var: 'qty' }, ''] }, pin: null, inputs: { qty: { column: 'q' } }, asOf: null } });
    expect(set.status).toBe(200);
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { q: 1.239 } }).expect(201);
    expect(await stored(tbl, 'total')).toBe('1.239');
    return { tbl, q };
  }

  test('retyping an input column recomputes the calculated columns that read it (in place)', async () => {
    const { tbl, q } = await qTable('retype_inplace');
    const r = await as('alice').post(`/v1/columns/${q}/change-type`).send({ type: 'currency', options: { currency: 'INR' }, forceNull: false, dryRun: false });
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
    const queued = await recomputeJobs(tbl.id);
    expect(queued.map((j) => [j.payload.columnKey, j.payload.fromDate])).toEqual([['total', null]]);
    await runMaintenanceJobs(t);
    expect((await recomputeJobs(tbl.id)).map((j) => j.status)).toEqual(['done']);
    // the input was rounded to two places by the conversion; the total follows what is stored now
    expect(Number(await stored(tbl, 'q'))).toBeCloseTo(1.24, 6);
    expect(await stored(tbl, 'total')).toBe('1.24');
    const h = await adminSql<{ origin: string }>(`select origin from public.row_history where table_id = $1 and origin = 'recompute'`, [tbl.id]);
    expect(h).toHaveLength(1);
  });

  test('retyping a calculated column itself is recomputed too', async () => {
    const { tbl } = await qTable('retype_own');
    const total = tbl.columns.find((c) => c.key === 'total')!.id;
    // the stored total is stale: it can only become '1.239' again if the recompute ran after the retype
    await adminSql(`update ${await rel(ws, tbl)} set ${await phys(tbl, 'total')} = 'stale'`);
    expect(await stored(tbl, 'total')).toBe('stale');
    const r = await as('alice').post(`/v1/columns/${total}/change-type`).send({ type: 'long_text', forceNull: false, dryRun: false });
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
    expect((await recomputeJobs(tbl.id)).map((j) => j.payload.columnKey)).toEqual(['total']);
    await runMaintenanceJobs(t);
    expect(await stored(tbl, 'total')).toBe('1.239'); // text to long text moves nothing; only the recompute can repair the stale cell
    expect((await adminSql<{ t: string }>(`select type t from data_columns where id = $1`, [total]))[0]!.t).toBe('long_text');
  });

  test('retyping a column no calculated column reads enqueues nothing', async () => {
    const tbl = (await makeTable(ws, 'alice', 'retype_none', [colReq('number', { key: 'a' }), colReq('number', { key: 'q' }), colReq('text', { key: 'total' })])) as T;
    await as('alice').patch(`/v1/columns/${tbl.columns.find((c) => c.key === 'total')!.id}`).send({ calc: { expression: { cat: [{ var: 'qty' }, ''] }, pin: null, inputs: { qty: { column: 'q' } }, asOf: null } }).expect(200);
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { a: 1, q: 2 } }).expect(201);
    const r = await as('alice').post(`/v1/columns/${tbl.columns.find((c) => c.key === 'a')!.id}/change-type`).send({ type: 'currency', options: { currency: 'INR' }, forceNull: false, dryRun: false });
    expect(r.status).toBe(200);
    // the retype itself happened, and left the calculated cell and the version alone
    expect((await adminSql<{ t: string }>(`select type t from data_columns where id = $1`, [tbl.columns.find((c) => c.key === 'a')!.id]))[0]!.t).toBe('currency');
    expect(await stored(tbl, 'total')).toBe('2');
    expect(await recomputeJobs(tbl.id)).toEqual([]);
    await runMaintenanceJobs(t);
    expect(await recomputeJobs(tbl.id)).toEqual([]);
    expect((await adminSql<{ v: string }>(`select version::text v from ${await rel(ws, tbl)}`))[0]!.v).toBe('1');
    expect(await adminSql(`select 1 from public.row_history where table_id = $1 and origin = 'recompute'`, [tbl.id])).toEqual([]);
  });

  test('a swap that fails (a value that does not convert) enqueues nothing and leaves the column as it was', async () => {
    typeCfg.warnRows = 0;
    const tbl = (await makeTable(ws, 'alice', 'retype_fail', [colReq('text', { key: 'q' }), colReq('text', { key: 'total' })])) as T;
    await as('alice').patch(`/v1/columns/${tbl.columns.find((c) => c.key === 'total')!.id}`).send({ calc: { expression: { cat: [{ var: 'qty' }, ''] }, pin: null, inputs: { qty: { column: 'q' } }, asOf: null } }).expect(200);
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { q: 'abc' } }).expect(201);
    const q = tbl.columns.find((c) => c.key === 'q')!.id;
    const r = await as('alice').post(`/v1/columns/${q}/change-type`).send({ type: 'number', forceNull: false, dryRun: false });
    void r; // the request is accepted; the shadow backfill/swap runs as a job and fails on 'abc'
    await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
    expect((await adminSql<{ t: string }>(`select type t from data_columns where id = $1`, [q]))[0]!.t).toBe('text');
    expect(await stored(tbl, 'q')).toBe('abc');
    expect(await recomputeJobs(tbl.id)).toEqual([]);
  });

  test('the large-table path (shadow column and swap) enqueues the recompute when the swap commits', async () => {
    typeCfg.warnRows = 0;
    const { tbl, q } = await qTable('retype_shadow');
    const r = await as('alice').post(`/v1/columns/${q}/change-type`).send({ type: 'currency', options: { currency: 'INR' }, forceNull: false, dryRun: false });
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
    // nothing is asked for before the swap: the old type is still in place
    expect(await recomputeJobs(tbl.id)).toEqual([]);
    await runMaintenanceJobs(t);
    const jobs = await recomputeJobs(tbl.id);
    expect(jobs.map((j) => j.payload.columnKey)).toEqual(['total']);
    expect(jobs.every((j) => j.status === 'done')).toBe(true);
    expect(await stored(tbl, 'total')).toBe('1.24');
  });
});

describe('[rules] the live CalcSource and the table rules route (Track R Task 50)', () => {
  let t: TestApp;
  let ws: string;
  let tbl: T;
  let source: CalcSource;
  let db: DbService;

  beforeAll(async () => {
    t = await createTestApp();
    source = t.app.get<CalcSource>(CALC_SOURCE);
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    for (const [key, body] of [['diff_ab', DIFF], ['dbl_src', DOUBLE], ['positive', POSITIVE]] as const) {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
      const id = RuleDetailDTOSchema.parse(c.body).rule.id;
      await publishVersionIn(ws, id, body, PAST);
    }
    tbl = (await makeTable(ws, 'alice', 'prods', [colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'margin' }), colReq('number', { key: 'plain' }), colReq('number', { key: 'gone' })])) as T;
    const id = (k: string) => tbl.columns.find((c) => c.key === k)!.id;
    await as('alice').patch(`/v1/columns/${id('margin')}`).send({ calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } }).expect(200);
    await as('alice').patch(`/v1/columns/${id('gone')}`).send({ calc: { rule: 'dbl_src', pin: null, inputs: { qty: { column: 'price' } }, asOf: null } }).expect(200);
    await as('alice').patch(`/v1/tables/${tbl.id}`).send({ checks: [{ key: 'p_pos', label: 'price positive', rule: 'positive', severity: 'warn', message: 'price must be above 0', columns: ['price'], inputs: { val: { column: 'price' } } }] }).expect(200);
    await as('alice').delete(`/v1/columns/${id('gone')}`).expect(204);
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { price: 10, cost: 4 } }).expect(201);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const ctx = (workspaceId: string) => ({ workspaceId, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'source-test' });

  test('calcColumns lists only the live calculated columns of the table, with spec and type', async () => {
    const cols = await db.withTenant(ctx(ws), (tx) => source.calcColumns(tx, tbl.id, ws));
    expect(cols).toEqual([{ key: 'margin', type: 'number', calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } }]);
  });

  test('columnFor answers for a calculated column only; a plain, a deleted and an unknown key are null', async () => {
    const f = (key: string) => db.withTenant(ctx(ws), (tx) => source.columnFor(tx, tbl.id, key, ws));
    expect(await f('margin')).toMatchObject({ key: 'margin', type: 'number', calc: { rule: 'diff_ab' } });
    expect(await f('plain')).toBeNull();
    expect(await f('gone')).toBeNull();
    expect(await f('nope')).toBeNull();
  });

  test('rowChecks reads the checks of the table', async () => {
    const checks = await db.withTenant(ctx(ws), (tx) => source.rowChecks(tx, tbl.id, ws));
    expect(checks.map((c) => c.key)).toEqual(['p_pos']);
  });

  test('[security] a table of another workspace has no columns and no checks for this workspace', async () => {
    const other = (await makeWorkspace('alice')).id;
    const cols = await db.withTenant(ctx(other), (tx) => source.calcColumns(tx, tbl.id, other));
    const one = await db.withTenant(ctx(other), (tx) => source.columnFor(tx, tbl.id, 'margin', other));
    const checks = await db.withTenant(ctx(other), (tx) => source.rowChecks(tx, tbl.id, other));
    expect({ cols, one, checks }).toEqual({ cols: [], one: null, checks: [] });
  });

  test('GET /v1/tables/:id/rules reports the rules of the real calculated columns and checks', async () => {
    const r = await as('alice').get(`/v1/tables/${tbl.id}/rules`);
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
    expect((r.body as { rules: { key: string; versionNo: number }[] }).rules.map((x) => [x.key, x.versionNo])).toEqual([['diff_ab', 1], ['positive', 1]]);
  });

  test('Explain and impact work on real data through the live source', async () => {
    const row = (await adminSql<{ id: string }>(`select id from ${await rel(ws, tbl)} limit 1`))[0]!.id;
    const e = await as('alice').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: tbl.id, rowId: row, columnKey: 'margin' });
    expect({ status: e.status, body: e.status === 200 ? null : e.body }).toEqual({ status: 200, body: null });
    expect(e.body).toMatchObject({ stored: 6, matchesStored: true, trace: { rule: { key: 'diff_ab', versionNo: 1 }, value: 6 } });
    const plain = await as('alice').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: tbl.id, rowId: row, columnKey: 'plain' });
    expect(plain.status).toBe(422);
    expect(plain.body).toMatchObject({ details: { reason: 'not_calculated' } });
    const rule = (await adminSql<{ id: string }>(`select id from rules where workspace_id = $1 and key = 'diff_ab'`, [ws]))[0]!.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${rule}/draft`).send({ ...DIFF, body: { '-': [{ var: 'lhs' }, { '*': [{ var: 'rhs' }, 2] }] }, tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 1 }] }).expect(200);
    const impact = await as('alice').post(`/v1/workspaces/${ws}/rules/${rule}/draft/impact`).send({ tableId: tbl.id, columnKey: 'margin' });
    expect({ status: impact.status, body: impact.status === 200 ? null : impact.body }).toEqual({ status: 200, body: null });
    expect(impact.body).toMatchObject({ rowsEvaluated: 1, rowsChanged: 1 });
  });

  test('[security] a hidden input hides the rule of the calculated column from the route, and Explain refuses it', async () => {
    await setColumnLevel(ws, tbl.id, 'cost', 'member', 'hidden');
    try {
      const mine = await as('carol').get(`/v1/tables/${tbl.id}/rules`);
      expect(mine.status).toBe(200);
      expect((mine.body as { rules: { key: string }[] }).rules.map((x) => x.key)).toEqual(['positive']); // the check on price stays; margin's rule is hidden with its input
      const row = (await adminSql<{ id: string }>(`select id from ${await rel(ws, tbl)} limit 1`))[0]!.id;
      const e = await as('carol').post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: tbl.id, rowId: row, columnKey: 'margin' });
      expect(e.status).toBe(422);
      expect(e.body).toMatchObject({ code: 'hidden_column' });
      // the owner still sees it
      expect((await as('alice').get(`/v1/tables/${tbl.id}/rules`)).body.rules).toHaveLength(2);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2`, [ws, tbl.id]);
    }
  });
});
