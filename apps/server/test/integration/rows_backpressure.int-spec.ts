import { type RowDTO, type TableMeta, uuidv7 } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { DbService } from '../../src/db/db.service';
import { RetryLaterError } from '../../src/modules/jobs/retry-later.error';
import { AccessService } from '../../src/modules/access/access.service';
import { RowEvents } from '../../src/modules/rows/row-events';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeRowsBulk, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { readQueue } from '../support/jobs';
import { SEED, type SeedUser } from '../support/tokens';

// Task 15d (Rev 7 H8): table events are skipped for tables without subscribers; one rows.upserted per page.

// RowWriter.write costs ~20 ms/row here, so the 10k-row volume cases seed their rows with one SQL insert
// (makeRowsBulk) and publish 20 pages of 500 existing row ids straight through publishPage; the page-mode RowWriter
// path itself is proven on 2 pages of 50 rows.
jest.setTimeout(120_000);

let t: TestApp;
let db: DbService;
let writer: RowWriter;
let events: RowEvents;
let catalog: TableCatalog;
const fake = new FakeRowAccess();
let capacityImpl: JobsService['assertCapacity'] = async () => {};

beforeAll(async () => {
  t = await createTestApp({
    providers: [fake.provider()],
  });
  jest.spyOn(t.app.get(JobsService), 'assertCapacity').mockImplementation((...a) => capacityImpl(...a));
  fake.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
  writer = t.app.get(RowWriter);
  events = t.app.get(RowEvents);
  catalog = t.app.get(TableCatalog);
});
afterEach(() => {
  fake.reset();
  capacityImpl = async () => {};
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let ws: string;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});

const ctxOf = (user: SeedUser): TenantContext => ({
  workspaceId: ws,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
  requestId: `req-${user}`,
});

const loadMeta = (tableId: string): Promise<TableMeta> => db.withTenant(ctxOf('bob'), (tx) => catalog.load(tx, tableId, { workspaceId: ws }));

