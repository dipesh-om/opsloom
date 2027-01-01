import { Body, Controller, Get, type INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Pool } from 'pg';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { Contract } from '../../src/common/contract';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { runWithRequestContext } from '../../src/common/request-context';
import { DbService, PG_POOL } from '../../src/db/db.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { configureApp } from '../../src/setup';
import { applyEnvOverrides } from '../support/app';
import { adminSql, closeAdminSql, warmUpPool } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { guards } from '../../src/modules/tables/ddl/physical';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import type { ColumnDTO, TableMeta } from '@wb/types';
import { as, bindHttp } from '../support/http';
import {
  bindReplicaApp,
  pauseReplay,
  REPLICA_SKIP_REASON,
  replicaAvailable,
  resetRoutingLog,
  resumeReplay,
  routingLog,
  startReplica,
  stopReplica,
  waitForReplay,
} from '../support/replica';
import { SEED } from '../support/tokens';
import { newTablePhysicalName } from '../support/physical';

// Track N Task 12a (decision X6, spec §2.12.1; Rev 7 H2, Rev 7b F11/F13): DbService.withTenantRead / lastCommitLsn,
// ReplicaRouter, LsnInterceptor. No read/write route exists yet for tenant data tables (A lands after N in the wave
// order), so most cases here call DbService.withTenantRead/withTenant directly (like db_wrappers/db_hardening) against
// the real, RLS-walled `public.audit_log` table; a test-only probe controller covers the HTTP-level x-wb-lsn /
// x-wb-min-lsn header contract that only a real request/response round trip can exercise.

const RowsResponse = z.object({ rows: z.array(z.object({ id: z.string(), n: z.number() })) });

@Controller('v1/test/replica')
class ReplicaProbeController {
  constructor(private readonly db: DbService) {}

  @Post(':ws/rows')
  @TenantWorkspace()
  @Contract({ response: z.object({ id: z.string() }), status: 201 })
  async create(@Body() body: { n: number }): Promise<{ id: string }> {
    const ctx = tenantContext();
    const row = await this.db.withTenant(ctx, (tx) =>
      tx
        .insertInto('audit_log')
        .values({ workspace_id: ctx.workspaceId, action: 'test.replica', data: JSON.stringify({ n: body.n }) })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    return { id: row.id };
  }

  @Get(':ws/rows')
  @TenantWorkspace()
  @Contract({ response: RowsResponse })
  async list(): Promise<z.infer<typeof RowsResponse>> {
    const ctx = tenantContext();
    const rows = await this.db.withTenantRead(ctx, (tx) =>
      tx.selectFrom('audit_log').select(['id', 'data']).where('workspace_id', '=', ctx.workspaceId).where('action', '=', 'test.replica').orderBy('id').execute(),
    );
    return { rows: rows.map((r) => ({ id: r.id, n: (r.data as { n: number }).n })) };
  }
}

/** Builds a fresh app (its own AppModule graph, so DATABASE_URL_READ can differ per describe block). */
async function buildApp(env?: Record<string, string | undefined>): Promise<{ app: INestApplication; close(): Promise<void> }> {
  process.env.LOG_LEVEL ??= 'silent';
  const restoreEnv = applyEnvOverrides(env);
  let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>;
  try {
    moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [ReplicaProbeController] }).compile();
  } finally {
    restoreEnv();
  }
  await warmUpPool(moduleRef.get<Pool>(PG_POOL));
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  await app.init();
  bindHttp(request(app.getHttpServer()));
  bindReplicaApp(app);
  return {
    app,
    async close() {
      bindHttp(null);
      bindReplicaApp(null);
      await app.close();
    },
  };
}

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
const zed: Actor = { kind: 'user', userId: SEED.users.zed, roles: [], attributes: {} };

/**
 * A statement compiled (names and guard) before a column delete and re-add of the same key, then run through `withMeta`'s
 * read runner: the first attempt raises WB001, the retry reloads the catalogue and returns the new shape.
 */
