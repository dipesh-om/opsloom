import type { ColumnDTO, RowDTO, TableDTO } from '@wb/types';
import type { PoolClient } from 'pg';
import { COMMIT_LSN } from '../../src/common/db/commit-lsn.port';
import { ReplicaRouter } from '../../src/db/replica-router';
import { DdlPool } from '../../src/db/ddl-pool';
import { IndexBuilder } from '../../src/modules/tables/ddl/index-builder';
import { TypeBackfillConsumer, TypeChangeConfig } from '../../src/modules/tables/ddl/type-backfill.consumer';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { columnPhysicalOf, dataSchemaOf, physicalOf, relOf } from '../support/physical';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { HookedDdlPool } from '../support/ddl-hooks';
import { adminClient, adminSql, adminTx } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { readQueue, runMaintenanceJobs } from '../support/jobs';

// Task 15a (Rev 7 H5, Rev 7b F3/F11): safe DDL — index_status, build_index jobs on the session-mode DDL pool,
// the flagged USING INDEX constraint attach. The replica router is a script-driven fake (no replica on the local stack).

jest.setTimeout(120_000);

/** `replayedPast` answers from a script (then `true`), recording every call. */
class ScriptedRouter {
  script: boolean[] = [];
  calls: string[] = [];
  async replayedPast(lsn: string): Promise<boolean> {
    this.calls.push(lsn);
    return this.script.length > 0 ? (this.script.shift() as boolean) : true;
  }
}

/** The commit-LSN seam, real (the primary's current WAL position) unless `none` (N's request-scoped value in a job). */
class SwitchableLsn {
  none = false;
  async lastCommitLsn(): Promise<string | null> {
    if (this.none) return null;
    return (await adminSql<{ lsn: string }>(`select pg_current_wal_lsn()::text lsn`))[0].lsn;
  }
}

const router = new ScriptedRouter();
const lsnPort = new SwitchableLsn();
const fakeAccess = new FakeRowAccess();
let t: TestApp;
let builder: IndexBuilder;
const pool = new HookedDdlPool();
let backfill: TypeBackfillConsumer;
let typeCfg: TypeChangeConfig;
let ws: string;

beforeAll(async () => {
  t = await createTestApp({ providers: [fakeAccess.provider(), { provide: COMMIT_LSN, useValue: lsnPort }, { provide: DdlPool, useValue: pool.pool }] });
  fakeAccess.delegateTo(t.app.get(AccessService));
  jest.spyOn(t.app.get(ReplicaRouter), 'replayedPast').mockImplementation((lsn) => router.replayedPast(lsn));
  builder = t.app.get(IndexBuilder);
  backfill = t.app.get(TypeBackfillConsumer);
  typeCfg = t.app.get(TypeChangeConfig);
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});
beforeEach(() => {
  // fast test timings: no 1.1 s router-cache wait, a single replay check per delivery
  builder.config = { flagWaitMs: 0, replayPollMs: 5, replayTimeoutMs: 0 };
  builder.hooks = {};
  pool.hooks = {};
  backfill.config = { batchSize: 5_000, chunkSize: 500 };
  backfill.hooks = {};
  typeCfg.warnRows = 100_000;
  router.script = [];
  router.calls = [];
  lsnPort.none = false;
});

const hex = (id: string): string => id.replace(/-/g, '');
const qualified = (tbl: TableDTO): Promise<string> => relOf(adminSql, tbl.id);
let seq = 0;
const key = (p: string): string => `${p}_${++seq}`;

async function getColumn(tbl: TableDTO, id: string): Promise<ColumnDTO> {
  const r = await as('bob').get(`/v1/tables/${tbl.id}`);
  return (r.body as TableDTO).columns.find((c) => c.id === id) as ColumnDTO;
}

async function addColumnAs(tbl: TableDTO, req: ReturnType<typeof colReq>): Promise<ColumnDTO> {
  const r = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send(req);
  expect(r.status).toBe(201);
  return r.body as ColumnDTO;
}

async function makeRow(tbl: TableDTO, values: Record<string, unknown>): Promise<RowDTO> {
  const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values });
  expect(r.status).toBe(201);
  return r.body as RowDTO;
}

/** Kinds of the per-type indexes (`ix_<hex>_{b|trgm|gin}`) a column carries, sorted. */
async function indexKinds(tbl: TableDTO, columnId: string): Promise<string[]> {
  const rows = await adminSql<{ indexname: string }>(`select indexname from pg_indexes where schemaname = $1 and tablename = $2 and indexname like $3`, [
    dataSchemaOf(ws),
    await physicalOf(adminSql, tbl.id),
    `ix\\_${hex(columnId)}\\_%`,
  ]);
  const map: Record<string, string> = { b: 'btree', trgm: 'trgm', gin: 'gin' };
  return rows.map((r) => map[r.indexname.split('_').pop() as string]).sort();
}

const invalidIndexes = async (tbl: TableDTO) =>
  adminSql(`select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass and not i.indisvalid`, [await qualified(tbl)]);

const auditActions = async (targetId: string): Promise<string[]> =>
  (await adminSql<{ action: string }>(`select action from public.audit_log where workspace_id = $1 and target_id = $2 order by created_at, id`, [ws, targetId])).map((r) => r.action);

const flagOf = async (tbl: TableDTO): Promise<boolean> =>
  (await adminSql<{ f: boolean }>(`select ddl_in_progress f from public.data_tables where id = $1`, [tbl.id]))[0].f;

const constraintOf = async (name: string) => adminSql(`select contype from pg_constraint where conname = $1`, [name]);

async function tableWithRows(prefix: string, columns: ReturnType<typeof colReq>[], rows: Record<string, unknown>[]): Promise<TableDTO> {
  const tbl = await makeTable(ws, 'bob', key(prefix), columns);
  for (const v of rows) await makeRow(tbl, v);
  return tbl;
}