async function insertInvoker(tableId: string, kind: string, opts: { enabled: boolean }): Promise<string> {
  const wf = uuidv7();
  await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
  const id = uuidv7();
  await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, $4, $5, $6)`, [
    ws,
    id,
    wf,
    kind,
    tableId,
    opts.enabled,
  ]);
  return id;
}

const setInvokerEnabled = (id: string, enabled: boolean): Promise<unknown> =>
  adminSql(`update public.invokers set enabled = $3 where workspace_id = $1 and id = $2`, [ws, id, enabled]);

async function tableEvents(tableId: string) {
  return (await readQueue('wb_events')).filter((m) => (m.payload as { tableId?: string }).tableId === tableId);
}

/** `total` rows in pages of `pageSize`, one transaction per page: RowWriter.write with events 'page', then publishPage. */
async function upsertPages(meta: TableMeta, total: number, o: { pageSize: number; origin: 'import' }): Promise<string[]> {
  const actor: Actor = {
    kind: 'user',
    userId: SEED.users.bob,
    roles: [],
    attributes: {},
  };
  const all: string[] = [];
  for (let p = 0; p * o.pageSize < total; p++) {
    const ctx: TenantContext = { ...ctxOf('bob'), requestId: `page-${p}` };
    await db.withTenant(ctx, async (tx) => {
      const ids: string[] = [];
      for (let i = 0; i < o.pageSize; i++) {
        const row = await writer.write(tx, meta, null, { name: `r${p}_${i}` }, o.origin, actor, { events: 'page' });
        ids.push(row.id);
      }
      await events.publishPage(tx, meta, ids, {
        origin: o.origin,
        actorId: actor.userId,
        depth: 0,
        rootRunId: null,
      });
      all.push(...ids);
    });
  }
  return all;
}

/** Every row id of the table, in id order (rows seeded by makeRowsBulk). */
async function allRowIds(meta: TableMeta): Promise<string[]> {
  return (await adminSql<{ id: string }>(`select id from "${meta.schema}"."${meta.physicalName}" order by id`)).map((r) => r.id);
}

/** Publishes `ids` in pages of `pageSize`, one transaction (request id `page-<p>`) and one publishPage per page. */
async function publishPages(meta: TableMeta, ids: string[], pageSize: number): Promise<string[][]> {
  const pages: string[][] = [];
  for (let p = 0; p * pageSize < ids.length; p++) {
    const page = ids.slice(p * pageSize, (p + 1) * pageSize);
    await db.withTenant({ ...ctxOf('bob'), requestId: `page-${p}` }, (tx) =>
      events.publishPage(tx, meta, page, {
        origin: 'import',
        actorId: SEED.users.bob,
        depth: 0,
        rootRunId: null,
      }),
    );
    pages.push(page);
  }
  return pages;
}

describe('[rows] backpressure (Rev 7 H8)', () => {
  test('hasRowSubscribers follows enabled row invokers and on_condition bindings', async () => {
    const tbl = await makeTable(ws, 'bob', 'bp_flag', [colReq('text', { key: 'name' })]);
    expect((await loadMeta(tbl.id)).hasRowSubscribers).toBe(false);
    const inv = await insertInvoker(tbl.id, 'row_updated', { enabled: true });
    expect((await loadMeta(tbl.id)).hasRowSubscribers).toBe(true);
    await setInvokerEnabled(inv, false);
    expect((await loadMeta(tbl.id)).hasRowSubscribers).toBe(false);
    // a non-row invoker kind does not count
    await insertInvoker(tbl.id, 'webhook', { enabled: true });
    expect((await loadMeta(tbl.id)).hasRowSubscribers).toBe(false);
    // a table_workflows binding counts only with start_policy 'on_condition' (on_create starts via ROW_CREATE_HOOK)
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Bound')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    const binding = uuidv7();
    const colId = (await loadMeta(tbl.id)).columnsByKey.get('name')!.id;
    await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [
      ws,
      binding,
      tbl.id,
      wf,
      colId,
    ]);
    const setPolicy = (policy: string) =>
      adminSql(`update public.table_workflows set start_policy = $3 where workspace_id = $1 and id = $2`, [ws, binding, policy]);
    expect((await loadMeta(tbl.id)).hasRowSubscribers).toBe(false);
    await setPolicy('on_create');
    expect((await loadMeta(tbl.id)).hasRowSubscribers).toBe(false);
    await setPolicy('on_condition');
    expect((await loadMeta(tbl.id)).hasRowSubscribers).toBe(true);
    // another table's subscriber does not count
    const other = await makeTable(ws, 'bob', 'bp_flag_other', [colReq('text', { key: 'name' })]);
    expect((await loadMeta(other.id)).hasRowSubscribers).toBe(false);
  });

  test('no subscribers: updates enqueue nothing; API creates still enqueue row.created', async () => {
    const tbl = await makeTable(ws, 'bob', 'bp_none', [colReq('text', { key: 'name' })]);
    const r = (
      await as('bob')
        .post(`/v1/tables/${tbl.id}/rows`)
        .send({ values: { name: 'A' } })
    ).body as RowDTO;
    await as('bob')
      .patch(`/v1/tables/${tbl.id}/rows/${r.id}`)
      .send({ values: { name: 'B' }, expectedVersion: r.version });
    expect((await readQueue('wb_events', r.id)).map((m) => m.kind)).toEqual(['row.created']);
  });

  test('bulk upsert of 10k rows (20 pages of 500) on a table with no subscribers enqueues 0 messages', async () => {
    const tbl = await makeTable(ws, 'bob', 'bp_bulk_none', [colReq('text', { key: 'name' })]);
    const meta = await loadMeta(tbl.id);
    expect(meta.hasRowSubscribers).toBe(false);
    await makeRowsBulk(meta, 10_000);
    const ids = await allRowIds(meta);
    expect(ids).toHaveLength(10_000);
    expect(await publishPages(meta, ids, 500)).toHaveLength(20);
    // the real page-mode write path, too: RowWriter.write with events 'page' + publishPage
    await upsertPages(meta, 100, { pageSize: 50, origin: 'import' });
    expect(await tableEvents(tbl.id)).toHaveLength(0);
  });

  test('with a subscriber: exactly one rows.upserted per page of 500 over 10k rows', async () => {
    const tbl = await makeTable(ws, 'bob', 'bp_bulk_sub', [colReq('text', { key: 'name' })]);
    await insertInvoker(tbl.id, 'row_updated', { enabled: true });
    const meta = await loadMeta(tbl.id);
    expect(meta.hasRowSubscribers).toBe(true);
    await makeRowsBulk(meta, 10_000);
    const ids = await allRowIds(meta);
    const pages = await publishPages(meta, ids, 500);
    expect(pages).toHaveLength(20);

    const msgs = await tableEvents(tbl.id);
    expect(msgs).toHaveLength(20);
    expect(new Set(msgs.map((m) => m.kind))).toEqual(new Set(['rows.upserted']));
    msgs.forEach((m, p) => {
      expect(m.workspaceId).toBe(ws);
      expect(m.idempotencyKey).toBe(`rows.upserted:${tbl.id}:page-${p}:${pages[p]![0]}:500`);
      expect(m.payload).toEqual({
        tableId: tbl.id,
        rowIds: pages[p],
        origin: 'import',
        actorId: SEED.users.bob,
        runId: null,
        syncRunId: null,
        depth: 0,
        rootRunId: null,
        txAt: expect.any(String),
      });
    });
    expect(new Set(msgs.flatMap((m) => (m.payload as { rowIds: string[] }).rowIds))).toEqual(new Set(ids));
  });

  test('page-mode RowWriter writes with a subscriber: no per-row events, one rows.upserted per page', async () => {
    const tbl = await makeTable(ws, 'bob', 'bp_page_sub', [colReq('text', { key: 'name' })]);
    await insertInvoker(tbl.id, 'row_updated', { enabled: true });
    const meta = await loadMeta(tbl.id);
    const ids = await upsertPages(meta, 100, {
      pageSize: 50,
      origin: 'import',
    });
    expect(ids).toHaveLength(100);
    const msgs = await tableEvents(tbl.id);
    expect(msgs.map((m) => m.kind)).toEqual(['rows.upserted', 'rows.upserted']);
    const payloads = msgs.map((m) => m.payload as { rowIds: string[] });
    expect(payloads.map((p) => p.rowIds)).toEqual([ids.slice(0, 50), ids.slice(50)]);
    expect(msgs.map((m) => m.idempotencyKey)).toEqual([
      `rows.upserted:${tbl.id}:page-0:${ids[0]}:50`,
      `rows.upserted:${tbl.id}:page-1:${ids[50]}:50`,
    ]);
    // (tableEvents holds every wb_events message of the table: per-row events carry tableId too, so none were enqueued)
    // an empty page publishes nothing; a sync run's page is keyed by its syncRunId instead of the request id
    await db.withTenant(ctxOf('bob'), (tx) => events.publishPage(tx, meta, [], { origin: 'import', actorId: null }));
    expect(await tableEvents(tbl.id)).toHaveLength(2);
    const syncRunId = uuidv7();
    await db.withTenant(ctxOf('bob'), (tx) =>
      events.publishPage(tx, meta, ids.slice(0, 3), {
        origin: 'inflow',
        actorId: null,
        syncRunId,
      }),
    );
    const synced = (await tableEvents(tbl.id)).slice(2);
    expect(synced.map((m) => m.idempotencyKey)).toEqual([`rows.upserted:${tbl.id}:${syncRunId}:${ids[0]}:3`]);
    expect(synced[0]!.payload).toMatchObject({
      origin: 'inflow',
      syncRunId,
      actorId: null,
      runId: null,
    });
  });

  test('HTTP bulk patch emits one rows.upserted with only the updated rows; a rolled-back page emits nothing', async () => {
    const tbl = await makeTable(ws, 'bob', 'bp_http', [colReq('text', { key: 'name' })]);
    await insertInvoker(tbl.id, 'row_updated', { enabled: true });
    const mk = async (n: string) =>
      (
        await as('bob')
          .post(`/v1/tables/${tbl.id}/rows`)
          .send({ values: { name: n } })
      ).body as RowDTO;
    const [a, b, c] = [await mk('A'), await mk('B'), await mk('C')] as [RowDTO, RowDTO, RowDTO];
    const before = (await tableEvents(tbl.id)).length;

    fake.grant('carol', tbl.id, {
      actions: ['view', 'edit'],
      rowPredicate: {
        view: null,
        edit: { sql: '"r"."id" <> $1', params: [c.id] },
      },
    });
    const r = await as('carol')
      .patch(`/v1/tables/${tbl.id}/rows`)
      .send({ rowIds: [a.id, b.id, c.id], values: { name: 'Z' } });
    expect(r.status).toBe(200);
    expect(r.body.failed).toHaveLength(1);
    const upserted = (await tableEvents(tbl.id)).slice(before);
    expect(upserted.map((m) => m.kind)).toEqual(['rows.upserted']);
    expect([...(upserted[0]!.payload as { rowIds: string[] }).rowIds].sort()).toEqual([a.id, b.id].sort());

    // every row fails: nothing published
    const none = await as('carol')
      .patch(`/v1/tables/${tbl.id}/rows`)
      .send({ rowIds: [c.id], values: { name: 'Q' } });
    expect(none.body.updated).toEqual([]);
    expect((await tableEvents(tbl.id)).slice(before)).toHaveLength(1);

    // a rolled-back page (transaction aborts after publishPage) enqueues nothing
    const meta = await loadMeta(tbl.id);
    const actor: Actor = {
      kind: 'user',
      userId: SEED.users.bob,
      roles: [],
      attributes: {},
    };
    await expect(
      db.withTenant(ctxOf('bob'), async (tx) => {
        const row = await writer.write(tx, meta, null, { name: 'x' }, 'import', actor, { events: 'page' });
        await events.publishPage(tx, meta, [row.id], {
          origin: 'import',
          actorId: actor.userId,
          depth: 0,
          rootRunId: null,
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect((await tableEvents(tbl.id)).slice(before)).toHaveLength(1);
  });

  test('bulk PATCH maps a capacity pause to 503 queue_backpressure with Retry-After, only when the table has subscribers', async () => {
    const tbl = await makeTable(ws, 'bob', 'bp_cap', [colReq('text', { key: 'name' })]);
    const row = (
      await as('bob')
        .post(`/v1/tables/${tbl.id}/rows`)
        .send({ values: { name: 'A' } })
    ).body as RowDTO;
    const calls: unknown[] = [];
    capacityImpl = async (w, o) => {
      calls.push([w, o]);
      throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
    };
    // no subscribers: never asked, patch goes through
    const ok = await as('bob')
      .patch(`/v1/tables/${tbl.id}/rows`)
      .send({ rowIds: [row.id], values: { name: 'B' } });
    expect(ok.status).toBe(200);
    expect(calls).toHaveLength(0);

    await insertInvoker(tbl.id, 'row_updated', { enabled: true });
    const paused = await as('bob')
      .patch(`/v1/tables/${tbl.id}/rows`)
      .send({ rowIds: [row.id], values: { name: 'C' } });
    expect(paused.status).toBe(503);
    expect(paused.body.code).toBe('queue_backpressure');
    expect(paused.headers['retry-after']).toBe('30');
    expect(calls).toEqual([[ws, { producer: 'bulk' }]]);
    // checked before any write: the row is untouched and the paused request enqueued nothing
    const detail = (await as('bob').get(`/v1/tables/${tbl.id}/rows/${row.id}`)).body as { row: RowDTO };
    expect(detail.row.values.name).toBe('B');
    expect((await tableEvents(tbl.id)).filter((m) => m.kind === 'rows.upserted')).toHaveLength(0);
    // Retry-After only accompanies queue_backpressure
    const missing = await as('bob')
      .patch(`/v1/tables/${uuidv7()}/rows`)
      .send({ rowIds: [row.id], values: { name: 'D' } });
    expect(missing.status).toBe(404);
    expect(missing.headers['retry-after']).toBeUndefined();
  });
});
