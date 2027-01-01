import type { ColumnDTO, TableDTO } from '@wb/types';
import { sql } from 'kysely';
import { COMMIT_LSN } from '../../src/common/db/commit-lsn.port';
import { ReplicaRouter } from '../../src/db/replica-router';
import { DbService } from '../../src/db/db.service';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { TypeBackfillConsumer, TypeChangeConfig } from '../../src/modules/tables/ddl/type-backfill.consumer';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { resetRoutingLog, routingLog } from '../support/replica';
import { drainQueue, runMaintenanceJobs } from '../support/jobs';
import { columnPhysicalOf, relOf } from '../support/physical';

// Task 15b (Rev 7b F11): a shadow-column swap is flagged data_tables.ddl_in_progress from before the swap until every
// replica replayed its commit; swaps of one workspace run one at a time. The ReplicaRouter is a script-driven fake
// (the local stack has no replica); LIMITS.typeChangeWarnRows is lowered to 10 through TypeChangeConfig so small tables
// take the shadow path.

jest.setTimeout(120_000);

/** `replayedPast` answers from a script (then `true`) and lets a test observe the moment of every call. */
class ScriptedRouter {
  script: boolean[] = [];
  calls: string[] = [];
  onCall: (() => Promise<void>) | null = null;
  async replayedPast(lsn: string): Promise<boolean> {
    this.calls.push(lsn);
    await this.onCall?.();
    return this.script.length > 0 ? (this.script.shift() as boolean) : true;
  }
}

const router = new ScriptedRouter();
const fakeAccess = new FakeRowAccess();
let t: TestApp;
let backfill: TypeBackfillConsumer;
let typeCfg: TypeChangeConfig;
let ws: string;
let ws2: string;

beforeAll(async () => {
  t = await createTestApp({
    providers: [
      fakeAccess.provider(),
      { provide: COMMIT_LSN, useValue: { lastCommitLsn: async () => (await adminSql<{ lsn: string }>(`select pg_current_wal_lsn()::text lsn`))[0].lsn } },
    ],
  });
  fakeAccess.delegateTo(t.app.get(AccessService));
  jest.spyOn(t.app.get(ReplicaRouter), 'replayedPast').mockImplementation((lsn) => router.replayedPast(lsn));
  backfill = t.app.get(TypeBackfillConsumer);
  typeCfg = t.app.get(TypeChangeConfig);
  ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
  ws2 = (await makeWorkspace('alice', { bob: 'admin' })).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});
beforeEach(() => {
  backfill.config = { batchSize: 5_000, chunkSize: 500 };
  backfill.hooks = {};
  typeCfg.warnRows = 10;
  router.script = [];
  router.calls = [];
  router.onCall = null;
});

const hex = (id: string): string => id.replace(/-/g, '');
let seq = 0;

/** A text table of 11 numeric strings in `workspace`, and its `qty` column. */
async function textTable(workspace: string): Promise<{ tbl: TableDTO; col: ColumnDTO }> {
  const tbl = await makeTable(workspace, 'bob', `swap_${++seq}`, [colReq('text', { key: 'qty' })]);
  for (let i = 1; i <= 11; i++) expect((await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { qty: String(i) } })).status).toBe(201);
  return { tbl, col: tbl.columns.find((c) => c.key === 'qty') as ColumnDTO };
}

const startChange = async (col: ColumnDTO) => {
  const r = await as('bob').post(`/v1/columns/${col.id}/change-type`).send({ type: 'number', dryRun: false });
  expect(r.status).toBe(200);
  expect(r.body.warnings).toEqual(['large_table', 'backfill_queued']);
};
const flagOf = async (tbl: TableDTO): Promise<boolean> => (await adminSql<{ f: boolean }>(`select ddl_in_progress f from public.data_tables where id = $1`, [tbl.id]))[0].f;
const pgType = async (workspace: string, tbl: TableDTO, col: ColumnDTO): Promise<string> =>
  (
    await adminSql<{ t: string }>(`select format_type(atttypid, atttypmod) t from pg_attribute where attrelid = $1::regclass and attname = $2 and not attisdropped`, [
      await relOf(adminSql, tbl.id),
      await columnPhysicalOf(adminSql, col.id),
    ])
  )[0].t;