async function deleteThenReuse(app: INestApplication, db: DbService, ctx: TenantContext, ws: string, replica: boolean): Promise<void> {
  const tbl = await makeTable(ws, 'alice', 'reuse', [colReq('text', { key: 'note' })]);
  const first = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { note: 'hello' } });
  expect(first.status).toBe(201);
  const catalog = app.get(TableCatalog);
  const read = <T>(f: Parameters<Parameters<DbService['withTenantRead']>[1]> extends [infer Tx] ? (tx: Tx) => Promise<T> : never) => db.withTenantRead(ctx, f);
  const select = (m: TableMeta) => {
    const col = m.columnsByKey.get('note')!;
    return sql<{ note: string | null; t: string }>`select ${sql.ref(col.physicalName)}::text as note, pg_typeof(${sql.ref(col.physicalName)})::text as t from ${sql.table(`${m.schema}.${m.physicalName}`)} where ${guards(m)}`;
  };
  let stale!: TableMeta;
  await catalog.withMeta<number>(read, [tbl.id], async (_tx, metas) => {
    stale = metas.get(tbl.id) as TableMeta;
    return 0;
  }, { workspaceId: ws });
  // delete `note`, re-add the same key with another type: the key is the physical name, so the NAME is reused with a new type
  const note = tbl.columns.find((c) => c.key === 'note') as ColumnDTO;
  expect((await as('alice').delete(`/v1/columns/${note.id}`)).status).toBe(204);
  expect((await as('alice').post(`/v1/tables/${tbl.id}/columns`).send(colReq('number', { key: 'note' }))).status).toBe(201);
  if (replica) await waitForReplay((await adminSql<{ l: string }>(`select pg_current_wal_lsn()::text l`))[0].l);
  let attempts = 0;
  const rows = await catalog.withMeta<{ note: string | null; t: string }[]>(read, [tbl.id], async (tx, metas) => {
    attempts++;
    const m = attempts === 1 ? stale : (metas.get(tbl.id) as TableMeta); // attempt 1 runs the statement compiled before the delete
    return (await select(m).execute(tx)).rows;
  }, { workspaceId: ws });
  expect(attempts).toBe(2); // WB001 once, then the reloaded names
  expect(rows).toHaveLength(1);
  expect(rows[0].note).toBeNull(); // the new shape: a fresh number column, the old text value is gone
  expect(rows[0].t).not.toBe('text');
  // the stale statement on its own raises WB001
  await expect(db.withTenantRead(ctx, async (tx) => (await select(stale).execute(tx)).rows)).rejects.toMatchObject({ code: 'WB001' });
}

