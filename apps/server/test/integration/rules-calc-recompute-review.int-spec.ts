import { RuleDetailDTOSchema, uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { PlatformError } from '../../src/common/errors';
import { RowEvents } from '../../src/modules/rows/row-events';
import { CalcRecomputeConsumer } from '../../src/modules/rules/calc-recompute.consumer';
import { CalcBackfillConsumer } from '../../src/modules/tables/ddl/calc-backfill.consumer';
import { CalcStep } from '../../src/modules/tables/calc/calc-step';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { failCalcStepFor, runMaintenanceJobs } from '../support/jobs';
import { SEED, type SeedUser } from '../support/tokens';
import { columnPhysicalOf, relOf } from '../support/physical';

// Track R Task 50 review fixes (Opus): H1 a rule error during a recompute keeps the stored value, H2/M1 state locks (recompute, the
// backfill of a changed calc, a restore) and the `locked_stale` issue, M2 Explain reads `row_history.rule_ref`, M3 the table rules
// route and hidden check inputs, L1 audit of locked rows when a run goes stale, L2 no error text in audit entries.

jest.setTimeout(240_000);

const PAST = '2020-01-01';
const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
// read where it is used: a run that crosses UTC midnight must not mix two days (the server's own today moves with the clock)
const today = (): string => day(0);
const hex = (id: string): string => id.replace(/-/g, '');

type T = { id: string; columns: { key: string; id: string }[] };
const FUEL = (bonus: number) => ({
  inputs: { km: { type: 'number', required: true } },
  params: {},
  body: { '+': [{ '*': [{ var: 'km' }, 10] }, bonus] },
  output: { type: 'number' },
  tests: [{ name: 'ten km', input: { km: 10 }, expect: 100 + bonus }],
});
/** `km * 10 + bonus`, but a division by zero (a rule error) for km over 1000 */
const THROWY = (bonus: number) => ({
  inputs: { km: { type: 'number', required: true } },
  params: {},
  body: { if: [{ '>': [{ var: 'km' }, 1000] }, { '/': [{ var: 'km' }, { '-': [{ var: 'km' }, { var: 'km' }] }] }, { '+': [{ '*': [{ var: 'km' }, 10] }, bonus] }] },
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
  inputs: { secret: { type: 'number', required: true } },
  params: {},
  body: { '>': [{ var: 'secret' }, 0] },
  output: { type: 'boolean' },
  tests: [{ name: 'one', input: { secret: 1 }, expect: true }],
};

const run = (requestId = 'recompute-review') => ({ msgId: 'x', attempt: 1, queue: 'wb_maintenance' as const, requestId, idempotencyKey: requestId, signal: new AbortController().signal });
const rel = (_ws: string, tbl: T): Promise<string> => relOf(adminSql, tbl.id);
const phys = (tbl: T, key: string): Promise<string> => columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === key)!.id);