const jobsOf = (tbl: TableDTO, phase: string) =>
  adminSql<{ status: string; attempts: number; last_error: string | null }>(
    `select status, attempts, last_error from public.jobs where kind = 'change_type_backfill' and payload ->> 'tableId' = $1 and payload ->> 'phase' = $2 order by created_at`,
    [tbl.id, phase],
  );

describe('[tables] swaps are flagged ddl_in_progress and staggered per workspace (Rev 7b F11)', () => {
  test('the flag is set before the swap and cleared only after the replicas replayed the swap commit', async () => {
    const { tbl, col } = await textTable(ws);
    await startChange(col);
    expect(await flagOf(tbl)).toBe(false);
    const inSwap: boolean[] = [];
    backfill.hooks.duringSwap = async () => {
      inSwap.push(await flagOf(tbl)); // read on another connection while the swap transaction is open
    };
    const flagAtReplayCheck: boolean[] = [];
    router.script = [false, false, true];
    router.onCall = async () => {
      flagAtReplayCheck.push(await flagOf(tbl));
    };
    await runMaintenanceJobs(t);
    expect(inSwap).toEqual([true]);
    expect(await pgType(ws, tbl, col)).toBe('numeric');
    expect(router.calls).toHaveLength(3);
    expect(new Set(router.calls).size).toBe(1); // the swap's commit LSN each time
    expect(router.calls[0]).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    expect(flagAtReplayCheck).toEqual([true, true, true]); // still flagged while replayedPast is false (and at the true answer)
    expect(await flagOf(tbl)).toBe(false); // cleared by release after the true answer
    const [release] = await jobsOf(tbl, 'release');
    expect(release).toMatchObject({ status: 'done', attempts: 0 });
    expect(release.last_error).toBe('replica_replay'); // re-sent with countsAsAttempt false: no attempt consumed
  });

  const realReplica = Boolean(process.env.DATABASE_URL_READ);
  const routed = realReplica ? test : test.skip;
  if (!realReplica) {
    process.stderr.write("ddl_swap_routing: real-replica routing test SKIPPED: DATABASE_URL_READ is not set (the local stack has no streaming replica)\n");
  }
  routed('while flagged, reads of the table route to the primary (real replica when configured)', async () => {
    const { tbl, col } = await textTable(ws);
    await startChange(col);
    const ctx = { workspaceId: ws, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {} }, requestId: 'swap-routing' };
    const db = t.app.get(DbService);
    const read = async () => {
      resetRoutingLog();
      await db.withTenantRead(ctx, (tx) => sql`select 1`.execute(tx));
      return routingLog()[0];
    };
    const during: unknown[] = [];
    backfill.hooks.afterBegin = async () => {
      await new Promise((res) => setTimeout(res, 1_200)); // the router caches the flag for at most 1 s
      during.push(await read());
    };
    await runMaintenanceJobs(t);
    expect(during).toEqual([{ target: 'primary', reason: 'ddl_in_progress' }]);
    expect(await flagOf(tbl)).toBe(false);
    await new Promise((res) => setTimeout(res, 1_200));
    expect((await read())?.target).toBe('replica');
  });

  test('the flag is what the router reads: exactly one flagged table of the workspace during the window', async () => {
    const { tbl, col } = await textTable(ws);
    await startChange(col);
    const seen: number[] = [];
    backfill.hooks.duringSwap = async () => {
      // N's router query: a table of the workspace with ddl_in_progress
      seen.push(Number((await adminSql<{ n: string }>(`select count(*)::text n from public.data_tables where workspace_id = $1 and ddl_in_progress`, [ws]))[0].n));
    };
    await runMaintenanceJobs(t);
    expect(seen).toEqual([1]);
    expect((await adminSql<{ n: string }>(`select count(*)::text n from public.data_tables where workspace_id = $1 and ddl_in_progress`, [ws]))[0].n).toBe('0');
    expect(await pgType(ws, tbl, col)).toBe('numeric');
  });

  test('two swaps in one workspace run one at a time; another workspace is not held back', async () => {
    const a = await textTable(ws);
    const b = await textTable(ws);
    const c = await textTable(ws2);
    for (const x of [a, b, c]) await startChange(x.col);
    const events: string[] = [];
    const name = (id: string) => (id === a.tbl.id ? 't1' : id === b.tbl.id ? 't2' : 't3');
    backfill.hooks.afterBegin = async (tableId) => void events.push(`begin:${name(tableId)}`);
    backfill.hooks.afterEnd = async (tableId) => void events.push(`end:${name(tableId)}`);
    // Park the delayed messages (a flagged follow-up is due 2 s after its swap, a staggered retry 5 s): this drain delivers only what
    // is due now, so both swap messages of the workspace are delivered while the first window is still open. Draining everything at
    // once let the winner's follow-up and the loser's swap share a round, and a follow-up that ran first closed the window before the
    // loser looked: no stagger (the flake). Which of t1/t2 wins is not fixed, so the waiter is whichever began second.
    await drainQueue('wb_maintenance');
    const staggeredOf = async (x: { tbl: TableDTO }): Promise<boolean> => (await jobsOf(x.tbl, 'swap')).some((j) => j.last_error === 'ddl_swap_staggered');
    expect([await staggeredOf(a), await staggeredOf(b)].filter(Boolean)).toHaveLength(1);
    expect(await flagOf(a.tbl) !== await flagOf(b.tbl)).toBe(true); // exactly one window is open
    await runMaintenanceJobs(t);
    for (const x of [a, b]) expect(await pgType(ws, x.tbl, x.col)).toBe('numeric');
    expect(await pgType(ws2, c.tbl, c.col)).toBe('numeric');
    // t1 and t2 (same workspace): each window closes before the other opens
    const pos = (e: string) => events.indexOf(e);
    const disjoint = pos('end:t1') < pos('begin:t2') || pos('end:t2') < pos('begin:t1');
    expect(disjoint).toBe(true);
    // t3 (other workspace) begins while t1 (the first swap) is still open
    expect(pos('begin:t3')).toBeGreaterThan(-1);
    expect(pos('begin:t3')).toBeLessThan(pos('end:t1'));
    // the waiting swap was staggered without consuming an attempt
    const [waiting] = await jobsOf(events.indexOf('begin:t1') < events.indexOf('begin:t2') ? b.tbl : a.tbl, 'swap');
    expect(waiting).toMatchObject({ status: 'done', attempts: 0, last_error: 'ddl_swap_staggered' });
    expect(await flagOf(a.tbl)).toBe(false);
    expect(await flagOf(b.tbl)).toBe(false);
  });

  test('a dead swap job clears the flag', async () => {
    const { tbl, col } = await textTable(ws);
    await startChange(col);
    backfill.hooks.duringSwap = async () => {
      throw new Error('boom in swap');
    };
    await runMaintenanceJobs(t, { tolerateErrors: true, deadAfter: 1 });
    const dead = await adminSql<{ status: string }>(`select status from public.jobs where kind = 'change_type_backfill' and payload ->> 'tableId' = $1 and status = 'dead'`, [tbl.id]);
    expect(dead).toHaveLength(1);
    expect(await flagOf(tbl)).toBe(false);
    expect(await pgType(ws, tbl, col)).toBe('text');
    const shadow = await adminSql(`select 1 from pg_attribute where attrelid = $1::regclass and attname = $2 and not attisdropped`, [
      await relOf(adminSql, tbl.id),
      `n_${hex(col.id)}`,
    ]);
    expect(shadow).toEqual([]);
    const cols = (await as('bob').get(`/v1/tables/${tbl.id}`)).body as TableDTO;
    expect(cols.columns.find((c) => c.id === col.id)).toMatchObject({ type: 'text', indexStatus: 'ready' });
  });
});