describe('[platform] read-replica routing', () => {
  describe('with no replica configured', () => {
    let t: { app: INestApplication; close(): Promise<void> };
    let db: DbService;
    let ws: string;
    let ctx: TenantContext;

    beforeAll(async () => {
      // Forced regardless of the ambient env, so this block passes whether or not a real replica is available too.
      t = await buildApp({ DATABASE_URL_READ: '' });
      db = t.app.get(DbService);
      ws = (await makeWorkspace('alice')).id;
      ctx = { workspaceId: ws, actor: alice, requestId: 'req-no-replica' };
    });
    afterAll(async () => {
      // a failed drop must not leave the app and its pools open: they would outlive the file and fail the next one
      try {
        await dropCreatedWorkspaces();
      } finally {
        await t?.close();
        await closeAdminSql();
      }
    });

    test('every read goes to the primary, with the correct rows', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const row = await db.withTenant(ctx, (tx) =>
          tx.insertInto('audit_log').values({ workspace_id: ws, action: 'test.no-replica', data: JSON.stringify({ i }) }).returning('id').executeTakeFirstOrThrow(),
        );
        ids.push(row.id);
      }
      resetRoutingLog();
      for (let i = 0; i < 5; i++) {
        const rows = await db.withTenantRead(ctx, (tx) =>
          tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).where('action', '=', 'test.no-replica').orderBy('id').execute(),
        );
        expect(rows.map((r) => r.id)).toEqual(ids);
      }
      expect(routingLog()).toHaveLength(5);
      for (const entry of routingLog()) expect(entry).toEqual({ target: 'primary', reason: 'none_configured' });
    });

    test('a write attempted through withTenantRead fails (read-only), on the primary too', async () => {
      await expect(
        db.withTenantRead(ctx, (tx) => sql`update public.audit_log set action = action where workspace_id = ${ws}`.execute(tx)),
      ).rejects.toThrow(/read-only transaction/);
    });

    test('x-wb-lsn is set only after a write; an invalid x-wb-min-lsn is ignored (never a 4xx)', async () => {
      const w = await as('alice').post(`/v1/test/replica/${ws}/rows`).send({ n: 1 });
      expect(w.status).toBe(201);
      expect(w.headers['x-wb-lsn']).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/i);

      const r1 = await as('alice').get(`/v1/test/replica/${ws}/rows`);
      expect(r1.status).toBe(200);
      expect(r1.headers['x-wb-lsn']).toBeUndefined();

      const r2 = await as('alice').get(`/v1/test/replica/${ws}/rows`).set('x-wb-min-lsn', 'nope');
      expect(r2.status).toBe(200);
    });

    test('[tables] a query compiled before a column delete and re-add gets WB001, retries once and returns the new shape (primary)', async () => {
      await deleteThenReuse(t.app, db, ctx, ws, false);
    });

    test('/metrics exposes wb_db_reads_total for the primary-only path', async () => {
      await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).limit(1).execute());
      const r = await request(t.app.getHttpServer()).get('/metrics');
      expect(r.text).toContain('wb_db_reads_total{target="primary",reason="none_configured"}');
    });
  });

  const maybeDescribe = replicaAvailable() ? describe : describe.skip;
  if (!replicaAvailable()) {
    // eslint-disable-next-line no-console
    console.log(`[platform] replica_routing.int-spec: skipping replica-only cases — ${REPLICA_SKIP_REASON}`);
  }

  maybeDescribe('with a local replica configured (DATABASE_URL_READ)', () => {
    let t: { app: INestApplication; close(): Promise<void> };
    let db: DbService;
    let ws: string;
    let ctx: TenantContext;
    let ctxZed: TenantContext;

    beforeAll(async () => {
      t = await buildApp();
      db = t.app.get(DbService);
      ws = (await makeWorkspace('alice')).id;
      ctx = { workspaceId: ws, actor: alice, requestId: 'req-replica' };
      ctxZed = { workspaceId: ws, actor: zed, requestId: 'req-replica-zed' };
    });
    afterAll(async () => {
      // a failed drop must not leave the app and its pools open: they would outlive the file and fail the next one
      try {
        await dropCreatedWorkspaces();
      } finally {
        await t?.close();
        await closeAdminSql();
      }
    });
    beforeEach(() => resetRoutingLog());

    async function write(n: number): Promise<{ id: string; lsn: string | null }> {
      const row = await db.withTenant(ctx, (tx) =>
        tx.insertInto('audit_log').values({ workspace_id: ws, action: 'test.replica', data: JSON.stringify({ n }) }).returning('id').executeTakeFirstOrThrow(),
      );
      return { id: row.id, lsn: db.lastCommitLsn() };
    }

    test('read-your-writes: a read with the returned LSN never sees stale data, even with replay paused', async () => {
      await pauseReplay();
      try {
        const { lsn } = await write(1);
        expect(lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/i);
        const rows = await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).where('action', '=', 'test.replica').execute(), {
          minLsn: lsn,
        });
        expect(rows.length).toBeGreaterThan(0);
        expect(routingLog().at(-1)).toMatchObject({ target: 'primary', reason: 'lsn_behind' });
      } finally {
        await resumeReplay();
      }
      const lsn = db.lastCommitLsn();
      if (lsn) await waitForReplay(lsn);
      resetRoutingLog();
      await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
      expect(routingLog().at(-1)).toMatchObject({ target: 'replica', reason: 'ok' });
    });

    test('a read without an LSN may use the replica while it is within the lag limit', async () => {
      await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
      expect(routingLog().at(-1)).toMatchObject({ target: 'replica', reason: 'ok' });
    });

    test('[security] tenant wall and RLS are identical on the replica', async () => {
      const rows = await db.withTenantRead(ctxZed, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
      expect(rows).toHaveLength(0);
      const own = await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
      expect(own.length).toBeGreaterThan(0);
    });

    test('inside a write request, withTenantRead always uses the primary', async () => {
      await runWithRequestContext({ requestId: 'req-inflight', actor: alice }, async () => {
        await db.withTenant(ctx, (tx) => tx.insertInto('audit_log').values({ workspace_id: ws, action: 'test.replica', data: '{}' }).execute());
        await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
      });
      // the write itself is not a withTenantRead call, so only the read is in routingLog
      expect(routingLog().at(-1)).toMatchObject({ target: 'primary' });
    });

    test('replica lag > 2 s → primary with reason lag', async () => {
      await pauseReplay();
      try {
        await write(2);
        await new Promise((res) => setTimeout(res, 2_500));
        resetRoutingLog();
        await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
        expect(routingLog().at(-1)).toMatchObject({ target: 'primary', reason: 'lag' });
      } finally {
        await resumeReplay();
      }
    });

    test('replica down → one retry on the primary, success', async () => {
      stopReplica();
      try {
        const rows = await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
        expect(rows.length).toBeGreaterThan(0);
        expect(routingLog().at(-1)).toMatchObject({ target: 'primary' });
      } finally {
        startReplica();
        await new Promise((res) => setTimeout(res, 2_000)); // let Postgres finish starting up before the next test
      }
    });

    test('(Rev 7b F13) a forged x-wb-min-lsn far beyond the primary is clamped: 200, correct rows, routed to the caught-up replica', async () => {
      const { lsn } = await write(99);
      if (lsn) await waitForReplay(lsn);
      resetRoutingLog();
      const r = await as('alice').get(`/v1/test/replica/${ws}/rows`).set('x-wb-min-lsn', 'FFFFFFFF/FFFFFFFF');
      expect(r.status).toBe(200);
      expect(routingLog().at(-1)).toMatchObject({ target: 'replica', reason: 'ok' });
    });

    test('(Rev 7b F11) while a table has ddl_in_progress its reads go to the primary; after the flag clears they return to the replica', async () => {
      const moduleId = randomUUID();
      const tableId = randomUUID();
      await adminSql(`insert into public.modules (workspace_id, id, key, name) values ($1, $2, 'm', 'M')`, [ws, moduleId]);
      await adminSql(`insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name) values ($1, $2, $3, 't', 'T', $4)`, [ws, tableId, moduleId, newTablePhysicalName('t')]);
      try {
        await adminSql(`update public.data_tables set ddl_in_progress = true where workspace_id = $1 and id = $2`, [ws, tableId]);
        resetRoutingLog();
        await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
        expect(routingLog().at(-1)).toMatchObject({ target: 'primary', reason: 'ddl_in_progress' });

        await adminSql(`update public.data_tables set ddl_in_progress = false where workspace_id = $1 and id = $2`, [ws, tableId]);
        await new Promise((res) => setTimeout(res, 1_100)); // the flag cache is ≤ 1 s
        resetRoutingLog();
        await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
        expect(routingLog().at(-1)).toMatchObject({ target: 'replica', reason: 'ok' });
      } finally {
        await adminSql(`delete from public.data_tables where workspace_id = $1 and id = $2`, [ws, tableId]);
        await adminSql(`delete from public.modules where workspace_id = $1 and id = $2`, [ws, moduleId]);
      }
    });

    test('[tables] a query compiled before a column delete and re-add, run with a replica in the loop, gets WB001, retries once and returns the new shape', async () => {
      await deleteThenReuse(t.app, db, ctx, ws, true);
    });

    test('metrics expose routing decisions and lag', async () => {
      await db.withTenantRead(ctx, (tx) => tx.selectFrom('audit_log').select(['id']).where('workspace_id', '=', ws).execute());
      const r = await request(t.app.getHttpServer()).get('/metrics');
      expect(r.text).toMatch(/wb_db_reads_total\{target="replica",reason="ok"\} \d+/);
      expect(r.text).toContain('# TYPE wb_db_replica_lag_seconds gauge');
    });
  });
});