describe('[tables] online index builds (Rev 7 H5)', () => {
  test('addColumn on an empty table builds indexes synchronously', async () => {
    const tbl = await makeTable(ws, 'bob', key('empty_t'), [colReq('text')]);
    const c = tbl.columns.find((x) => x.key === 'text')!;
    expect(c.indexStatus).toBe('ready');
    expect(await indexKinds(tbl, c.id)).toEqual(['btree', 'trgm']);
  });

  test('addColumn on a table with rows returns pending; build_index makes it ready with valid indexes', async () => {
    const tbl = await tableWithRows('rows_t', [colReq('text', { key: 'name' })], Array.from({ length: 10 }, (_, i) => ({ name: `n${i}` })));
    const c = await addColumnAs(tbl, colReq('number', { key: 'qty' }));
    expect(c.indexStatus).toBe('pending');
    expect(await indexKinds(tbl, c.id)).toEqual([]);
    const jobs = (await readQueue('wb_maintenance')).filter((m) => m.kind === 'build_index' && (m.payload as { columnId: string }).columnId === c.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].idempotencyKey).toMatch(new RegExp(`^build_index:${c.id}:\\d+$`));
    expect(jobs[0].payload).toMatchObject({ tableId: tbl.id, columnId: c.id, indexes: [{ unique: false }] });

    await runMaintenanceJobs(t);
    expect((await getColumn(tbl, c.id)).indexStatus).toBe('ready');
    expect(await indexKinds(tbl, c.id)).toEqual(['btree']);
    expect(await adminSql(`select bool_and(indisvalid) v from pg_index where indrelid = $1::regclass`, [await qualified(tbl)])).toEqual([{ v: true }]);
  });

  test('a row written while the build is pending keeps working (the column is a plain nullable column)', async () => {
    const tbl = await tableWithRows('rows_w', [colReq('text', { key: 'name' })], [{ name: 'a' }]);
    const c = await addColumnAs(tbl, colReq('number', { key: 'qty' }));
    const row = await makeRow(tbl, { name: 'b', qty: 3 });
    expect(row.values.qty).toBe(3);
    await runMaintenanceJobs(t);
    expect((await getColumn(tbl, c.id)).indexStatus).toBe('ready');
  });

  test('setUnique on a non-empty table: pre-check while pending, database constraint once ready', async () => {
    const tbl = await tableWithRows('uniq_t', [colReq('number', { key: 'code' })], [{ code: 1 }, { code: 2 }]);
    const code = tbl.columns.find((c) => c.key === 'code')!;
    const existing = await makeRow(tbl, { code: 3 });
    const r = await as('bob').put(`/v1/columns/${code.id}/unique`).send({ value: true });
    expect(r.body.applied).toBe(true);
    expect((await getColumn(tbl, code.id)).indexStatus).toBe('pending');

    const dup = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { code: 3 } });
    expect(dup.status).toBe(422);
    expect(dup.body.details.errors.code).toBe(`Already used by ${existing.displayId}`);

    await runMaintenanceJobs(t);
    expect((await getColumn(tbl, code.id)).indexStatus).toBe('ready');
    expect(await constraintOf(`uq_${hex(code.id)}`)).toEqual([{ contype: 'u' }]);

    // enforced by the database now, and still mapped to the friendly message (the index took the constraint's name)
    const again = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { code: 3 } });
    expect(again.status).toBe(422);
    expect(again.body.details.errors.code).toBe(`Already used by ${existing.displayId}`);

    // turning unique off drops the constraint together with its index
    expect((await as('bob').put(`/v1/columns/${code.id}/unique`).send({ value: false })).body.applied).toBe(true);
    expect(await constraintOf(`uq_${hex(code.id)}`)).toEqual([]);
  });

  test('a text unique column keeps its expression index alone (no constraint attach, no flag)', async () => {
    const tbl = await tableWithRows('uniq_txt', [colReq('text', { key: 'sku' })], [{ sku: 'A' }, { sku: 'B' }]);
    const sku = tbl.columns.find((c) => c.key === 'sku')!;
    expect((await as('bob').put(`/v1/columns/${sku.id}/unique`).send({ value: true })).body.applied).toBe(true);
    await runMaintenanceJobs(t);
    expect((await getColumn(tbl, sku.id)).indexStatus).toBe('ready');
    expect(await constraintOf(`uq_${hex(sku.id)}`)).toEqual([]);
    expect(await adminSql(`select indexdef from pg_indexes where indexname = $1`, [`ux_${hex(sku.id)}`])).toEqual([
      { indexdef: expect.stringContaining('lower(btrim(') },
    ]);
    expect(await flagOf(tbl)).toBe(false);
    expect(router.calls).toEqual([]);
  });

  test('a duplicate that slips in during the build fails it cleanly', async () => {
    const tbl = await tableWithRows('uniq_dup', [colReq('number', { key: 'code' })], [{ code: 1 }, { code: 2 }]);
    const col = tbl.columns.find((c) => c.key === 'code')!;
    expect((await as('bob').put(`/v1/columns/${col.id}/unique`).send({ value: true })).body.applied).toBe(true);
    await adminTx(async (query) => {
      await query('set local session_replication_role = replica');
      await query(`insert into ${await qualified(tbl)} (${quoteIdent(await columnPhysicalOf(adminSql, col.id))}) values (1)`);
    });
    await runMaintenanceJobs(t);
    expect(await getColumn(tbl, col.id)).toMatchObject({ indexStatus: 'failed', unique: false });
    expect(await invalidIndexes(tbl)).toEqual([]);
    expect(await auditActions(col.id)).toContain('column.unique_failed');
    const audit = await adminSql<{ data: { violators: unknown[] } }>(
      `select data from public.audit_log where workspace_id = $1 and target_id = $2 and action = 'column.unique_failed'`,
      [ws, col.id],
    );
    expect(audit[0].data.violators.length).toBeGreaterThan(0);
    expect(audit[0].data.violators.length).toBeLessThanOrEqual(20);
    expect(await flagOf(tbl)).toBe(false);
  });

  test('an interrupted concurrent build leaves no INVALID index and the retry succeeds', async () => {
    const tbl = await tableWithRows('interrupt', [colReq('text', { key: 'name' })], [{ name: 'a' }, { name: 'b' }]);
    const c = await addColumnAs(tbl, colReq('number', { key: 'qty' }));
    // an INVALID leftover under the very name the build will use: a UNIQUE concurrent build over duplicate values fails
    // and leaves its index INVALID (what a cancelled CREATE INDEX CONCURRENTLY leaves)
    const cc = quoteIdent(await columnPhysicalOf(adminSql, c.id));
    const idx = `ix_${hex(c.id)}_b`;
    await adminTx(async (query) => {
      await query('set local session_replication_role = replica');
      await query(`update ${await qualified(tbl)} set ${cc} = 5`);
    });
    await expect(adminSql(`create unique index concurrently ${quoteIdent(idx)} on ${await qualified(tbl)} (${cc})`)).rejects.toMatchObject({ code: '23505' });
    await adminTx(async (query) => {
      await query('set local session_replication_role = replica');
      await query(`update ${await qualified(tbl)} set ${cc} = null`);
    });
    expect((await invalidIndexes(tbl)).length).toBe(1);

    let thrown = false;
    builder.hooks.afterStatement = async () => {
      if (thrown) return;
      thrown = true;
      throw new Error('boom: interrupted after CREATE');
    };
    await runMaintenanceJobs(t, { tolerateErrors: true, maxDeliveries: 1 });
    expect((await getColumn(tbl, c.id)).indexStatus).toBe('building');
    await runMaintenanceJobs(t);
    expect(await getColumn(tbl, c.id)).toMatchObject({ indexStatus: 'ready' });
    expect(await invalidIndexes(tbl)).toEqual([]);
    expect(await indexKinds(tbl, c.id)).toEqual(['btree']);
  });

  test('build_index runs its CREATE INDEX CONCURRENTLY with no transaction open', async () => {
    const tbl = await tableWithRows('noxact', [colReq('text', { key: 'name' })], [{ name: 'a' }]);
    const c = await addColumnAs(tbl, colReq('number', { key: 'qty' }));
    const seen: { stmt: string; xact: unknown; app: unknown; state: unknown }[] = [];
    pool.hooks.beforeStatement = async (stmt, client) => {
      const pid = (await client.query('select pg_backend_pid() pid')).rows[0].pid;
      const [a] = await adminSql<{ xact_start: unknown; application_name: string; state: string }>(
        `select xact_start, application_name, state from pg_stat_activity where pid = $1`,
        [pid],
      );
      seen.push({ stmt, xact: a.xact_start, app: a.application_name, state: a.state });
    };
    await runMaintenanceJobs(t);
    const creates = seen.filter((s) => /create (unique )?index concurrently/i.test(s.stmt));
    expect(creates.length).toBeGreaterThan(0);
    for (const s of creates) expect(s).toMatchObject({ xact: null, app: 'wb-server-ddl' });
    expect((await getColumn(tbl, c.id)).indexStatus).toBe('ready');
  });
});

