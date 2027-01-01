import type { INestApplication } from '@nestjs/common';
import { encodeFilters, type ListRowsResult } from '@wb/types';
import type { Pool, PoolClient } from 'pg';
import { runWithRequestContext, type TenantContext } from '../../src/common/request-context';
import { DbService, PG_POOL } from '../../src/db/db.service';
import { ReplicaRouter, type ReplicaPick } from '../../src/db/replica-router';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, setColumnLevel } from '../support/factories';
import { as, bindHttp } from '../support/http';
import { pauseReplay, REPLICA_SKIP_REASON, replicaAvailable, resetRoutingLog, resumeReplay, routingLog, waitForReplay } from '../support/replica';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// track-b-query.md Task 15a (spec §2.12.1, decision X6): rows, facets, group counts, global search and every export
// batch read through `DbService.withTenantRead`. N's real API is used as is: `withTenantRead(ctx, fn)` takes the LSN
// from the request (`rc.minLsn`, set by LsnInterceptor from `x-wb-min-lsn`), so B needs no `read-lsn.ts` helper.
//
//  1. no replica configured: everything works, every routing decision is `primary` / `none_configured`. Always runs.
//  2. a scripted router (the app's `ReplicaRouter` replaced by `RecordingRouter`; its "replica" is a pool over the
//     primary, so the reads really run, in `begin read only` transactions exactly as on a replica). Always runs.
//  3. a live replica (`npm run db:replica:up`, `DATABASE_URL_READ`): skipped with a reason otherwise.

const EXPORT_PATH = (fx: QueryFixture): string => `/v1/tables/${fx.itemsId}/export`;
const MIN_LSN = '0/16B3748';

/** A pool that hands out the primary's connections; can fail chosen `connect()` calls the way a dead replica does. */
class FlakyReplicaPool {
  connects = 0;
  failOn = new Set<number>();
  constructor(private readonly real: () => Pool) {}
  async connect(): Promise<PoolClient> {
    const n = ++this.connects;
    if (this.failOn.has(n)) throw Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });
    return this.real().connect();
  }
  async end(): Promise<void> {}
}

/** Answers every `pick` with the fake replica (or the primary when `mode` is 'primary') and remembers what was asked. */
class RecordingRouter extends ReplicaRouter<Pool> {
  mode: 'replica' | 'primary' = 'replica';
  picks: { minLsn: string | null; workspaceId: string | undefined }[] = [];
  down: string[] = [];
  replicaPool!: FlakyReplicaPool;
  primary!: () => Pool;
  constructor() {
    super({ primaryPool: {} as Pool });
  }
  override async pick(minLsn: string | null, opts: { workspaceId?: string } = {}): Promise<ReplicaPick<Pool>> {
    this.picks.push({ minLsn, workspaceId: opts.workspaceId });
    if (this.mode === 'primary') return { target: 'primary', pool: this.primary(), reason: 'lsn_behind' };
    return { target: 'replica', pool: this.replicaPool as unknown as Pool, replicaId: 'fake-1', reason: 'ok' };
  }
  override markDown(replicaId: string): void {
    this.down.push(replicaId);
  }
}

const ctxOf = (fx: QueryFixture, requestId: string): TenantContext => ({
  workspaceId: fx.ws,
  actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} },
  requestId,
});