describe('[rules] calc recompute review fixes (Track R Task 50)', () => {
  let t: TestApp;
  let ws: string;
  let consumer: CalcRecomputeConsumer;
  let backfill: CalcBackfillConsumer;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    consumer = t.app.get(CalcRecomputeConsumer, { strict: false });
    backfill = t.app.get(CalcBackfillConsumer, { strict: false });
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterEach(() => {
    consumer.config = { pageSize: 5_000, chunkSize: 100, budgetMs: 25_000 };
    consumer.hooks = {};
    backfill.config = { pageSize: 5_000, chunkSize: 100, budgetMs: 25_000 };
    backfill.hooks = {};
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
  const fuelSpec = (rule: string) => ({ rule, pin: null, inputs: { km: { column: 'km' } }, asOf: { column: 'day' } });

  async function fuelTable(rule: string, rows: { km: number; day: string }[]): Promise<{ tbl: T; colId: string; ids: string[] }> {
    const tbl = (await makeTable(ws, 'alice', `rv_${++seq}`, [colReq('number', { key: 'km' }), colReq('date', { key: 'day' }), colReq('number', { key: 'allowance' })])) as T;
    const colId = tbl.columns.find((c) => c.key === 'allowance')!.id;
    const set = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: fuelSpec(rule) });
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
  const issuesOf = async (tbl: T, id: string): Promise<{ kind: string; key: string; code: string; message: string; rule?: { key: string; versionNo: number | null } }[]> =>
    (await adminSql<{ i: unknown }>(`select _rule_issues i from ${await rel(ws, tbl)} where id = $1`, [id]))[0]!.i as never ?? [];
  const history = (tbl: T, id: string) =>
    adminSql<{ origin: string; rule_ref: { key: string; versionNo: number } | null; changes: { column: string }[] }>(`select origin, rule_ref, changes from public.row_history where table_id = $1 and row_id = $2 order by created_at`, [tbl.id, id]);
  const audits = (action: string, tbl: T) => adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and action = $2 and data ->> 'tableId' = $3`, [ws, action, tbl.id]);
  const explain = (tbl: T, rowId: string, columnKey: string, as_: SeedUser = 'alice') => as(as_).post(`/v1/workspaces/${ws}/rules/explain`).send({ tableId: tbl.id, rowId, columnKey });

  // ------------------------------------------------------------------------------------------------------------- H1
  describe('H1: a rule error during a recompute keeps the stored value', () => {
    test('rows that error under v2 keep their value with an issue; a later good version fixes them; insert and an input edit stay empty', async () => {
      const ruleId = await createRule('thr', FUEL(0));
      const { tbl, ids } = await fuelTable('thr', [
        { km: 5, day: today() },
        { km: 2000, day: today() },
        { km: 7, day: today() },
      ]);
      const [ok1, bad, ok2] = ids as [string, string, string];
      expect([await cell(tbl, ok1), await cell(tbl, bad), await cell(tbl, ok2)]).toEqual([50, 20000, 70]);
      const badVersion = await versionOf(tbl, bad);

      await publishVersion(ruleId, THROWY(1), today());
      await runMaintenanceJobs(t);
      expect([await cell(tbl, ok1), await cell(tbl, ok2)]).toEqual([51, 71]);
      // the row that errors is NOT blanked: it keeps what a working version gave it, and says so
      expect(await cell(tbl, bad)).toBe(20000);
      expect(await issuesOf(tbl, bad)).toEqual([expect.objectContaining({ kind: 'calc', key: 'allowance', code: 'division_by_zero', rule: { key: 'thr', versionNo: 2 } })]);
      expect(await issuesOf(tbl, ok1)).toEqual([]);
      // nothing about the value moved: same version, no history for the row
      expect(await versionOf(tbl, bad)).toBe(badVersion);
      expect(await history(tbl, bad)).toEqual([]);
      // the API shows the stale value with its issue
      const got = await as('alice').get(`/v1/tables/${tbl.id}/rows/${bad}`);
      expect((got.body as { row: unknown }).row).toMatchObject({ values: { allowance: 20000 }, ruleIssues: [{ key: 'allowance', code: 'division_by_zero' }] });

      // first fill / insert is as before: nothing valid to keep, so the cell is empty with the issue
      const ins = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { km: 3000, day: today() } });
      expect(ins.status).toBe(201);
      expect(ins.body).toMatchObject({ values: { allowance: null }, ruleIssues: [{ code: 'division_by_zero' }] });
      // a person's edit of an input is not a recompute: the old value belongs to the old input, so it is emptied with the issue
      const edit = await as('alice').patch(`/v1/tables/${tbl.id}/rows/${ok2}`).send({ values: { km: 4000 }, expectedVersion: await versionOf(tbl, ok2) });
      expect(edit.status).toBe(200);
      expect(edit.body).toMatchObject({ values: { allowance: null }, ruleIssues: [{ code: 'division_by_zero' }] });

      // a row that errored then later succeeds is fixed: the issue is gone and the value is the new one
      await publishVersion(ruleId, FUEL(2), today());
      await runMaintenanceJobs(t);
      expect(await cell(tbl, bad)).toBe(20002);
      expect(await issuesOf(tbl, bad)).toEqual([]);
      expect(await cell(tbl, ok1)).toBe(52);
      expect(await cell(tbl, ok2)).toBe(40002);
      expect(await history(tbl, bad)).toEqual([{ origin: 'recompute', rule_ref: { key: 'thr', versionNo: 3 }, changes: [expect.objectContaining({ column: 'allowance' })] }]);
    });

    test('the same holds for the output not fitting the column: the stored value stays, with an output_type issue', async () => {
      const ruleId = await createRule('thr_fit', FUEL(0));
      const { tbl, colId, ids } = await fuelTable('thr_fit', [{ km: 5, day: today() }]);
      // the column now takes at most 100; v2 gives 1005
      await adminSql(`update data_columns set rules = '{"max":100}'::jsonb where id = $1`, [colId]);
      await publishVersion(ruleId, FUEL(1000), today());
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!)).toBe(50);
      expect(await issuesOf(tbl, ids[0]!)).toEqual([expect.objectContaining({ code: 'output_type', key: 'allowance' })]);
    });
  });

  // ------------------------------------------------------------------------------------------------------------- state locks
  async function lockedTable(lock: 'calc' | 'input', rule: string, rows: number): Promise<{ tbl: T; colId: string; ids: string[]; stateCol: string; wf: string }> {
    const { tbl, colId, ids } = await fuelTable(rule, Array.from({ length: rows }, (_, i) => ({ km: i + 1, day: today() })));
    const db = t.app.get(DbService);
    const tables = t.app.get(TablesService);
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    const ctx = { workspaceId: ws, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'lock-setup' };
    const status = await db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'state', label: 'State' }, wf));
    await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [ws, uuidv7(), tbl.id, wf, status.id]);
    const locked = lock === 'calc' ? colId : tbl.columns.find((c) => c.key === 'km')!.id;
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'approved', $3, 'read')`, [ws, wf, locked]);
    await adminSql(`delete from public.row_history where table_id = $1`, [tbl.id]);
    return { tbl, colId, ids, stateCol: await columnPhysicalOf(adminSql, status.id), wf };
  }
  const setState = async (tbl: T, stateCol: string, id: string, state: string) => adminSql(`update ${await rel(ws, tbl)} set ${stateCol} = $2 where id = $1`, [id, state]);

  describe('H2 / M1: state locks', () => {
    test('[security] a lock on an INPUT column freezes the row too: left alone, marked locked_stale, audited; Explain says why', async () => {
      const ruleId = await createRule('lk_in', FUEL(0));
      const { tbl, ids, stateCol } = await lockedTable('input', 'lk_in', 3);
      await setState(tbl, stateCol, ids[0]!, 'approved');
      const v0 = await versionOf(tbl, ids[0]!);
      await publishVersion(ruleId, FUEL(50), today());
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!)).toBe(10); // approved: untouched
      expect(await cell(tbl, ids[1]!)).toBe(70); // not locked: recomputed
      expect(await versionOf(tbl, ids[0]!)).toBe(v0);
      expect((await history(tbl, ids[0]!)).filter((h) => h.origin === 'recompute')).toEqual([]);
      // visibly stale: an issue on the row, not only a note in the audit log
      expect(await issuesOf(tbl, ids[0]!)).toEqual([expect.objectContaining({ kind: 'calc', key: 'allowance', code: 'locked_stale', rule: { key: 'lk_in', versionNo: 2 } })]);
      expect(await issuesOf(tbl, ids[1]!)).toEqual([]);
      const got = await as('alice').get(`/v1/tables/${tbl.id}/rows/${ids[0]}`);
      expect((got.body as { row: unknown }).row).toMatchObject({ values: { allowance: 10 }, ruleIssues: [{ key: 'allowance', code: 'locked_stale' }] });
      const a = await audits('rows.calc_recompute_skipped', tbl);
      expect(a).toHaveLength(1);
      expect(a[0]!.data).toMatchObject({ count: 1, rowIds: [ids[0]], reason: 'state_locked' });
      // Explain reports the reason it does not match
      const e = await explain(tbl, ids[0]!, 'allowance');
      expect(e.status).toBe(200);
      expect(e.body).toMatchObject({ stored: 10, matchesStored: false, staleReason: 'locked_stale', trace: { value: 60 } });
      expect((await explain(tbl, ids[1]!, 'allowance')).body).toMatchObject({ matchesStored: true, staleReason: null });
      // the lock lifts; the next publish reaches the row, recomputes it and clears the issue
      await setState(tbl, stateCol, ids[0]!, 'paid');
      await publishVersion(ruleId, FUEL(60), today());
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!)).toBe(70);
      expect(await issuesOf(tbl, ids[0]!)).toEqual([]);
    });

    test('L1: a run that goes stale part-way still audits the locked rows it already found', async () => {
      const ruleId = await createRule('lk_stale', FUEL(0));
      await createRule('lk_stale_b', FUEL(100));
      const { tbl, colId, ids, stateCol } = await lockedTable('calc', 'lk_stale', 3);
      for (const id of ids) await setState(tbl, stateCol, id, 'approved');
      consumer.config = { pageSize: 100, chunkSize: 1 };
      await publishVersion(ruleId, FUEL(9), today());
      let swapped = false;
      consumer.hooks.afterChunk = async () => {
        if (swapped) return;
        swapped = true;
        // the column's calc changes after the first chunk: the next chunk finds the run stale and ends it
        expect((await as('alice').patch(`/v1/columns/${colId}`).send({ calc: fuelSpec('lk_stale_b') })).status).toBe(200);
      };
      await runMaintenanceJobs(t);
      expect(swapped).toBe(true);
      const a = await audits('rows.calc_recompute_skipped', tbl);
      expect(a.length).toBeGreaterThanOrEqual(1);
      const listed = a.flatMap((x) => x.data.rowIds as string[]);
      expect(listed).toContain([...ids].sort()[0]); // the row of the chunk that did run before the run went stale
      // and that row reads stale
      expect(await issuesOf(tbl, [...ids].sort()[0]!)).toEqual([expect.objectContaining({ code: 'locked_stale' })]);
    });

    test('[security] H2a: editing the calc of an existing column does not overwrite a locked row; the rest are rewritten', async () => {
      await createRule('bf_a', FUEL(0));
      await createRule('bf_b', FUEL(1000));
      const { tbl, colId, ids, stateCol } = await lockedTable('calc', 'bf_a', 3);
      await setState(tbl, stateCol, ids[0]!, 'approved');
      const v0 = await versionOf(tbl, ids[0]!);
      const r = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: fuelSpec('bf_b') });
      expect({ status: r.status, calcStatus: (r.body as { calcStatus?: string }).calcStatus }).toEqual({ status: 200, calcStatus: 'computing' });
      await runMaintenanceJobs(t);
      expect((await adminSql<{ s: string }>(`select calc_status s from data_columns where id = $1`, [colId]))[0]!.s).toBe('ready');
      expect(await cell(tbl, ids[0]!)).toBe(10); // the approved value stays (formula bf_a)
      expect(await versionOf(tbl, ids[0]!)).toBe(v0);
      expect(await cell(tbl, ids[1]!)).toBe(1020); // not locked: the new formula
      expect(await issuesOf(tbl, ids[0]!)).toEqual([expect.objectContaining({ kind: 'calc', key: 'allowance', code: 'locked_stale' })]);
      const a = await audits('rows.calc_backfill_skipped', tbl);
      expect(a).toHaveLength(1);
      expect(a[0]!.data).toMatchObject({ count: 1, rowIds: [ids[0]], reason: 'state_locked', columnKey: 'allowance' });
    });

    test('H2a: the first fill of a new calculated column on a locked row still fills it (nothing existing is overwritten)', async () => {
      await createRule('ff_a', FUEL(0));
      const { tbl, ids, stateCol } = await lockedTable('input', 'ff_a', 0);
      void ids;
      // a table without calculated cells: rows locked by their state on the input
      const plain = (await makeTable(ws, 'alice', `rv_ff_${++seq}`, [colReq('number', { key: 'km' }), colReq('date', { key: 'day' })])) as T;
      void tbl;
      void stateCol;
      const db = t.app.get(DbService);
      const tables = t.app.get(TablesService);
      const wf = uuidv7();
      await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, wf, `wf_${wf.slice(-8)}`]);
      const ctx = { workspaceId: ws, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'lock-setup' };
      const status = await db.withDdl(ctx, plain.id, (tx) => tables.addStatusColumn(tx, ctx, plain.id, { key: 'state', label: 'State' }, wf));
      await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [ws, uuidv7(), plain.id, wf, status.id]);
      await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'approved', $3, 'read')`, [ws, wf, plain.columns.find((c) => c.key === 'km')!.id]);
      const rowIds: string[] = [];
      for (const km of [1, 2]) rowIds.push(((await as('alice').post(`/v1/tables/${plain.id}/rows`).send({ values: { km, day: today() } })).body as { id: string }).id);
      await setState(plain, await columnPhysicalOf(adminSql, status.id), rowIds[0]!, 'approved');
      const add = await as('alice').post(`/v1/tables/${plain.id}/columns`).send(colReq('number', { key: 'allowance', calc: fuelSpec('ff_a') }));
      expect(add.status).toBe(201);
      expect(add.body).toMatchObject({ calcStatus: 'computing' });
      plain.columns.push({ key: 'allowance', id: (add.body as { id: string }).id });
      await runMaintenanceJobs(t);
      expect([await cell(plain, rowIds[0]!), await cell(plain, rowIds[1]!)]).toEqual([10, 20]);
      expect(await audits('rows.calc_backfill_skipped', plain)).toHaveLength(0);
    });

    test('re-review 2: the first fill of a second calculated column on a locked row fills ONLY that column; the first column is untouched', async () => {
      await createRule('ff2_a', FUEL(0));
      await createRule('ff2_b', FUEL(5));
      const { tbl, ids, stateCol } = await lockedTable('input', 'ff2_a', 2);
      await setState(tbl, stateCol, ids[0]!, 'approved');
      // the approved row carries a value of the first column that a recompute would change: it must stay as it is
      await adminSql(`update ${await rel(ws, tbl)} set ${await phys(tbl, 'allowance')} = 999 where id = $1`, [ids[0]]);
      const v0 = await versionOf(tbl, ids[0]!);
      const add = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key: 'bonus', calc: fuelSpec('ff2_b') }));
      expect(add.status).toBe(201);
      expect(add.body).toMatchObject({ calcStatus: 'computing' });
      tbl.columns.push({ key: 'bonus', id: (add.body as { id: string }).id });
      await runMaintenanceJobs(t);
      expect((await adminSql<{ s: string }>(`select calc_status s from data_columns where id = $1`, [tbl.columns.find((c) => c.key === 'bonus')!.id]))[0]!.s).toBe('ready');
      expect(await cell(tbl, ids[0]!, 'bonus')).toBe(15); // filled on the locked row
      expect(await cell(tbl, ids[0]!, 'allowance')).toBe(999); // the other calculated column is not touched
      expect(await cell(tbl, ids[1]!, 'bonus')).toBe(25);
      expect(await versionOf(tbl, ids[0]!)).toBeGreaterThan(v0);
      expect((await history(tbl, ids[0]!)).filter((h) => h.origin === 'recompute')).toEqual([]); // a first fill writes no history
      expect(await issuesOf(tbl, ids[0]!)).toEqual([]); // no locked_stale in place of a computing marker
      expect(await audits('rows.calc_backfill_skipped', tbl)).toHaveLength(0);
    });

    test('[security] M1: a CHANGED calc does not fill an empty cell of a frozen row (only a first fill does): left alone, locked_stale, audited', async () => {
      await createRule('m1_a', FUEL(0));
      await createRule('m1_b', FUEL(5));
      const { tbl, ids, stateCol } = await lockedTable('input', 'm1_a', 2);
      await setState(tbl, stateCol, ids[0]!, 'approved');
      const add = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key: 'bonus', calc: fuelSpec('m1_a') }));
      expect(add.status).toBe(201);
      const bonusId = (add.body as { id: string }).id;
      tbl.columns.push({ key: 'bonus', id: bonusId });
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!, 'bonus')).toBe(10);
      // the approved row's bonus is empty (an old formula gave no value), then the calc is changed
      await adminSql(`update ${await rel(ws, tbl)} set ${await phys(tbl, 'bonus')} = null where id = $1`, [ids[0]]);
      const v0 = await versionOf(tbl, ids[0]!);
      expect((await as('alice').patch(`/v1/columns/${bonusId}`).send({ calc: fuelSpec('m1_b') })).status).toBe(200);
      await runMaintenanceJobs(t);
      expect((await adminSql<{ s: string }>(`select calc_status s from data_columns where id = $1`, [bonusId]))[0]!.s).toBe('ready');
      expect(await cell(tbl, ids[0]!, 'bonus')).toBeNull(); // not filled by the new formula
      expect(await versionOf(tbl, ids[0]!)).toBe(v0);
      expect(await issuesOf(tbl, ids[0]!)).toEqual([expect.objectContaining({ kind: 'calc', key: 'bonus', code: 'locked_stale' })]);
      expect(await cell(tbl, ids[1]!, 'bonus')).toBe(25);
      const a = await audits('rows.calc_backfill_skipped', tbl);
      expect(a).toHaveLength(1);
      expect(a[0]!.data).toMatchObject({ count: 1, rowIds: [ids[0]], reason: 'state_locked', columnKey: 'bonus' });
    });

    test('[security] M (final review): clear a calc and set another: the second is NOT a first fill, a frozen empty cell stays empty (locked_stale); a brand new calc column still fills', async () => {
      await createRule('mm_a', FUEL(0));
      await createRule('mm_b', FUEL(5));
      const { tbl, ids, stateCol } = await lockedTable('input', 'mm_a', 2);
      await setState(tbl, stateCol, ids[0]!, 'approved');
      const add = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key: 'bonus', calc: fuelSpec('mm_a') }));
      expect(add.status).toBe(201);
      const bonusId = (add.body as { id: string }).id;
      tbl.columns.push({ key: 'bonus', id: bonusId });
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!, 'bonus')).toBe(10); // the new column's first fill reached the frozen row
      // clear: the cells keep their values; the frozen row's cell is then emptied (the old formula gave no value)
      expect((await as('alice').patch(`/v1/columns/${bonusId}`).send({ calc: null })).status).toBe(200);
      await adminSql(`update ${await rel(ws, tbl)} set ${await phys(tbl, 'bonus')} = null where id = $1`, [ids[0]]);
      const v0 = await versionOf(tbl, ids[0]!);
      expect((await as('alice').patch(`/v1/columns/${bonusId}`).send({ calc: fuelSpec('mm_b') })).status).toBe(200);
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!, 'bonus')).toBeNull();
      expect(await versionOf(tbl, ids[0]!)).toBe(v0);
      expect(await issuesOf(tbl, ids[0]!)).toEqual([expect.objectContaining({ kind: 'calc', key: 'bonus', code: 'locked_stale' })]);
      expect(await cell(tbl, ids[1]!, 'bonus')).toBe(25);
      // a brand new calculated column on the same table still first-fills the frozen row
      const add2 = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key: 'extra', calc: fuelSpec('mm_b') }));
      expect(add2.status).toBe(201);
      tbl.columns.push({ key: 'extra', id: (add2.body as { id: string }).id });
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!, 'extra')).toBe(15);
    });

    test('re-review 3: a chunk that rolls back once leaves no ghost or duplicate ids in the skipped audit entry', async () => {
      const ruleId = await createRule('rb_a', FUEL(0));
      const { tbl, ids, stateCol } = await lockedTable('calc', 'rb_a', 3);
      const sorted = [...ids].sort();
      for (const id of sorted) await setState(tbl, stateCol, id, 'approved');
      consumer.config = { pageSize: 100, chunkSize: 1 };
      await publishVersion(ruleId, FUEL(7), today());
      const events = t.app.get(RowEvents);
      const original = events.publishPage.bind(events);
      let calls = 0;
      jest.spyOn(events, 'publishPage').mockImplementation(((...args: Parameters<typeof original>) => {
        if (args[1]?.table?.id === tbl.id && ++calls === 2) return Promise.reject(new Error('chunk 2 rolls back once'));
        return original(...args);
      }) as never);
      await runMaintenanceJobs(t, { tolerateErrors: true });
      expect(calls).toBeGreaterThan(3); // the second chunk ran twice
      const listed = (await audits('rows.calc_recompute_skipped', tbl)).flatMap((x) => x.data.rowIds as string[]);
      expect([...listed].sort()).toEqual(sorted); // each locked row once
    });

    test('[security] H2b: restoring an archived locked row does not recompute it; an unlocked one is recomputed', async () => {
      const ruleId = await createRule('rs_a', FUEL(0));
      const { tbl, ids, stateCol } = await lockedTable('calc', 'rs_a', 2);
      await setState(tbl, stateCol, ids[0]!, 'approved');
      await adminSql(`update ${await rel(ws, tbl)} set archived_at = now() where id = any($1::uuid[])`, [ids]);
      await publishVersion(ruleId, FUEL(5), today());
      await runMaintenanceJobs(t); // archived rows are never touched
      expect([await cell(tbl, ids[0]!), await cell(tbl, ids[1]!)]).toEqual([10, 20]);
      const locked = await as('alice').post(`/v1/tables/${tbl.id}/rows/${ids[0]}/restore`).send({});
      expect(locked.status).toBe(200);
      const open = await as('alice').post(`/v1/tables/${tbl.id}/rows/${ids[1]}/restore`).send({});
      expect(open.status).toBe(200);
      expect(await cell(tbl, ids[0]!)).toBe(10); // frozen by its state: kept as approved
      expect(await issuesOf(tbl, ids[0]!)).toEqual([expect.objectContaining({ key: 'allowance', code: 'locked_stale' })]);
      expect(await cell(tbl, ids[1]!)).toBe(25); // not locked: computed on restore (Task 49)
      expect(await issuesOf(tbl, ids[1]!)).toEqual([]);
    });
  });

  // ------------------------------------------------------------------------------------------------------------- M2
  describe('M2: Explain reads row_history.rule_ref', () => {
    test('a stored value from a recorded version is explained with that version, not the one now in force', async () => {
      const ruleId = await createRule('ex_rec', FUEL(0));
      const { tbl, ids } = await fuelTable('ex_rec', [{ km: 10, day: today() }]);
      await publishVersion(ruleId, FUEL(1), today());
      await runMaintenanceJobs(t);
      expect(await cell(tbl, ids[0]!)).toBe(101);
      expect(await history(tbl, ids[0]!)).toEqual([expect.objectContaining({ rule_ref: { key: 'ex_rec', versionNo: 2 } })]);
      // v3 takes force the same day; its recompute has not run yet
      await publishVersion(ruleId, FUEL(2), today());
      const e = await explain(tbl, ids[0]!, 'allowance');
      expect(e.status).toBe(200);
      expect(e.body).toMatchObject({ stored: 101, matchesStored: true, versionSource: 'recorded', trace: { rule: { key: 'ex_rec', versionNo: 2 }, value: 101 } });
      await runMaintenanceJobs(t);
      // after v3's recompute the newest record names v3
      expect((await explain(tbl, ids[0]!, 'allowance')).body).toMatchObject({ stored: 102, matchesStored: true, versionSource: 'recorded', trace: { rule: { versionNo: 3 } } });
    });

    test('re-review 4: after a calc edit the older recorded version is not trusted: in_force, until a recompute records a newer one', async () => {
      const ruleId = await createRule('ex_edit', FUEL(0));
      const tbl = (await makeTable(ws, 'alice', `rv_ed_${++seq}`, [colReq('number', { key: 'km' }), colReq('number', { key: 'km2' }), colReq('date', { key: 'day' }), colReq('number', { key: 'allowance' })])) as T;
      const colId = tbl.columns.find((c) => c.key === 'allowance')!.id;
      await as('alice').patch(`/v1/columns/${colId}`).send({ calc: fuelSpec('ex_edit') }).expect(200);
      const id = ((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { km: 10, km2: 10, day: today() } })).body as { id: string }).id;
      await publishVersion(ruleId, FUEL(1), today());
      await runMaintenanceJobs(t);
      expect((await explain(tbl, id, 'allowance')).body).toMatchObject({ stored: 101, versionSource: 'recorded', trace: { rule: { versionNo: 2 } } });
      // the calc is edited to read another column (same rule, same value): the backfill moves nothing and records nothing
      const edit = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: { ...fuelSpec('ex_edit'), inputs: { km: { column: 'km2' } } } });
      expect({ status: edit.status, calcStatus: (edit.body as { calcStatus?: string }).calcStatus }).toEqual({ status: 200, calcStatus: 'computing' });
      await runMaintenanceJobs(t);
      expect((await explain(tbl, id, 'allowance')).body).toMatchObject({ stored: 101, matchesStored: true, versionSource: 'in_force' });
      // a recompute after the edit records again
      await publishVersion(ruleId, FUEL(2), today());
      await runMaintenanceJobs(t);
      expect((await explain(tbl, id, 'allowance')).body).toMatchObject({ stored: 102, versionSource: 'recorded', trace: { rule: { versionNo: 3 } } });
    });

    test('no recorded version (a person wrote the cell, or the first fill): the version in force on the date; a mixed recompute records none', async () => {
      const fuelId = await createRule('ex_mix_fuel', FUEL(0));
      await createRule('ex_mix_dbl', DOUBLE);
      const tbl = (await makeTable(ws, 'alice', `rv_mix_${++seq}`, [colReq('number', { key: 'km' }), colReq('date', { key: 'day' }), colReq('number', { key: 'fuel' }), colReq('number', { key: 'twice' })])) as T;
      const id = (k: string) => tbl.columns.find((c) => c.key === k)!.id;
      await as('alice').patch(`/v1/columns/${id('fuel')}`).send({ calc: fuelSpec('ex_mix_fuel') }).expect(200);
      await as('alice').patch(`/v1/columns/${id('twice')}`).send({ calc: { rule: 'ex_mix_dbl', pin: null, inputs: { qty: { column: 'fuel' } }, asOf: { column: 'day' } } }).expect(200);
      const row = ((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { km: 10, day: today() } })).body as { id: string }).id;
      // written by a person: history (if any) carries no rule_ref
      expect((await explain(tbl, row, 'fuel')).body).toMatchObject({ matchesStored: true, versionSource: 'in_force' });
      await publishVersion(fuelId, FUEL(1), today());
      await runMaintenanceJobs(t);
      // fuel moved and so did twice (another rule): the entry of this recompute names no single version
      const h = (await history(tbl, row)).filter((x) => x.origin === 'recompute');
      expect(h).toHaveLength(1);
      expect(h[0]!.rule_ref).toBeNull();
      expect(await cell(tbl, row, 'fuel')).toBe(101);
      expect(await cell(tbl, row, 'twice')).toBe(202);
      expect((await explain(tbl, row, 'fuel')).body).toMatchObject({ matchesStored: true, versionSource: 'in_force', trace: { rule: { key: 'ex_mix_fuel', versionNo: 2 } } });
      expect((await explain(tbl, row, 'twice')).body).toMatchObject({ matchesStored: true, versionSource: 'in_force' });
    });
  });

  // ------------------------------------------------------------------------------------------------------------- M3
  test('[security] M3: the table rules route leaves out a check that reads (by mapping, by name) or names a column the caller cannot see', async () => {
    for (const key of ['chk_pos', 'chk_pos2']) await createRule(key, key === 'chk_pos' ? { ...POSITIVE, inputs: { val: { type: 'number', required: true } }, body: { '>': [{ var: 'val' }, 0] }, tests: [{ name: 'one', input: { val: 1 }, expect: true }] } : POSITIVE);
    const tbl = (await makeTable(ws, 'alice', `rv_chk_${++seq}`, [colReq('number', { key: 'price' }), colReq('number', { key: 'secret' })])) as T;
    const checks = [
      // mapped to the hidden column
      { key: 'by_map', label: 'a', rule: 'chk_pos', severity: 'warn', message: 'must be above 0', columns: ['price'], inputs: { val: { column: 'secret' } } },
    ];
    expect((await as('alice').patch(`/v1/tables/${tbl.id}`).send({ checks })).status).toBe(200);
    const open = await as('carol').get(`/v1/tables/${tbl.id}/rules`);
    expect((open.body as { rules: { key: string }[] }).rules.map((r) => r.key)).toEqual(['chk_pos']); // nothing hidden yet
    await setColumnLevel(ws, tbl.id, 'secret', 'member', 'hidden');
    try {
      const mine = await as('carol').get(`/v1/tables/${tbl.id}/rules`);
      expect(mine.status).toBe(200);
      expect((mine.body as { rules: unknown[] }).rules).toEqual([]); // the check reads a hidden column: its rule is not listed
      expect(((await as('alice').get(`/v1/tables/${tbl.id}/rules`)).body as { rules: unknown[] }).rules).toHaveLength(1);
      // bound by name: the rule declares `secret` and the check maps nothing
      expect((await as('alice').patch(`/v1/tables/${tbl.id}`).send({ checks: [{ key: 'by_name', label: 'b', rule: 'chk_pos2', severity: 'warn', message: 'must be above 0', columns: ['price'], inputs: {} }] })).status).toBe(200);
      const byName = await as('carol').get(`/v1/tables/${tbl.id}/rules`);
      expect((byName.body as { rules: unknown[] }).rules).toEqual([]);
      expect(((await as('alice').get(`/v1/tables/${tbl.id}/rules`)).body as { rules: unknown[] }).rules).toHaveLength(1);
      // a check that names the hidden column
      expect((await as('alice').patch(`/v1/tables/${tbl.id}`).send({ checks: [{ key: 'named', label: 'c', rule: 'chk_pos', severity: 'warn', message: 'must be above 0', columns: ['secret'], inputs: { val: { column: 'price' } } }] })).status).toBe(200);
      expect(((await as('carol').get(`/v1/tables/${tbl.id}/rules`)).body as { rules: unknown[] }).rules).toEqual([]);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2`, [ws, tbl.id]);
    }
  });

  // ------------------------------------------------------------------------------------------------------------- M4
  test('M4: a second publish while the first run is part-way: the rows end on the second version, nothing fails', async () => {
    const ruleId = await createRule('mid', FUEL(0));
    const { tbl, ids } = await fuelTable('mid', Array.from({ length: 6 }, (_, i) => ({ km: i + 1, day: today() })));
    consumer.config = { pageSize: 100, chunkSize: 2 };
    await publishVersion(ruleId, FUEL(1), today());
    let again = false;
    consumer.hooks.afterChunk = async () => {
      if (again) return;
      again = true;
      await publishVersion(ruleId, FUEL(2), today());
    };
    await runMaintenanceJobs(t);
    expect(again).toBe(true);
    for (const [i, id] of ids.entries()) expect(await cell(tbl, id)).toBe((i + 1) * 10 + 2);
    const jobs = await adminSql<{ status: string }>(`select status from public.jobs where kind = 'calc_recompute' and payload ->> 'tableId' = $1`, [tbl.id]);
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    expect(jobs.every((j) => j.status === 'done')).toBe(true);
    for (const id of ids) expect(await issuesOf(tbl, id)).toEqual([]);
  });

  test('M4: a malformed message is dropped with no effect: no write, no audit, nothing enqueued, a stale cell stays stale', async () => {
    const ruleId = await createRule('mal', FUEL(0));
    const { tbl, ids } = await fuelTable('mal', [{ km: 1, day: today() }]);
    await adminSql(`update ${await rel(ws, tbl)} set ${await phys(tbl, 'allowance')} = 999 where id = $1`, [ids[0]]); // a recompute that ran would give 10
    void ruleId;
    const before = { v: await versionOf(tbl, ids[0]!), jobs: Number((await adminSql<{ n: string }>(`select count(*) n from public.jobs where workspace_id = $1`, [ws]))[0]!.n) };
    const bad = [
      { tableId: tbl.id, columnKey: 'allowance', fromDate: 'not-a-date', calcHash: null, afterId: null },
      { tableId: tbl.id, columnKey: 'allowance', fromDate: null, calcHash: 'zz', afterId: null },
      { tableId: tbl.id, columnKey: 'allowance', fromDate: null, calcHash: null, afterId: 'x; drop table t' },
      { tableId: tbl.id, columnKey: '', fromDate: null, calcHash: null, afterId: null },
      'text',
    ];
    for (const payload of bad) {
      const msg = { workspaceId: ws, kind: 'calc_recompute', jobId: uuidv7(), idempotencyKey: `bad-${Math.random()}`, depth: 0, rootRunId: null, payload };
      await expect(consumer.perform({ requestHash: 'x', idempotent: true, msg }, run('bad'))).resolves.toBeUndefined();
    }
    expect(await cell(tbl, ids[0]!)).toBe(999);
    expect(await versionOf(tbl, ids[0]!)).toBe(before.v);
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from public.jobs where workspace_id = $1`, [ws]))[0]!.n)).toBe(before.jobs);
    expect(await audits('rows.calc_recompute_skipped', tbl)).toHaveLength(0);
    // the same message, well formed, does fix it (the drop was the malformation, not the setup)
    const good = { workspaceId: ws, kind: 'calc_recompute', jobId: uuidv7(), idempotencyKey: 'good', depth: 0, rootRunId: null, payload: { tableId: tbl.id, columnKey: 'allowance', fromDate: null, ruleKey: null, versionNo: null, calcHash: null, afterId: null } };
    await consumer.perform({ requestHash: 'x', idempotent: true, msg: good }, run('good'));
    expect(await cell(tbl, ids[0]!)).toBe(10);
  });

  // ------------------------------------------------------------------------------------------------------------- L2
  describe('L2: audit entries and the job ledger carry a failure class, never its text', () => {
    const pgLike = (): Error => Object.assign(new Error('duplicate key value violates unique constraint "x_key" DETAIL: Key (c_1)=(top-secret-cell-value) already exists.'), { code: '23505' });

    test('calc_recompute_failed names the class of the failure', async () => {
      const ruleId = await createRule('l2_rec', FUEL(0));
      const { tbl } = await fuelTable('l2_rec', [{ km: 1, day: today() }]);
      await publishVersion(ruleId, FUEL(4), today());
      failCalcStepFor(t.app.get(CalcStep, { strict: false }), tbl.id, pgLike());
      await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
      const a = await audits('column.calc_recompute_failed', tbl);
      expect(a).toHaveLength(1);
      expect(a[0]!.data.reason).toBe('calc_recompute_failed (pg_23505)');
      const ledger = await adminSql<{ last_error: string | null }>(`select last_error from public.jobs where kind = 'calc_recompute' and payload ->> 'tableId' = $1`, [tbl.id]);
      expect(JSON.stringify([a, ledger])).not.toContain('top-secret-cell-value');
    });

    test('calc_failed (backfill) names the class of the failure too', async () => {
      await createRule('l2_bf', FUEL(0));
      const tbl = (await makeTable(ws, 'alice', `rv_l2_${++seq}`, [colReq('number', { key: 'km' }), colReq('date', { key: 'day' }), colReq('number', { key: 'allowance' })])) as T;
      await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { km: 1, day: today() } }).expect(201);
      const colId = tbl.columns.find((c) => c.key === 'allowance')!.id;
      expect((await as('alice').patch(`/v1/columns/${colId}`).send({ calc: fuelSpec('l2_bf') })).body).toMatchObject({ calcStatus: 'computing' });
      failCalcStepFor(t.app.get(CalcStep, { strict: false }), tbl.id, new PlatformError('not_ready', 'The rule runner is not available'));
      await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
      const a = await adminSql<{ data: { reason: string } }>(`select data from audit_log where workspace_id = $1 and action = 'column.calc_failed' and target_id = $2`, [ws, colId]);
      expect(a).toHaveLength(1);
      expect(a[0]!.data.reason).toBe('calc_backfill_failed (not_ready)');
      expect(JSON.stringify(a)).not.toContain('runner');
    });
  });
});