describe('[tables] build_index on the session-mode DDL pool (Rev 7b F3)', () => {
  test('autocommit DDL runs as wb_ddl with lock_timeout 3s and leaves no setting behind', async () => {
    const tbl = await tableWithRows('f3_a', [colReq('text', { key: 'name' })], [{ name: 'a' }]);
    await addColumnAs(tbl, colReq('number', { key: 'qty' }));
    const during: Record<string, unknown>[] = [];
    const after: Record<string, unknown>[] = [];
    const probe = async (client: PoolClient) =>
      (await client.query(`select current_user::text cu, session_user::text su, current_setting('lock_timeout') lt, current_setting('statement_timeout') st, current_setting('role') r`)).rows[0];
    pool.hooks.beforeStatement = async (stmt, client) => {
      if (/create (unique )?index concurrently/i.test(stmt)) during.push(await probe(client));
    };
    pool.hooks.afterRelease = async (client) => {
      after.push(await probe(client));
    };
    await runMaintenanceJobs(t);
    expect(during.length).toBeGreaterThan(0);
    for (const d of during) expect(d).toMatchObject({ cu: 'wb_ddl', lt: '3s', st: '0' });
    for (const a of after) {
      expect(a.cu).toBe(a.su); // role reset
      expect(a.r).toBe('none');
      expect(a.lt).not.toBe('3s');
    }
    // and nothing leaked into the transaction pool that serves requests
    const leak = await as('bob').get(`/v1/tables/${tbl.id}`);
    expect(leak.status).toBe(200);
    expect((await adminSql<{ lt: string }>(`select current_setting('lock_timeout') lt`))[0].lt).not.toBe('3s');
  });

  test('a role mismatch refuses the statement (current_user assertion) and the retry succeeds', async () => {
    const tbl = await tableWithRows('f3_b', [colReq('text', { key: 'name' })], [{ name: 'a' }]);
    const c = await addColumnAs(tbl, colReq('number', { key: 'qty' }));
    pool.hooks.afterCheckout = async (client) => {
      await client.query('reset role');
    };
    await runMaintenanceJobs(t, { tolerateErrors: true, maxDeliveries: 1 });
    expect(await indexKinds(tbl, c.id)).toEqual([]);
    expect(['pending', 'building']).toContain((await getColumn(tbl, c.id)).indexStatus);
    const [job] = await adminSql<{ last_error: string; attempts: number }>(
      `select last_error, attempts from public.jobs where kind = 'build_index' and payload ->> 'columnId' = $1`,
      [c.id],
    );
    expect(job.last_error).toContain('ddl_role_mismatch');
    expect(job.attempts).toBe(1);

    pool.hooks = {};
    await runMaintenanceJobs(t);
    expect((await getColumn(tbl, c.id)).indexStatus).toBe('ready');
    expect(await indexKinds(tbl, c.id)).toEqual(['btree']);
  });
});

describe('[tables] flagged constraint attach (Rev 7b F11)', () => {
  test('the unique constraint attach is flagged ddl_in_progress and cleared only after replicas replay it', async () => {
    const tbl = await tableWithRows('f11_a', [colReq('number', { key: 'code' })], [{ code: 1 }, { code: 2 }]);
    const col = tbl.columns.find((c) => c.key === 'code')!;
    expect((await as('bob').put(`/v1/columns/${col.id}/unique`).send({ value: true })).body.applied).toBe(true);
    router.script = [false, false, true];
    let flagDuringAttach: boolean | null = null;
    builder.hooks.afterAttach = async () => {
      flagDuringAttach = await flagOf(tbl);
    };

    await runMaintenanceJobs(t, { maxDeliveries: 1 });
    expect(flagDuringAttach).toBe(true);
    expect(await flagOf(tbl)).toBe(true); // first replay check false: flag kept
    expect(await constraintOf(`uq_${hex(col.id)}`)).toEqual([{ contype: 'u' }]);
    expect((await getColumn(tbl, col.id)).indexStatus).toBe('building');
    const [job] = await adminSql<{ status: string; attempts: number }>(`select status, attempts from public.jobs where kind = 'build_index' and payload ->> 'columnId' = $1`, [col.id]);
    expect(job).toEqual({ status: 'failed', attempts: 1 }); // N's ledger: a FinishRetry is a recorded failed attempt awaiting its retry

    flagDuringAttach = null;
    await runMaintenanceJobs(t, { maxDeliveries: 1 });
    expect(flagDuringAttach).toBeNull(); // the redelivery skips build and attach, it only waits
    expect(await flagOf(tbl)).toBe(true);
    expect((await getColumn(tbl, col.id)).indexStatus).toBe('building');

    await runMaintenanceJobs(t, { maxDeliveries: 1 });
    expect(await flagOf(tbl)).toBe(false);
    expect((await getColumn(tbl, col.id)).indexStatus).toBe('ready');
    expect(router.calls).toHaveLength(3);
    expect(router.calls[0]).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
  });

  test('a second table of the workspace is staggered while another holds the flag', async () => {
    const tbl = await tableWithRows('f11_s', [colReq('number', { key: 'code' })], [{ code: 1 }]);
    const other = await makeTable(ws, 'bob', key('f11_o'), []);
    const col = tbl.columns.find((c) => c.key === 'code')!;
    await adminSql(`update public.data_tables set ddl_in_progress = true where id = $1`, [other.id]);
    expect((await as('bob').put(`/v1/columns/${col.id}/unique`).send({ value: true })).body.applied).toBe(true);

    await runMaintenanceJobs(t, { maxDeliveries: 1 });
    expect(await constraintOf(`uq_${hex(col.id)}`)).toEqual([]);
    expect(await flagOf(tbl)).toBe(false);
    const [job] = await adminSql<{ status: string; attempts: number; last_error: string }>(
      `select status, attempts, last_error from public.jobs where kind = 'build_index' and payload ->> 'columnId' = $1`,
      [col.id],
    );
    expect(job).toMatchObject({ status: 'pending', attempts: 0, last_error: 'ddl_swap_staggered' }); // a paused retry is not a failed attempt

    await adminSql(`update public.data_tables set ddl_in_progress = false where id = $1`, [other.id]);
    await runMaintenanceJobs(t);
    expect((await getColumn(tbl, col.id)).indexStatus).toBe('ready');
    expect(await constraintOf(`uq_${hex(col.id)}`)).toEqual([{ contype: 'u' }]);
  });

  test('a dead build_index clears the flag', async () => {
    const tbl = await tableWithRows('f11_d', [colReq('number', { key: 'code' })], [{ code: 1 }]);
    const col = tbl.columns.find((c) => c.key === 'code')!;
    expect((await as('bob').put(`/v1/columns/${col.id}/unique`).send({ value: true })).body.applied).toBe(true);
    builder.hooks.afterFlag = async () => {
      expect(await flagOf(tbl)).toBe(true);
      throw new Error('boom: after SwapGuard.begin');
    };
    await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
    expect(await flagOf(tbl)).toBe(false);
    expect(await getColumn(tbl, col.id)).toMatchObject({ indexStatus: 'failed' });
    const [job] = await adminSql<{ status: string }>(`select status from public.jobs where kind = 'build_index' and payload ->> 'columnId' = $1`, [col.id]);
    expect(job.status).toBe('dead');
  });
});

