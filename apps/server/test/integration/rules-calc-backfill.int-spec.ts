import { RuleDetailDTOSchema } from '@wb/types';
import { PlatformError } from '../../src/common/errors';
import { DbService } from '../../src/db/db.service';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { CalcBackfillConsumer } from '../../src/modules/tables/ddl/calc-backfill.consumer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { runMaintenanceJobs } from '../support/jobs';
import { columnPhysicalOf, relOf } from '../support/physical';

// Track R Task 49, Opus review fixes: archived rows, restore, the time budget and the durable cursor, narrow history,
// the run identity, an archived table, and the writer's refusal of skipHistory outside a recompute.
const PAST = '2020-01-01';
const SYSTEM = { kind: 'system' as const, userId: null, roles: [] as string[], attributes: {} };

describe('[rules] calc_backfill review fixes (Track R Task 49)', () => {
  jest.setTimeout(240_000);
  let t: TestApp;
  let ws: string;
  let consumer: CalcBackfillConsumer;
  const hex = (id: string) => id.replace(/-/g, '');

  beforeAll(async () => {
    t = await createTestApp();
    consumer = t.app.get(CalcBackfillConsumer, { strict: false });
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    await publishInc('inc', 1);
    await publishInc('inc10', 10);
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

  async function publishInc(key: string, by: number): Promise<void> {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    const body = {
      inputs: { val: { type: 'number', required: true } },
      params: {},
      body: { '+': [{ var: 'val' }, by] },
      output: { type: 'number' },
      tests: [{ name: 'one', input: { val: 1 }, expect: 1 + by }],
    };
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: PAST }).expect(201);
  }

  const spec = (rule: string) => ({ rule, pin: null, inputs: { val: { column: 'km' } }, asOf: null });
  type T = { id: string; columns: { key: string; id: string }[] };
  const rel = (tbl: T): Promise<string> => relOf(adminSql, tbl.id);
  const phys = (tbl: T, key: string): Promise<string> => columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === key)!.id);

  async function seeded(key: string, n: number, extra: ReturnType<typeof colReq>[] = []): Promise<T> {
    const tbl = await makeTable(ws, 'alice', key, [colReq('number', { key: 'km' }), ...extra]);
    await adminSql(`insert into ${await rel(tbl)} (id, ${await phys(tbl, 'km')}) select gen_random_uuid(), i from generate_series(1, $1::int) i`, [n]);
    await adminSql(`delete from public.row_history where table_id = $1`, [tbl.id]);
    return tbl;
  }
  const addCalc = async (tbl: T, rule = 'inc', key = 'plus') => {
    const r = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key, calc: spec(rule) }));
    expect({ status: r.status, calcStatus: (r.body as { calcStatus?: string }).calcStatus }).toEqual({ status: 201, calcStatus: 'computing' });
    return (r.body as { id: string }).id;
  };
  const statusOf = async (columnId: string) => (await adminSql<{ s: string | null }>(`select calc_status s from data_columns where id = $1`, [columnId]))[0]?.s;
  const filled = async (tbl: T, columnId: string) => adminSql<{ km: string; v: string | null }>(`select ${await phys(tbl, 'km')}::text km, ${await columnPhysicalOf(adminSql, columnId)}::text v from ${await rel(tbl)} order by ${await phys(tbl, 'km')}`);
  const histories = (tbl: T) => adminSql<{ origin: string; rule_ref: { key: string; versionNo: number } | null; changes: { column: string }[] }>(`select origin, rule_ref, changes from public.row_history where table_id = $1 order by created_at`, [tbl.id]);
  const jobs = (columnId: string) => adminSql<{ status: string; last_error: string | null; payload: { afterId: string | null } }>(`select status, last_error, payload from public.jobs where kind = 'calc_backfill' and payload ->> 'columnId' = $1 order by created_at`, [columnId]);
  const audits = (columnId: string, action: string) => adminSql(`select 1 from audit_log where workspace_id = $1 and action = $2 and target_id = $3`, [ws, action, columnId]);
  const cellsOk = (cells: { km: string; v: string | null }[], by = 1) => cells.every((c) => Number(c.v) === Number(c.km) + by);

  // ---- C1 archived rows ----
  test('an archived row does not fail the backfill: it is skipped, the rest fill, the column is ready', async () => {
    const tbl = await seeded('bfr_archived', 6);
    await adminSql(`update ${await rel(tbl)} set archived_at = now() where ${await phys(tbl, 'km')} = 3`);
    const colId = await addCalc(tbl);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    const cells = await filled(tbl, colId);
    expect(cells.filter((c) => c.km !== '3').every((c) => Number(c.v) === Number(c.km) + 1)).toBe(true);
    expect(cells.find((c) => c.km === '3')!.v).toBeNull();
  });

  test('a table with only archived rows has nothing to fill: ready at once, no job', async () => {
    const tbl = await seeded('bfr_all_archived', 3);
    await adminSql(`update ${await rel(tbl)} set archived_at = now()`);
    const r = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key: 'plus', calc: spec('inc') }));
    expect({ status: r.status, calcStatus: (r.body as { calcStatus?: string }).calcStatus }).toEqual({ status: 201, calcStatus: 'ready' });
    expect(await jobs((r.body as { id: string }).id)).toEqual([]);
  });

  test('restoring a row that was archived during the backfill computes its calculated cells', async () => {
    const tbl = await seeded('bfr_restore', 4);
    await adminSql(`update ${await rel(tbl)} set archived_at = now() where ${await phys(tbl, 'km')} = 2`);
    const colId = await addCalc(tbl);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    const id = (await adminSql<{ id: string }>(`select id from ${await rel(tbl)} where ${await phys(tbl, 'km')} = 2`))[0]!.id;
    const r = await as('alice').post(`/v1/tables/${tbl.id}/rows/${id}/restore`).send({});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ values: { km: 2, plus: 3 } });
    expect(cellsOk(await filled(tbl, colId))).toBe(true);
  });

  // ---- C2 time budget and durable cursor ----
  test('the defaults: 5,000 ids a page, 100 rows a transaction, a 25 s budget', () => {
    expect(consumer.config).toEqual({ pageSize: 5_000, chunkSize: 100, budgetMs: 25_000 });
  });

  test('a message stops starting chunks past its time budget and enqueues the rest from the last finished id', async () => {
    consumer.config = { pageSize: 100, chunkSize: 10, budgetMs: 25_000 };
    let clock = 0;
    consumer.hooks.now = () => clock;
    consumer.hooks.beforeChunk = async () => {
      clock += 10_000; // each chunk "takes" 10 s: the 4th chunk of a message is not started
    };
    const tbl = await seeded('bfr_budget', 40);
    const colId = await addCalc(tbl);
    const written: string[][] = [];
    consumer.hooks.afterChunk = async (ids) => void written.push(ids);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    const list = await jobs(colId);
    expect(list.map((j) => j.status)).toEqual(['done', 'done']);
    expect(written.map((w) => w.length)).toEqual([10, 10, 10, 10]);
    expect(list[1]!.payload.afterId).toBe(written[2]![9]);
    expect(cellsOk(await filled(tbl, colId))).toBe(true);
  });

  test('a message that dies part-way resumes from its last finished chunk, not from the start of the page', async () => {
    consumer.config = { pageSize: 100, chunkSize: 5, budgetMs: 25_000 };
    const tbl = await seeded('bfr_cursor', 20);
    const colId = await addCalc(tbl);
    const write = jest.spyOn(t.app.get(RowWriter), 'write');
    let n = 0;
    consumer.hooks.afterChunk = async () => {
      if (++n === 2) throw new Error('worker died');
    };
    await runMaintenanceJobs(t, { tolerateErrors: true });
    expect(await statusOf(colId)).toBe('ready');
    expect(write).toHaveBeenCalledTimes(20); // two chunks before the crash, the other two after: nothing redone
    expect(cellsOk(await filled(tbl, colId))).toBe(true);
  });

  // ---- C3 narrow history ----
  test('first fill: no history rows', async () => {
    const tbl = await seeded('bfr_first', 5);
    const colId = await addCalc(tbl);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    expect(await histories(tbl)).toEqual([]);
  });

  test('a formula change records history with the rule version it applied', async () => {
    const tbl = await seeded('bfr_formula', 4);
    const colId = await addCalc(tbl, 'inc');
    await runMaintenanceJobs(t);
    expect(await histories(tbl)).toEqual([]);
    expect((await as('alice').patch(`/v1/columns/${colId}`).send({ calc: spec('inc10') })).status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    const h = await histories(tbl);
    expect(h).toHaveLength(4);
    expect(h.every((x) => x.origin === 'recompute' && x.rule_ref?.key === 'inc10' && x.rule_ref.versionNo === 1)).toBe(true);
    expect(cellsOk(await filled(tbl, colId), 10)).toBe(true);
  });

  test('a column that already holds data and becomes calculated records history', async () => {
    const tbl = await seeded('bfr_convert', 3, [colReq('number', { key: 'plus' })]);
    await adminSql(`update ${await rel(tbl)} set ${await phys(tbl, 'plus')} = 1000`);
    await adminSql(`delete from public.row_history where table_id = $1`, [tbl.id]);
    const colId = tbl.columns.find((c) => c.key === 'plus')!.id;
    const r = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: spec('inc') });
    expect({ status: r.status, calcStatus: (r.body as { calcStatus?: string }).calcStatus }).toEqual({ status: 200, calcStatus: 'computing' });
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
    const h = await histories(tbl);
    expect(h).toHaveLength(3);
    expect(h.every((x) => x.changes.some((c) => c.column === 'plus') && x.rule_ref?.key === 'inc')).toBe(true);
  });

  test('a sibling calculated column that the pass changes is recorded; the first-filled one alone is not', async () => {
    const tbl = await seeded('bfr_sibling', 3);
    const first = await addCalc(tbl, 'inc', 'plus');
    await runMaintenanceJobs(t);
    await adminSql(`update ${await rel(tbl)} set ${await columnPhysicalOf(adminSql, first)} = 999`); // a stale sibling
    await adminSql(`delete from public.row_history where table_id = $1`, [tbl.id]);
    const second = await addCalc(tbl, 'inc10', 'plus2');
    await runMaintenanceJobs(t);
    expect(await statusOf(second)).toBe('ready');
    const h = await histories(tbl);
    expect(h).toHaveLength(3);
    expect(h.every((x) => x.origin === 'recompute' && x.changes.some((c) => c.column === 'plus'))).toBe(true);
    // two rules moved cells of the same row: no single rule to name
    expect(h.every((x) => x.rule_ref === null)).toBe(true);
    expect(cellsOk(await filled(tbl, first))).toBe(true);
  });

  test('RowWriter refuses skipHistory unless the origin is recompute', async () => {
    const tbl = await seeded('bfr_refuse', 1);
    const id = (await adminSql<{ id: string }>(`select id from ${await rel(tbl)}`))[0]!.id;
    const db = t.app.get(DbService);
    const writer = t.app.get(RowWriter);
    const run = (origin: 'api' | 'ui') =>
      db.withWorker(ws, 'req-skip', async (tx) => {
        const meta = await t.app.get(TableCatalog).load(tx, tbl.id, { workspaceId: ws });
        return writer.write(tx, meta, id, { km: 77 }, origin, SYSTEM, { skipHistory: await phys(tbl, 'km') } as never);
      });
    await expect(run('api')).rejects.toBeInstanceOf(PlatformError);
    await expect(run('ui')).rejects.toBeInstanceOf(PlatformError);
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from ${await rel(tbl)} where ${await phys(tbl, 'km')} = 77`))[0]!.n)).toBe(0);
  });

  // ---- M2 / M3 run identity ----
  test('A -> B -> A: the first run of A cannot mark the column ready', async () => {
    consumer.config = { pageSize: 100, chunkSize: 5, budgetMs: 25_000 };
    const tbl = await seeded('bfr_aba', 10);
    const colId = await addCalc(tbl, 'inc');
    const [first] = await jobs(colId);
    const [row] = await adminSql<{ payload: unknown; idempotency_key: string }>(`select payload, idempotency_key from public.jobs where kind = 'calc_backfill' and payload ->> 'columnId' = $1`, [colId]);
    expect((await as('alice').patch(`/v1/columns/${colId}`).send({ calc: spec('inc10') })).status).toBe(200);
    expect((await as('alice').patch(`/v1/columns/${colId}`).send({ calc: spec('inc') })).status).toBe(200);
    expect(first).toBeDefined();
    const maxId = (await adminSql<{ id: string }>(`select id from ${await rel(tbl)} order by id desc limit 1`))[0]!.id;
    const msg = { workspaceId: ws, kind: 'calc_backfill', jobId: '0199a0b2-7c1e-7d3a-9f00-0000000000cc', idempotencyKey: row!.idempotency_key, depth: 0, rootRunId: null, payload: { ...(row!.payload as object), afterId: maxId } };
    const run = { msgId: 'x', attempt: 1, queue: 'wb_maintenance' as const, requestId: 'old-run', idempotencyKey: 'old-run', signal: new AbortController().signal };
    await consumer.perform({ requestHash: 'x', idempotent: true, msg } as never, run); // the old run's empty last page
    expect(await statusOf(colId)).toBe('computing');
    // a drain ends when a round claims nothing: a message held by another process draining the same queue is claimed later
    // (a timing race, not a consumer bug), so drain again until the run is done instead of asserting after one pass
    for (let i = 0; i < 20 && (await statusOf(colId)) !== 'ready'; i++) {
      await runMaintenanceJobs(t);
      if ((await statusOf(colId)) !== 'ready') await new Promise((r) => setTimeout(r, 500));
    }
    expect(await statusOf(colId)).toBe('ready');
    expect(cellsOk(await filled(tbl, colId))).toBe(true);
  });

  test('saving an unchanged spec while the column is computing reuses the running chain', async () => {
    const tbl = await seeded('bfr_resave', 5);
    const colId = await addCalc(tbl);
    const r = await as('alice').patch(`/v1/columns/${colId}`).send({ calc: spec('inc') });
    expect({ http: r.status, calcStatus: (r.body as { calcStatus?: string }).calcStatus }).toEqual({ http: 200, calcStatus: 'computing' });
    expect(await jobs(colId)).toHaveLength(1);
    await runMaintenanceJobs(t);
    expect(await statusOf(colId)).toBe('ready');
  });

  // ---- M5 ----
  test('an archived table stops the run quietly: no failed status, no audit, the jobs end done', async () => {
    consumer.config = { pageSize: 100, chunkSize: 5, budgetMs: 25_000 };
    const tbl = await seeded('bfr_tbl_archived', 12);
    const colId = await addCalc(tbl);
    let archived = false;
    consumer.hooks.afterChunk = async () => {
      if (archived) return;
      archived = true;
      expect((await as('alice').post(`/v1/tables/${tbl.id}/archive`).send({})).status).toBe(200);
    };
    await runMaintenanceJobs(t);
    expect((await jobs(colId)).every((j) => j.status === 'done')).toBe(true);
    expect(await statusOf(colId)).toBe('computing');
    expect(await audits(colId, 'column.calc_failed')).toHaveLength(0);
  });
});