describe('[query] read replicas: no replica configured (all on the primary)', () => {
  let t: TestApp;
  let fx: QueryFixture;
  beforeAll(async () => {
    t = await createTestApp({ env: { DATABASE_URL_READ: '' } });
    fx = await makeQueryFixture();
    await seedQueryRows(fx);
  }, 60_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('list, facets, group counts, search and export work and only primary decisions are made', async () => {
    resetRoutingLog();
    const list = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`);
    expect((list.body as ListRowsResult).rows).toHaveLength(5);
    const stage = fx.columns['stage']!.id;
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${stage}`)).body.values.length).toBeGreaterThan(0);
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/group-counts/${stage}`)).body.values.length).toBeGreaterThan(0);
    expect((await as('alice').get(`/v1/workspaces/${fx.ws}/search`).query({ q: 'apple' })).body.length).toBeGreaterThan(0);
    const csv = await as('alice').get(EXPORT_PATH(fx)).buffer(true).parse((res, cb) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (d += c));
      res.on('end', () => cb(null, d));
    });
    expect(csv.status).toBe(200);
    const log = routingLog();
    expect(log.length).toBeGreaterThanOrEqual(5); // one decision per read (search: one per table searched)
    expect(log.every((d) => d.target === 'primary' && d.reason === 'none_configured')).toBe(true);
  });
});

describe('[query] read replicas: routing with a scripted router', () => {
  let t: TestApp;
  let fx: QueryFixture;
  const router = new RecordingRouter();
  const exportText = async (user: 'alice' | 'carol' = 'alice'): Promise<{ status: number; text: string }> => {
    const r = await as(user).get(EXPORT_PATH(fx)).buffer(true).parse((res, cb) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (d += c));
      res.on('end', () => cb(null, d));
    });
    return { status: r.status, text: r.body as string };
  };
  const auditRows = async (): Promise<{ data: Record<string, unknown> }[]> =>
    adminSql(`select data from public.audit_log where workspace_id = $1 and action = 'export.table' order by created_at`, [fx.ws]);

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: ReplicaRouter, useValue: router }] });
    const pool = t.app.get<Pool>(PG_POOL);
    router.primary = () => pool;
    router.replicaPool = new FlakyReplicaPool(() => pool);
    fx = await makeQueryFixture();
    await seedQueryRows(fx);
  }, 60_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(() => {
    router.mode = 'replica';
    router.picks = [];
    router.down = [];
    router.replicaPool.failOn.clear();
    resetRoutingLog();
  });

  const stage = () => fx.columns['stage']!.id;
  const paths: [string, () => string, (b: never) => void][] = [
    ['rows', () => `/v1/tables/${fx.itemsId}/rows`, (b: ListRowsResult) => expect(b.rows).toHaveLength(5)],
    ['facets', () => `/v1/tables/${fx.itemsId}/facets/${stage()}`, (b: { values: unknown[] }) => expect(b.values.length).toBeGreaterThan(0)],
    ['group-counts', () => `/v1/tables/${fx.itemsId}/group-counts/${stage()}`, (b: { values: unknown[] }) => expect(b.values.length).toBeGreaterThan(0)],
    ['search', () => `/v1/workspaces/${fx.ws}/search?q=apple`, (b: unknown[]) => expect(b.length).toBeGreaterThan(0)],
  ] as never;

  test.each(paths)('GET %s asks the router for a replica with the request x-wb-min-lsn (once per read transaction)', async (name, path, check) => {
    const r = await as('alice').get(path()).set('x-wb-min-lsn', MIN_LSN);
    expect(r.status).toBe(200);
    check(r.body as never);
    expect(router.picks.length).toBeGreaterThanOrEqual(1);
    // access, table meta, time zone and link targets are primary steps that never consult the router
    if (name !== 'search') expect(router.picks).toHaveLength(1);
    expect(router.picks.every((p) => p.minLsn === MIN_LSN && p.workspaceId === fx.ws)).toBe(true);
    expect(routingLog().every((d) => d.target === 'replica' && d.reason === 'ok')).toBe(true);
    expect(routingLog()).toHaveLength(router.picks.length);
  });

  test('without x-wb-min-lsn the router is asked with no LSN', async () => {
    await as('alice').get(`/v1/tables/${fx.itemsId}/rows`);
    expect(router.picks).toEqual([{ minLsn: null, workspaceId: fx.ws }]);
  });

  test('a malformed x-wb-min-lsn is ignored (no 4xx), like N specifies', async () => {
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`).set('x-wb-min-lsn', 'garbage');
    expect(r.status).toBe(200);
    expect(router.picks[0]!.minLsn).toBeNull();
  });

  test('when the router answers with the primary the same reads return the same data', async () => {
    const onReplica = (await as('alice').get(`/v1/tables/${fx.itemsId}/rows`)).body;
    router.mode = 'primary';
    resetRoutingLog();
    const onPrimary = (await as('alice').get(`/v1/tables/${fx.itemsId}/rows`)).body;
    expect(onPrimary).toEqual(onReplica);
    expect(routingLog().map((d) => d.target)).toEqual(['primary']);
  });

  test('export: every batch is a routed read, the audit entry is written once, on the primary', async () => {
    const before = (await auditRows()).length;
    const { status, text } = await exportText();
    expect(status).toBe(200);
    expect(text.split('\r\n')).toHaveLength(7);
    expect(router.picks).toHaveLength(1); // 5 rows: one batch; the audit `withTenant` never consults the router
    expect(routingLog().every((d) => d.target === 'replica')).toBe(true);
    const audit = await auditRows();
    expect(audit).toHaveLength(before + 1);
    expect(audit.at(-1)!.data).toMatchObject({ rows: 5 });
  });

  test('views and user state stay on the primary (no routing decision)', async () => {
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/views`)).status).toBe(200);
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/user-state`)).status).toBe(200);
    expect(router.picks).toHaveLength(0);
  });

  test('[access] hidden columns and row predicates apply on the routed path exactly as on the primary', async () => {
    await setColumnLevel(fx.ws, fx.itemsId, 'price', 'member', 'hidden');
    try {
      const viaReplica = (await as('carol').get(`/v1/tables/${fx.itemsId}/rows`)).body as ListRowsResult;
      router.mode = 'primary';
      const viaPrimary = (await as('carol').get(`/v1/tables/${fx.itemsId}/rows`)).body as ListRowsResult;
      expect(viaReplica).toEqual(viaPrimary);
      for (const row of viaReplica.rows) expect('price' in row.values).toBe(false);
      const denied = await as('carol').get(`/v1/tables/${fx.itemsId}/rows`).query({ filters: encodeFilters([{ column: 'price', op: 'is_empty' }]) });
      expect([denied.status, denied.body.code]).toEqual([422, 'hidden_column']);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2`, [fx.ws, fx.itemsId]);
    }
  });

  describe('inside one request (direct service calls with a request context)', () => {
    const inRequest = <T>(id: string, fn: (ctx: TenantContext) => Promise<T>): Promise<T> => {
      const ctx = ctxOf(fx, id);
      return runWithRequestContext({ requestId: id, actor: ctx.actor, workspaceId: fx.ws }, () => fn(ctx));
    };
    const meta = () => t.app.get(DbService).withTenant(ctxOf(fx, 'meta'), (tx) => t.app.get(TableCatalog).load(tx, fx.itemsId));

    test('a read-only request may use the replica: resolving access and the table first does not disable it', async () => {
      const m = await meta();
      const r = await inRequest('req-read', (ctx) => t.app.get(QueryService).list(ctx, m, { filters: [], tz: 'UTC' }, { read: 'replica-ok' }));
      expect(r.rows).toHaveLength(5);
      expect(router.picks).toHaveLength(1);
    });

    test('a write followed by a read in the same request reads the primary without consulting the router', async () => {
      const m = await meta();
      const r = await inRequest('req-write-read', async (ctx) => {
        await t.app.get(DbService).withTenant(ctx, (tx) => tx.insertInto('audit_log').values({ workspace_id: ctx.workspaceId, action: 'test.replica-b', data: '{}' }).execute());
        return t.app.get(QueryService).list(ctx, m, { filters: [], tz: 'UTC' }, { read: 'replica-ok' });
      });
      expect(r.rows).toHaveLength(5);
      expect(router.picks).toHaveLength(0);
      await adminSql(`delete from public.audit_log where workspace_id = $1 and action = 'test.replica-b'`, [fx.ws]);
    });

    test('called without the option (L, D: a read inside a write path) the query stays on the primary', async () => {
      const m = await meta();
      await inRequest('req-default', async (ctx) => {
        expect((await t.app.get(QueryService).list(ctx, m, { filters: [], tz: 'UTC' })).rows).toHaveLength(5);
        const col = [...m.columnsByKey.values()].find((c) => c.key === 'stage')!;
        expect((await t.app.get(QueryService).facets(ctx, m, col.key, { filters: [] })).values.length).toBeGreaterThan(0);
      });
      expect(router.picks).toHaveLength(0);
    });

    test('a replica connection error on export batch 2 retries that batch on the primary: no duplicated row, one complete audit entry', async () => {
      const m = await meta();
      const svc = t.app.get(QueryService);
      const drain = async (read: 'replica-ok' | undefined): Promise<string> =>
        inRequest(`req-export-${read ?? 'primary'}`, async (ctx) => {
          const { chunks } = await svc.exportCsv(ctx, m.table.id, {}, { batchSize: 2, ...(read ? { read } : {}) });
          let text = '';
          for await (const c of chunks) text += c;
          return text;
        });
      const expected = await drain(undefined);
      const before = (await auditRows()).length;
      router.replicaPool.connects = 0;
      router.replicaPool.failOn.add(2); // the second batch's connection dies
      const sinkRetries: number[] = [];
      const off = t.app.get(DbService).addMetricsSink({ dbRead: () => undefined, dbReadRetry: () => sinkRetries.push(1) });
      const flaky = await drain('replica-ok');
      off();
      expect(flaky).toBe(expected);
      expect(sinkRetries).toHaveLength(1);
      expect(router.down).toEqual(['fake-1']);
      const audit = await auditRows();
      expect(audit).toHaveLength(before + 1); // exactly one entry for the flaky export ...
      expect(audit.at(-1)!.data).toEqual({ filters: 0, groups: 0, search: false, sortKeys: 1, rows: 5 }); // ... complete (no `complete: false`), 5 rows counted once, the default sort is one key
    });
  });
});

// ---- needs a live replica (`npm run db:replica:up`, then DATABASE_URL_READ=…:55330) -------------------------------
const live = replicaAvailable() ? describe : describe.skip;
if (!replicaAvailable()) {
  // eslint-disable-next-line no-console
  console.warn(`query_replica: live-replica cases skipped. ${REPLICA_SKIP_REASON}`);
}

live('[query] read replicas: live replica (needs `npm run db:replica:up` and DATABASE_URL_READ)', () => {
  let t: TestApp;
  let primaryOnly: TestApp;
  let fx: QueryFixture;
  beforeAll(async () => {
    primaryOnly = await createTestApp({ env: { DATABASE_URL_READ: '' } });
    t = await createTestApp();
    fx = await makeQueryFixture();
    await seedQueryRows(fx);
  }, 90_000);
  afterAll(async () => {
    await resumeReplay().catch(() => undefined);
    await dropCreatedWorkspaces();
    bindHttp(null);
    await primaryOnly?.close();
    await t?.close();
  });

  const snapshot = async (app: INestApplication): Promise<unknown[]> => {
    const agent = (await import('supertest')).default(app.getHttpServer());
    bindHttp(agent);
    const get = async (p: string) => (await as('alice').get(p)).body as unknown;
    return [
      await get(`/v1/tables/${fx.itemsId}/rows`),
      await get(`/v1/tables/${fx.itemsId}/facets/${fx.columns['stage']!.id}`),
      await get(`/v1/tables/${fx.itemsId}/group-counts/${fx.columns['stage']!.id}`),
      await get(`/v1/workspaces/${fx.ws}/search?q=apple`),
    ];
  };

  test('list, facets, group counts and search match the primary once the replica caught up', async () => {
    const [{ lsn }] = await adminSql<{ lsn: string }>(`select pg_current_wal_lsn()::text as lsn`);
    await waitForReplay(lsn);
    const expected = await snapshot(primaryOnly.app);
    resetRoutingLog();
    expect(await snapshot(t.app)).toEqual(expected);
    expect(routingLog().some((d) => d.target === 'replica')).toBe(true);
  });

  test('a patch followed by a list with the returned x-wb-min-lsn shows the new value (replay paused)', async () => {
    bindHttp((await import('supertest')).default(t.app.getHttpServer()));
    const rowId = fx.rowIds['apple']!;
    await pauseReplay();
    try {
      const patched = await as('alice').patch(`/v1/tables/${fx.itemsId}/rows/${rowId}`).send({ values: { amount: 11 }, version: 1 });
      expect(patched.status).toBe(200);
      const listed = await as('alice')
        .get(`/v1/tables/${fx.itemsId}/rows`)
        .query({ filters: encodeFilters([{ column: 'amount', op: 'eq', value: 11 }]) })
        .set('x-wb-min-lsn', String(patched.headers['x-wb-lsn']));
      expect((listed.body as ListRowsResult).rows).toHaveLength(1); // the router sent it to the primary while the replica lags
    } finally {
      await resumeReplay();
    }
  });
});