describe('[tables] DDL lock timeout (Rev 7 H5)', () => {
  test('a DDL waiting behind a long reader gives up and never blocks readers beyond lock_timeout', async () => {
    const tbl = await tableWithRows('lock_t', [colReq('text', { key: 'name' })], [{ name: 'a' }]);
    const row = await makeRow(tbl, { name: 'b' });
    const reader = await adminClient();
    try {
      await reader.query('begin');
      await reader.query(`select 1 from ${await qualified(tbl)} limit 1`); // ACCESS SHARE, held open
      const ddl = as('bob').post(`/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'late' }));
      const ddlDone = ddl.then((r) => r);
      await new Promise((res) => setTimeout(res, 500));
      const t0 = Date.now();
      await as('carol').get(`/v1/tables/${tbl.id}/rows/${row.id}`).expect(200);
      expect(Date.now() - t0).toBeLessThan(3_500); // queued behind the DDL for at most one lock_timeout
      const r = await ddlDone;
      // N's withDdl (Task 13b) retries a lock timeout and then answers 503 ddl_lock_timeout.
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('ddl_lock_timeout');
    } finally {
      await reader.query('rollback').catch(() => undefined);
      reader.release();
    }
    expect(((await as('bob').get(`/v1/tables/${tbl.id}`)).body as TableDTO).columns.find((c) => c.key === 'late')).toBeUndefined();
  });
});

describe('[tables] build_index review fixes (stale jobs, flag, LSN)', () => {
  const changeType = (id: string, body: Record<string, unknown>) => as('bob').post(`/v1/columns/${id}/change-type`).send(body);

  test('a changeColumnType while a unique build is pending turns the old job into a no-op; the new type gets its own indexes', async () => {
    const tbl = await tableWithRows('stale_u', [colReq('number', { key: 'code' })], [{ code: 1 }, { code: 2 }]);
    const col = tbl.columns.find((c) => c.key === 'code')!;
    expect((await as('bob').put(`/v1/columns/${col.id}/unique`).send({ value: true })).body.applied).toBe(true);
    const r = await changeType(col.id, { type: 'text', dryRun: false });
    expect(r.status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'text', unique: true, indexStatus: 'ready' });
    expect(await indexKinds(tbl, col.id)).toEqual(['btree', 'trgm']);
    // the text unique index compares lower(btrim(c)), not the number column's plain (c); no constraint attach
    expect(await adminSql(`select indexdef from pg_indexes where indexname = $1`, [`ux_${hex(col.id)}`])).toEqual([
      { indexdef: expect.stringContaining('lower(btrim(') },
    ]);
    expect(await constraintOf(`uq_${hex(col.id)}`)).toEqual([]);
    expect(await flagOf(tbl)).toBe(false);
  });

  test('a type change between two statements of a running build stops it before the stale statement', async () => {
    const tbl = await tableWithRows('stale_mid', [colReq('number', { key: 'n' })], [{ n: 1 }]);
    const c = await addColumnAs(tbl, colReq('text', { key: 'label' })); // btree + trgm
    let changed = false;
    builder.hooks.afterStatement = async () => {
      if (changed) return;
      changed = true;
      expect((await changeType(c.id, { type: 'number', dryRun: false })).status).toBe(200);
    };
    await runMaintenanceJobs(t); // a trigram build on the now-numeric column would fail (and retry) here
    expect(await getColumn(tbl, c.id)).toMatchObject({ type: 'number', indexStatus: 'ready' });
    expect(await indexKinds(tbl, c.id)).toEqual(['btree']);
    expect(await invalidIndexes(tbl)).toEqual([]);
  });

  test('a changeColumnType that rebuilds synchronously (table emptied since) leaves the column ready', async () => {
    const tbl = await tableWithRows('stale_empty', [colReq('number', { key: 'n' })], [{ n: 1 }]);
    const c = await addColumnAs(tbl, colReq('text', { key: 'label' }));
    expect(c.indexStatus).toBe('pending');
    await adminSql(`delete from ${await qualified(tbl)}`);
    expect((await changeType(c.id, { type: 'number', dryRun: false })).status).toBe(200);
    expect((await getColumn(tbl, c.id)).indexStatus).toBe('ready');
    await runMaintenanceJobs(t); // the old (text) job is a no-op
    expect(await getColumn(tbl, c.id)).toMatchObject({ type: 'number', indexStatus: 'ready' });
    expect(await indexKinds(tbl, c.id)).toEqual(['btree']);
  });

  test('the attach re-checks the flag under the swap lock: a flag cleared since begin is taken again first', async () => {
    const tbl = await tableWithRows('flag_lost', [colReq('number', { key: 'code' })], [{ code: 1 }]);
    const col = tbl.columns.find((c) => c.key === 'code')!;
    expect((await as('bob').put(`/v1/columns/${col.id}/unique`).send({ value: true })).body.applied).toBe(true);
    let cleared = false;
    builder.hooks.afterFlag = async () => {
      if (cleared) return;
      cleared = true; // what another job of the same table finishing (SwapGuard.end) does
      await adminSql(`update public.data_tables set ddl_in_progress = false where id = $1`, [tbl.id]);
    };
    const flags: boolean[] = [];
    builder.hooks.afterAttach = async () => {
      flags.push(await flagOf(tbl));
    };
    await runMaintenanceJobs(t, { maxDeliveries: 1 });
    expect(await constraintOf(`uq_${hex(col.id)}`)).toEqual([]);
    const [job] = await adminSql<{ status: string; attempts: number; last_error: string }>(
      `select status, attempts, last_error from public.jobs where kind = 'build_index' and payload ->> 'columnId' = $1`,
      [col.id],
    );
    expect(job).toMatchObject({ status: 'pending', attempts: 0, last_error: 'ddl_swap_flag_lost' });
    await runMaintenanceJobs(t);
    expect(flags).toEqual([true]);
    expect(await constraintOf(`uq_${hex(col.id)}`)).toEqual([{ contype: 'u' }]);
    expect(await flagOf(tbl)).toBe(false);
    expect((await getColumn(tbl, col.id)).indexStatus).toBe('ready');
  });

  test('without a commit LSN from the port the replay wait uses the current WAL position (never "replayed")', async () => {
    const tbl = await tableWithRows('no_lsn', [colReq('number', { key: 'code' })], [{ code: 1 }]);
    const col = tbl.columns.find((c) => c.key === 'code')!;
    expect((await as('bob').put(`/v1/columns/${col.id}/unique`).send({ value: true })).body.applied).toBe(true);
    lsnPort.none = true;
    router.script = [false];
    await runMaintenanceJobs(t, { maxDeliveries: 1 });
    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    expect(await flagOf(tbl)).toBe(true);
    expect((await getColumn(tbl, col.id)).indexStatus).toBe('building');
    await runMaintenanceJobs(t);
    expect(await flagOf(tbl)).toBe(false);
    expect((await getColumn(tbl, col.id)).indexStatus).toBe('ready');
  });

  test('a text unique column pre-checks case- and space-insensitively while pending', async () => {
    const tbl = await tableWithRows('uniq_ci', [colReq('text', { key: 'sku' })], []);
    const sku = tbl.columns.find((c) => c.key === 'sku')!;
    const existing = await makeRow(tbl, { sku: 'Acme' });
    expect((await as('bob').put(`/v1/columns/${sku.id}/unique`).send({ value: true })).body.applied).toBe(true);
    const dup = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { sku: '  ACME ' } });
    expect(dup.status).toBe(422);
    expect(dup.body.details.errors.sku).toBe(`Already used by ${existing.displayId}`);
    await makeRow(tbl, { sku: 'Acme 2' });
    await runMaintenanceJobs(t);
    expect((await getColumn(tbl, sku.id)).indexStatus).toBe('ready');
  });
});

// Task 15b (Rev 7 H5, Rev 7b F11): changeColumnType above the warn threshold = shadow column n_<hex> + change_type_backfill
// + a short flagged swap. Tests 2+ lower the threshold to 10 rows (typeCfg.warnRows) to keep the suite fast; the first
// test uses the real 100_001 rows against the real 100_000 threshold.

/** `n` rows whose text column `col` holds the numeric string of the row counter; inserted as `postgres` with triggers off. */
async function bulkNumericText(tbl: TableDTO, col: ColumnDTO, n: number): Promise<void> {
  await adminTx(async (q) => {
    await q(`set local session_replication_role = replica`);
    await q(`insert into ${await qualified(tbl)} (${await columnPhysicalOf(adminSql, col.id)}) select g::text from generate_series(1, $1::int) g`, [n]);
  });
  await adminSql(`analyze ${await qualified(tbl)}`);
}

const pgType = async (tbl: TableDTO, columnId: string): Promise<string> =>
  (
    await adminSql<{ t: string }>(`select format_type(atttypid, atttypmod) t from pg_attribute where attrelid = $1::regclass and attname = $2 and not attisdropped`, [
      await qualified(tbl),
      await columnPhysicalOf(adminSql, columnId),
    ])
  )[0].t;

const physicalColumns = async (tbl: TableDTO): Promise<string[]> =>
  (await adminSql<{ attname: string }>(`select attname from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped`, [await qualified(tbl)])).map((r) => r.attname);

const triggerNames = async (tbl: TableDTO): Promise<string[]> =>
  (await adminSql<{ tgname: string }>(`select tgname from pg_trigger where tgrelid = $1::regclass and not tgisinternal`, [await qualified(tbl)])).map((r) => r.tgname);

const shadowFunctions = async (columnId: string): Promise<string[]> =>
  (await adminSql<{ proname: string }>(`select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = $1 and proname = $2`, [dataSchemaOf(ws), `wb_shadow_${hex(columnId)}`])).map(
    (r) => r.proname,
  );

/** Sum of row versions and the number of history entries of the table: a backfill must move neither. */
async function versionsAndHistory(tbl: TableDTO): Promise<{ versions: number; history: number }> {
  const v = (await adminSql<{ v: string }>(`select coalesce(sum(version), 0)::text v from ${await qualified(tbl)}`))[0].v;
  const h = (await adminSql<{ n: string }>(`select count(*)::text n from public.row_history where table_id = $1`, [tbl.id]))[0].n;
  return { versions: Number(v), history: Number(h) };
}

const lastAudit = async (targetId: string, action: string): Promise<{ data: Record<string, any> }> =>
  (await adminSql<{ data: Record<string, any> }>(`select data from public.audit_log where workspace_id = $1 and target_id = $2 and action = $3 order by created_at desc, id desc limit 1`, [ws, targetId, action]))[0];

const getRowAs = async (tbl: TableDTO, rowId: string) => (await as('bob').get(`/v1/tables/${tbl.id}/rows/${rowId}`)).body as { row: { values: Record<string, unknown> } };

describe('[tables] changeColumnType above 100k rows (shadow column)', () => {
  const changeType = (id: string, body: Record<string, unknown>) => as('bob').post(`/v1/columns/${id}/change-type`).send(body);
  let big: TableDTO;
  let qty: ColumnDTO;
  let bigRowId: string;

  beforeAll(async () => {
    big = await makeTable(ws, 'bob', key('shadow_big'), [colReq('text', { key: 'qty' })]);
    qty = big.columns.find((c) => c.key === 'qty')!;
    await bulkNumericText(big, qty, 100_001);
    bigRowId = (await adminSql<{ id: string }>(`select id from ${await qualified(big)} order by row_no limit 1`))[0].id;
  });

  test('queues a backfill, keeps serving the old type, then swaps with values converted and versions untouched', async () => {
    const before = await versionsAndHistory(big);
    const r = await changeType(qty.id, { type: 'number', dryRun: false });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, rowCount: 100_001, failures: [], warnings: ['large_table', 'backfill_queued'] });
    expect(await pgType(big, qty.id)).toBe('text');
    expect(await physicalColumns(big)).toContain(`n_${hex(qty.id)}`);
    expect(await triggerNames(big)).toContain(`wb_shadow_${hex(qty.id)}`);
    expect((await getColumn(big, qty.id)).indexStatus).toBe('building');

    // written during the backfill (old metadata, text): the shadow trigger converts it
    const p = await as('bob').patch(`/v1/tables/${big.id}/rows/${bigRowId}`).send({ values: { qty: '42' }, expectedVersion: 1 });
    expect(p.status).toBe(200);
    expect((await getRowAs(big, bigRowId)).row.values.qty).toBe('42'); // still the text

    await runMaintenanceJobs(t);
    expect(await pgType(big, qty.id)).toBe('numeric');
    expect(Number((await getRowAs(big, bigRowId)).row.values.qty)).toBe(42);
    expect(await versionsAndHistory(big)).toEqual({ versions: before.versions + 1, history: before.history + 1 });
    expect(await physicalColumns(big)).not.toContain(`n_${hex(qty.id)}`);
    expect(await triggerNames(big)).not.toContain(`wb_shadow_${hex(qty.id)}`);
    expect(await shadowFunctions(qty.id)).toEqual([]);
    expect(await getColumn(big, qty.id)).toMatchObject({ type: 'number', indexStatus: 'ready' });
    expect(await indexKinds(big, qty.id)).toEqual(['btree']);
    expect(await invalidIndexes(big)).toEqual([]);
    expect(await flagOf(big)).toBe(false);
    expect((await adminSql<{ n: string }>(`select count(*)::text n from ${await qualified(big)} where ${await columnPhysicalOf(adminSql, qty.id)} is null`))[0].n).toBe('0');
  });

  test('the swap is short', async () => {
    const swapMs = (await lastAudit(qty.id, 'column.change_type')).data.swapMs;
    expect(typeof swapMs).toBe('number');
    expect(swapMs).toBeLessThan(1_000);
  });

  test('a non-convertible value written during the backfill aborts the swap without forceNull', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_abort', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    const rows = await adminSql<{ id: string }>(`select id from ${await qualified(tbl)} order by row_no`);
    expect((await changeType(col.id, { type: 'number', dryRun: false })).body.warnings).toEqual(['large_table', 'backfill_queued']);
    expect((await as('bob').patch(`/v1/tables/${tbl.id}/rows/${rows[0].id}`).send({ values: { qty: 'seven' }, expectedVersion: 1 })).status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await pgType(tbl, col.id)).toBe('text');
    expect(await auditActions(col.id)).toContain('column.change_type_failed');
    expect((await lastAudit(col.id, 'column.change_type_failed')).data.failures).toHaveLength(1);
    expect(await physicalColumns(tbl)).not.toContain(`n_${hex(col.id)}`);
    expect(await triggerNames(tbl)).not.toContain(`wb_shadow_${hex(col.id)}`);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'text', indexStatus: 'ready' });
    expect(await flagOf(tbl)).toBe(false);
  });

  test('[tables] [reports] a report built on the column after the retype started aborts the swap with in_use_by_report and the old column keeps working', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_report', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    const rows = await adminSql<{ id: string }>(`select id from ${await qualified(tbl)} order by row_no`);
    expect((await changeType(col.id, { type: 'number', dryRun: false })).body.warnings).toEqual(['large_table', 'backfill_queued']);
    // the report is built while the shadow run is queued: a live definition naming the column and a matview reading it
    const schema = dataSchemaOf(ws);
    const phys = await columnPhysicalOf(adminSql, col.id);
    const def = JSON.stringify({ version: 1, dimensions: [{ key: 'q', label: 'Q', ref: col.id }], measures: [] });
    const [rep] = await adminSql<{ id: string }>(
      `insert into public.reports (workspace_id, key, name, definition, live_definition, live_hash, status, source_table_ids)
       values ($1, 'shadow_rep', 'shadow_rep', $2::jsonb, $2::jsonb, 'h', 'ready', $3::uuid[]) returning id`,
      [ws, def, `{${tbl.id}}`],
    );
    await adminSql(`create materialized view "${schema}"."r_shadow_rep" as select "${phys}"::text as q from ${await qualified(tbl)}`);
    await runMaintenanceJobs(t);
    expect(await auditActions(col.id)).toContain('column.change_type_failed');
    expect((await lastAudit(col.id, 'column.change_type_failed')).data).toMatchObject({ reason: 'in_use_by_report', failures: [{ report: 'shadow_rep' }] });
    expect(await pgType(tbl, col.id)).toBe('text');
    expect(await physicalColumns(tbl)).not.toContain(`n_${hex(col.id)}`);
    expect(await triggerNames(tbl)).not.toContain(`wb_shadow_${hex(col.id)}`);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'text', indexStatus: 'ready' });
    expect(await flagOf(tbl)).toBe(false);
    expect((await getRowAs(tbl, rows[0].id)).row.values.qty).toBe('1');
    expect((await as('bob').patch(`/v1/tables/${tbl.id}/rows/${rows[0].id}`).send({ values: { qty: '77' }, expectedVersion: 1 })).status).toBe(200);
    expect((await adminSql<{ status: string }>(`select status from public.reports where id = $1`, [rep.id]))[0].status).toBe('ready');
  });

  test('forceNull swaps anyway and the non-convertible cell becomes null', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_force', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    const rows = await adminSql<{ id: string }>(`select id from ${await qualified(tbl)} order by row_no`);
    expect((await changeType(col.id, { type: 'number', dryRun: false, forceNull: true })).status).toBe(200);
    await as('bob').patch(`/v1/tables/${tbl.id}/rows/${rows[0].id}`).send({ values: { qty: 'seven' }, expectedVersion: 1 });
    await runMaintenanceJobs(t);
    expect(await pgType(tbl, col.id)).toBe('numeric');
    expect((await getRowAs(tbl, rows[0].id)).row.values.qty).toBeNull();
    expect(Number((await getRowAs(tbl, rows[1].id)).row.values.qty)).toBe(2);
  });

  test('a lock-free dry run and an early conversion_failed never queue a backfill', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_dry', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: i === 3 ? 'x' : String(i) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    const dry = await changeType(col.id, { type: 'number', dryRun: true });
    expect(dry.body).toMatchObject({ ok: false, warnings: ['large_table'] });
    const real = await changeType(col.id, { type: 'number', dryRun: false });
    expect(real.status).toBe(422);
    expect(real.body.code).toBe('conversion_failed');
    expect(await physicalColumns(tbl)).not.toContain(`n_${hex(col.id)}`);
    expect(await readQueue('wb_maintenance').then((m) => m.filter((x) => x.kind === 'change_type_backfill' && (x.payload as { columnId: string }).columnId === col.id))).toEqual([]);
  });

  test('the dry run takes no DDL lock: it answers while another session holds the table exclusively', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_nolock', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    const holder = await adminClient();
    try {
      await holder.query('begin');
      await holder.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [tbl.id]); // what withDdl takes
      const dry = await changeType(col.id, { type: 'number', dryRun: true }); // in withDdl this would hit lock_timeout
      expect(dry.status).toBe(200);
      expect(dry.body).toMatchObject({ ok: true, rowCount: 11, failures: [], warnings: ['large_table'] });
    } finally {
      await holder.query('rollback');
      holder.release();
    }
  });

  test('a second type change while the backfill is in flight is refused; a stale job does nothing', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_stale', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    const again = await changeType(col.id, { type: 'currency', dryRun: false });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('conflict');
    await runMaintenanceJobs(t);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'number', indexStatus: 'ready' });
  });

  test('backfill batches page by keyset and a required, indexed text column keeps both across the swap', async () => {
    typeCfg.warnRows = 10;
    backfill.config = { batchSize: 4, chunkSize: 3 };
    const tbl = await tableWithRows('shadow_batches', [colReq('text', { key: 'qty', required: true })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    await runMaintenanceJobs(t); // pending build_index of the table's own column, if any
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    const seen: string[] = [];
    backfill.hooks.afterBatch = async (n) => {
      seen.push(String(n));
    };
    await runMaintenanceJobs(t);
    expect(seen).toEqual(['4', '4', '3']);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'number', required: true, indexStatus: 'ready' });
    expect(await adminSql(`select attnotnull from pg_attribute where attrelid = $1::regclass and attname = $2`, [await qualified(tbl), `${await columnPhysicalOf(adminSql, col.id)}`])).toEqual([{ attnotnull: true }]);
    expect(await indexKinds(tbl, col.id)).toEqual(['btree']);
  });

  test('a deleted column mid-backfill: the job cleans the shadow up', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_del', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    expect((await as('bob').delete(`/v1/columns/${col.id}`)).status).toBeLessThan(300);
    await runMaintenanceJobs(t);
    expect(await physicalColumns(tbl)).not.toContain(`n_${hex(col.id)}`);
    expect(await triggerNames(tbl)).not.toContain(`wb_shadow_${hex(col.id)}`);
    expect(await flagOf(tbl)).toBe(false);
  });

  test('a message of another run does nothing: not a backfill, not a swap, and it does not touch the flag', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_foreign', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    const foreign = (phase: string, flagged: boolean) => ({
      workspaceId: ws,
      kind: 'change_type_backfill',
      jobId: '0199a0b2-7c1e-7d3a-9f00-0000000000aa',
      idempotencyKey: `foreign:${phase}:${flagged}`,
      depth: 0,
      rootRunId: null,
      payload: {
        tableId: tbl.id, columnId: col.id, fromType: 'text', toType: 'number', options: {}, forceNull: false,
        runId: '0199a0b2-7c1e-7d3a-9f00-0000000000bb', phase, afterId: null, flagged, round: 0,
      },
    });
    const run = { msgId: 'x', attempt: 1, queue: 'wb_maintenance' as const, requestId: 'foreign', idempotencyKey: 'foreign', signal: new AbortController().signal };
    for (const [phase, flagged] of [['backfill', false], ['index', false], ['swap', false], ['swap', true]] as const) {
      await backfill.perform({ requestHash: 'foreign', idempotent: true, msg: foreign(phase, flagged) }, run);
    }
    expect(await pgType(tbl, col.id)).toBe('text');
    expect(await physicalColumns(tbl)).toContain(`n_${hex(col.id)}`); // the real run's shadow is untouched
    expect(await flagOf(tbl)).toBe(false);
    await runMaintenanceJobs(t); // the real run still completes
    expect(await pgType(tbl, col.id)).toBe('numeric');
  });

  test('a dead backfill message removes the shadow column and leaves the old type ready', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_dead', [colReq('text', { key: 'qty' })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    backfill.hooks.afterBatch = async () => {
      throw new Error('boom in backfill');
    };
    await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
    expect(await pgType(tbl, col.id)).toBe('text');
    expect(await physicalColumns(tbl)).not.toContain(`n_${hex(col.id)}`);
    expect(await triggerNames(tbl)).not.toContain(`wb_shadow_${hex(col.id)}`);
    expect(await shadowFunctions(col.id)).toEqual([]);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'text', indexStatus: 'ready' });
    expect((await lastAudit(col.id, 'column.change_type_failed')).data).toMatchObject({ reason: 'job_dead' });
    // and the column can be changed again
    backfill.hooks = {};
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await pgType(tbl, col.id)).toBe('numeric');
  });

  test('a unique column stays unique across the swap: the renamed index backs the attached constraint', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_uq', [colReq('text', { key: 'qty', unique: true })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    await runMaintenanceJobs(t);
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'number', unique: true, indexStatus: 'ready' });
    expect(await constraintOf(`uq_${hex(col.id)}`)).toEqual([{ contype: 'u' }]);
    expect(await invalidIndexes(tbl)).toEqual([]);
    const temp = await adminSql(`select indexname from pg_indexes where schemaname = $1 and tablename = $2 and indexname like '%\\_n'`, [dataSchemaOf(ws), await physicalOf(adminSql, tbl.id)]);
    expect(temp).toEqual([]);
    const dup = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { qty: 3 } });
    expect([dup.status, dup.body.code]).toEqual([422, 'invalid_values']);
    expect(dup.body.details.errors.qty).toMatch(/^Already used by /);
  });

  test('a write that collides only once converted is refused as "Already used" by the temporary unique index', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('shadow_uq_w', [colReq('text', { key: 'qty', unique: true })], Array.from({ length: 11 }, (_, i) => ({ qty: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    const rows = await adminSql<{ id: string }>(`select id from ${await qualified(tbl)} order by row_no`);
    await runMaintenanceJobs(t);
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    const answers: { status: number; code: string; qty: unknown }[] = [];
    backfill.hooks.beforeSwap = async () => {
      // ux_<hex>_n is built and the trigger converts: '1.0' is a new text but the number 1 again
      const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${rows[1].id}`).send({ values: { qty: '1.0' }, expectedVersion: 1 });
      answers.push({ status: r.status, code: r.body.code, qty: r.body.details?.errors?.qty });
    };
    await runMaintenanceJobs(t);
    expect(answers).toEqual([{ status: 422, code: 'invalid_values', qty: expect.stringMatching(/^Already used by /) }]);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'number', unique: true, indexStatus: 'ready' });
  });

  test('converted values that collide on a unique column abort the run at the index build', async () => {
    typeCfg.warnRows = 10;
    // '1' and '1.0' are distinct texts (ci_trim) but the same number
    const values = ['1', '1.0', ...Array.from({ length: 9 }, (_, i) => String(i + 2))];
    const tbl = await tableWithRows('shadow_uq_dup', [colReq('text', { key: 'qty', unique: true })], values.map((qty) => ({ qty })));
    const col = tbl.columns.find((c) => c.key === 'qty')!;
    await runMaintenanceJobs(t);
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await pgType(tbl, col.id)).toBe('text');
    expect((await lastAudit(col.id, 'column.change_type_failed')).data).toMatchObject({ reason: 'unique_violation' });
    expect(await physicalColumns(tbl)).not.toContain(`n_${hex(col.id)}`);
    expect(await triggerNames(tbl)).not.toContain(`wb_shadow_${hex(col.id)}`);
    expect(await invalidIndexes(tbl)).toEqual([]);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'text', unique: true, indexStatus: 'ready' });
    expect(await flagOf(tbl)).toBe(false);
  });

  test('a select target whose choice values hold quotes and a backslash: trigger and backfill convert, the check is validated', async () => {
    typeCfg.warnRows = 10;
    const odd = ["it's", 'a\\b', "x'); drop table t; --"];
    const tbl = await tableWithRows('shadow_sel', [colReq('text', { key: 'stage' })], Array.from({ length: 11 }, (_, i) => ({ stage: odd[i % 3] })));
    const col = tbl.columns.find((c) => c.key === 'stage')!;
    const rows = await adminSql<{ id: string }>(`select id from ${await qualified(tbl)} order by row_no`);
    const choices = odd.map((value, i) => ({ value, label: `L${i}` }));
    expect((await changeType(col.id, { type: 'single_select', dryRun: false, options: { choices } })).status).toBe(200);
    // written during the backfill: the trigger (its body a literal holding these literals) converts it
    expect((await as('bob').patch(`/v1/tables/${tbl.id}/rows/${rows[0].id}`).send({ values: { stage: 'a\\b' }, expectedVersion: 1 })).status).toBe(200);
    await runMaintenanceJobs(t);
    expect(await getColumn(tbl, col.id)).toMatchObject({ type: 'single_select', options: { choices }, indexStatus: 'ready' });
    expect((await getRowAs(tbl, rows[0].id)).row.values.stage).toBe('a\\b');
    expect((await getRowAs(tbl, rows[1].id)).row.values.stage).toBe('a\\b');
    expect((await getRowAs(tbl, rows[2].id)).row.values.stage).toBe(odd[2]);
    expect(await adminSql(`select convalidated from pg_constraint where conname = $1`, [`ck_${hex(col.id)}_opts`])).toEqual([{ convalidated: true }]);
    await expect(adminSql(`insert into ${await qualified(tbl)} (${await columnPhysicalOf(adminSql, col.id)}) values ('nope')`)).rejects.toMatchObject({ code: '23514' });
  });
});

// Task 10 (track A, readable names): a type change keeps the key as the column name and every id-named index and
// constraint, bumps schema_version once for the create and once for the swap, and stops when the column was deleted.
describe('[tables] type change on a key-named column keeps its names (shadow and in-place) and stops on a delete', () => {
  const changeType = (id: string, body: Record<string, unknown>) => as('bob').post(`/v1/columns/${id}/change-type`).send(body);
  const version = async (tbl: TableDTO): Promise<number> => Number((await adminSql<{ v: string }>(`select schema_version::text v from public.data_tables where id = $1`, [tbl.id]))[0].v);
  const namesOf = async (tbl: TableDTO, col: ColumnDTO) => ({
    columns: (await adminSql<{ attname: string }>(`select attname from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped`, [await qualified(tbl)])).map((r) => r.attname),
    indexes: (await adminSql<{ indexname: string }>(`select indexname from pg_indexes where schemaname = $1 and tablename = $2 and indexname like $3 order by 1`, [dataSchemaOf(ws), await physicalOf(adminSql, tbl.id), `%${hex(col.id)}%`])).map((r) => r.indexname),
    constraints: (await adminSql<{ conname: string }>(`select conname from pg_constraint where conrelid = $1::regclass and conname like $2 order by 1`, [await qualified(tbl), `%${hex(col.id)}%`])).map((r) => r.conname),
  });

  for (const mode of ['shadow', 'in-place'] as const) {
    test(`${mode}: text to number on "amount": still named amount, uq_/ix_ names kept, history untouched, version +1 (+1 for the shadow create)`, async () => {
      typeCfg.warnRows = mode === 'shadow' ? 10 : 100_000;
      const tbl = await tableWithRows(`names_${mode.replace('-', '')}`, [colReq('text', { key: 'amount', unique: true })], Array.from({ length: 11 }, (_, i) => ({ amount: String(i + 1) })));
      const col = tbl.columns.find((c) => c.key === 'amount')!;
      await runMaintenanceJobs(t);
      const before = await namesOf(tbl, col);
      expect(before.columns).toContain('amount');
      expect(before.indexes).toContain(`ix_${hex(col.id)}_b`);
      const v0 = await version(tbl);
      const h0 = await versionsAndHistory(tbl);

      expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
      if (mode === 'shadow') expect(await version(tbl)).toBe(v0 + 1); // the create: n_<hex> is a column a query can name
      await runMaintenanceJobs(t);

      expect(await version(tbl)).toBe(mode === 'shadow' ? v0 + 2 : v0 + 1);
      const after = await namesOf(tbl, col);
      expect(after.columns).toContain('amount');
      expect(after.columns).not.toContain(`n_${hex(col.id)}`);
      expect(after.constraints).toEqual([`uq_${hex(col.id)}`]);
      expect(after.indexes).toContain(`ix_${hex(col.id)}_b`); // the btree keeps its id-based name
      expect(after.indexes.every((n) => !n.endsWith('_n'))).toBe(true);
      expect(await pgType(tbl, col.id)).toBe('numeric');
      expect(await versionsAndHistory(tbl)).toEqual(h0);
      expect(await getColumn(tbl, col.id)).toMatchObject({ key: 'amount', type: 'number', indexStatus: 'ready' });
    });
  }

  test('a swap message processed after a delete commits nothing and leaves no shadow', async () => {
    typeCfg.warnRows = 10;
    const tbl = await tableWithRows('names_del', [colReq('text', { key: 'amount' })], Array.from({ length: 11 }, (_, i) => ({ amount: String(i + 1) })));
    const col = tbl.columns.find((c) => c.key === 'amount')!;
    await runMaintenanceJobs(t);
    expect((await changeType(col.id, { type: 'number', dryRun: false })).status).toBe(200);
    expect(await physicalColumns(tbl)).toContain(`n_${hex(col.id)}`);

    // the backfill reaches its swap phase, then the column is deleted before the swap message runs
    backfill.hooks.beforeSwap = async () => {
      expect((await as('bob').delete(`/v1/columns/${col.id}`).send()).status).toBe(204);
    };
    await runMaintenanceJobs(t);
    backfill.hooks = {};
    const v1 = await version(tbl);
    await runMaintenanceJobs(t); // any leftover message (the release, the purge)

    expect(await auditActions(col.id)).not.toContain('column.change_type');
    expect(await physicalColumns(tbl)).not.toContain(`n_${hex(col.id)}`);
    expect(await triggerNames(tbl)).not.toContain(`wb_shadow_${hex(col.id)}`);
    expect(await shadowFunctions(col.id)).toEqual([]);
    expect((await adminSql<{ physical_name: string; type: string }>(`select physical_name, type from public.data_columns where id = $1`, [col.id]))[0]).toEqual({ physical_name: `d_${hex(col.id)}`, type: 'text' });
    expect(await version(tbl)).toBe(v1);
    expect(await flagOf(tbl)).toBe(false);
  });
});
