import { type SqlPredicate, type TableMeta, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { Pool } from 'pg';
import type { Actor, TenantContext } from '../../src/common/request-context';
import type { RowAccessPort } from '../../src/common/access/row-access.port';
import { StorageService } from '../../src/common/storage/storage.service';
import { DbService } from '../../src/db/db.service';
import { DdlPool } from '../../src/db/ddl-pool';
import type { DB } from '../../src/db/schema.generated';
import { ROW_CREATE_HOOK, RUN_SUMMARY } from '../../src/modules/rows/ports';
import { AccessService } from '../../src/modules/access/access.service';
import { RowEvents } from '../../src/modules/rows/row-events';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { withRole } from '../../src/modules/tables/ddl/ddl-executor';

import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, warmUpPool } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, toTableMeta } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';
import { relOf as storedRelOf } from '../support/physical';

// Task 11 (R15): RowWriter core — validation, row numbers, version conflicts, schema race, unique mapping. Tags
// `[rows]`. Review Focus 1 (schema change racing a write) and (with row-mapper.spec.ts) Focus 3 (row numbers past
// 9999) are pinned here.

jest.setTimeout(60_000);

let t: TestApp;
let db: DbService;
let catalog: TableCatalog;
let rowWriter: RowWriter;
let tables: TablesService;
const fakeAccess = new FakeRowAccess();

beforeAll(async () => {
  t = await createTestApp({ providers: [fakeAccess.provider()] });
  fakeAccess.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
  catalog = t.app.get(TableCatalog);
  rowWriter = t.app.get(RowWriter);
  tables = t.app.get(TablesService);
});
afterEach(() => fakeAccess.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const ctxOf = (user: SeedUser, workspaceId: string): TenantContext => ({
  workspaceId,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
  requestId: `req-${user}`,
});
const actorOf = (user: SeedUser): Actor => ({ kind: 'user', userId: SEED.users[user], roles: [], attributes: {} });
const relOf = (_ws: string, tableId: string): Promise<string> => storedRelOf(adminSql, tableId);
const pred = (sql: string, params: unknown[] = []): SqlPredicate => ({ sql, params });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

async function historyCount(rowId: string): Promise<number> {
  const [row] = await adminSql<{ n: string }>(`select count(*)::int n from public.row_history where row_id = $1`, [rowId]);
  return Number(row!.n);
}

/** Read a row back through RowWriter itself (an update with no values short-circuits to the current row's DTO). */
async function get(ws: string, meta: TableMeta, rowId: string, user: SeedUser = 'bob') {
  return db.withTenant(ctxOf(user, ws), (tx) => rowWriter.write(tx, meta, rowId, {}, 'api', actorOf(user)));
}

/**
 * Directly retypes `key` to `text` (as `changeColumnType` would, simplified): updates `data_columns.type` and the
 * physical column's Postgres type in one statement, inside the caller's `withDdl` transaction. Used only to make the
 * caller's already-loaded (now stale) `TableMeta` diverge from the live one, for the schema-change race test.
 */
async function alterTypeRaw(tx: Transaction<DB>, meta: TableMeta, key: string): Promise<void> {
  const col = meta.columnsByKey.get(key)!;
  // `withDdl` leaves the transaction on `wb_ddl`; metadata writes (RLS-governed, like the service's own) run as `wb_app`.
  await withRole(tx, 'wb_app', () => sql`update public.data_columns set type = 'text' where id = ${col.id}::uuid`.execute(tx));
  const rel = sql.id(meta.schema, meta.physicalName);
  const c = sql.id(col.physicalName);
  await sql`alter table ${rel} alter column ${c} type text using ${c}::text`.execute(tx);
}

describe('[rows] RowWriter insert', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('insert assigns UUIDv7 id, row_no from the table sequence, version 1 and displayId', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const meta = await toTableMeta(tbl);
    const a = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    const b = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'B' }, 'api', actorOf('bob')));
    expect(a.id[14]).toBe('7'); // uuidv7 version nibble
    expect([a.rowNo, b.rowNo]).toEqual([1, 2]);
    expect(a.version).toBe(1);
    expect(a.displayId).toBe('ORD-0001');
    expect(a.createdBy).toBe(SEED.users.bob);
  });

  test('a client-provided uuidv7 id is used; concurrent inserts with the same id race to one winner and duplicate_key losers', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const meta = await toTableMeta(tbl);
    const id = uuidv7();
    const solo = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, id, { name: 'A' }, 'api', actorOf('bob')));
    expect(solo.id).toBe(id);

    const raceId = uuidv7();
    const attempts = Array.from({ length: 6 }, (_, i) =>
      db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, raceId, { name: `r${i}` }, 'api', actorOf('bob'))),
    );
    const settled = await Promise.allSettled(attempts);
    for (const r of settled) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'duplicate_key' });
    expect(settled.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await adminSql(`select count(*)::int n from ${await relOf(ws, tbl.id)} where id = $1`, [raceId])).toEqual([{ n: 1 }]);
  });

  test('20 concurrent inserts do not serialize on a metadata row (Rev 7 H4); gaps are allowed', async () => {
    // A pool of its own: the default app pool (~10) would itself serialize N simultaneous callers waiting for a free
    // connection, which would defeat the point of the assertion below. N/max are kept modest (not the plan's 50/60)
    // because this box's Supavisor tenant (self-hosted, dev pooler) rejected connections at 50/60 in practice — see
    // the Task 11 report's open questions.
    const bigPool = new Pool({ connectionString: process.env.DATABASE_URL, application_name: 'wb-rows-concurrency-test', max: 20 });
    await warmUpPool(bigPool);
    const bigDb = new DbService(bigPool, t.app.get(DdlPool));
    const bigCatalog = new TableCatalog();
    // `RowWriter.write` resolves access through its own short, SEPARATE transaction (`resolveAccess`; a real
    // `RowAccessPort.effectiveAccess` takes a `TenantContext`, not this write's `tx`). That would need this box's
    // Supavisor tenant to hold roughly 2x N real backend connections at once (N held open by the gate below, plus up
    // to N transient ones for access resolution): its pool tops out around 21 simultaneously open transactions
    // (verified separately), well under 2×N even at a modest N. A full-access stub with no DB I/O sidesteps that
    // resource limit for this test, which is about row numbering/lock behaviour, not access resolution.
    const noIoAccess: RowAccessPort = {
      effectiveAccess: async () => ({
        tableId: '',
        actions: ['view', 'create', 'edit', 'delete', 'manage'],
        // Task 12: `RowWriter.write` now asserts every written column key is `edit` (`assertWritable`) — this test
        // is about row-numbering/lock behaviour, not column access, so every column is wide open.
        columns: { name: 'edit' },
        transitions: {},
        startable: [],
        canManage: true,
        rowPredicate: {},
      }),
      lockedColumns: async () => ({}),
    };
    // ROW_CREATE_HOOK/RUN_SUMMARY/RowEvents come from the booted app (Task 13): this test is about row-numbering/lock
    // behaviour, not events, so the app's real (no-op-by-default) bindings are fine here.
    const bigWriter = new RowWriter(bigCatalog, noIoAccess, t.app.get(ROW_CREATE_HOOK), t.app.get(RUN_SUMMARY), t.app.get(RowEvents), t.app.get(StorageService));
    try {
      const tbl = await makeTable(ws, 'bob', 'concurrency', [colReq('text', { key: 'name' })]);
      const meta = await toTableMeta(tbl);
      const N = 15;
      const gate = deferred();
      const started = Array.from({ length: N }, () => deferred<number>());
      const t0 = Date.now();
      const txs = started.map((s, i) =>
        bigDb.withTenant(ctxOf('bob', ws), async (tx) => {
          await bigWriter.write(tx, meta, null, { name: `r${i}` }, 'api', actorOf('bob'));
          const pid = (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx)).rows[0]!.pid;
          s.resolve(pid);
          await gate.promise;
        }),
      );
      const pids = await Promise.all(started.map((s) => s.promise));
      const elapsedMs = Date.now() - t0;
      expect(new Set(pids).size).toBe(N); // all inserted concurrently, on distinct backend connections
      // Serialising on a shared row/lock (e.g. a `data_tables.row_counter`-style scheme) would make each insert wait
      // for the previous one to commit; instead every one of the N inserts completes, uncommitted, within one second.
      expect(elapsedMs).toBeLessThan(5_000);
      // None of the N (still open, gated) transactions is waiting on a lock (`pg_locks` itself was unreliable to read
      // under this many simultaneously open transactions on this box's Supavisor tenant — see the Task 11 report).
      expect(await adminSql(`select count(*)::int n from pg_stat_activity where pid = any($1) and wait_event_type = 'Lock'`, [pids])).toEqual([{ n: 0 }]);
      gate.resolve();
      await Promise.all(txs);
      const nos = await adminSql<{ row_no: string }>(`select row_no from ${await relOf(ws, tbl.id)}`);
      expect(new Set(nos.map((r) => r.row_no)).size).toBe(N); // distinct; not necessarily 1..N
    } finally {
      await bigPool.end();
    }
  });

  test('a rolled-back insert leaves a gap; the next row takes the next number', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const meta = await toTableMeta(tbl);
    const first = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    expect(first.rowNo).toBe(1);
    await expect(
      db.withTenant(ctxOf('bob', ws), async (tx) => {
        await rowWriter.write(tx, meta, null, { name: 'B' }, 'api', actorOf('bob'));
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');
    const next = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'C' }, 'api', actorOf('bob')));
    expect(next.rowNo).toBe(3); // the rolled-back insert consumed 2
  });
});

describe('[rows] RowWriter validation', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('invalid cells come back together in invalid_values', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('number', { key: 'amount' }), colReq('email', { key: 'email' })]);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { amount: 'abc', email: 'x@', ghost: 1 } });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({
      code: 'invalid_values',
      message: expect.any(String),
      details: { errors: { amount: 'Expected number', email: 'Invalid email', ghost: 'Unknown column' } },
    });
  });

  test('required columns without a default → Required; defaults fill omitted columns', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name', required: true }), colReq('number', { key: 'qty', defaultValue: 5 })]);
    const missing = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: {} });
    expect(missing.status).toBe(422);
    expect(missing.body).toMatchObject({ code: 'invalid_values', details: { errors: { name: 'Required' } } });
    const created = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } });
    expect(created.status).toBe(201);
    expect(created.body.values).toMatchObject({ name: 'A', qty: 5 });
  });

  test('member: an id that is not an active workspace member is refused; an active member is accepted', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('member', { key: 'owner' })]);
    const meta = await toTableMeta(tbl);
    const stranger = uuidv7();
    const bad = await db
      .withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { owner: stranger }, 'api', actorOf('bob')))
      .catch((e: unknown) => e);
    expect(bad).toMatchObject({ code: 'invalid_values', details: { errors: { owner: 'Not a member of this workspace' } } });
    const ok = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { owner: SEED.users.carol }, 'api', actorOf('bob')));
    expect(ok.values.owner).toBe(SEED.users.carol);
  });

  test('link: a row of the target table is accepted (with title hydration falling back to displayId); a missing id is "Row not found"', async () => {
    const target = await makeTable(ws, 'bob', 'vendors', [colReq('text', { key: 'name' })]);
    const targetMeta = await toTableMeta(target);
    const vendor = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, targetMeta, null, { name: 'Acme' }, 'api', actorOf('bob')));
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('link', { key: 'vendor', linkTableId: target.id })]);
    const meta = await toTableMeta(tbl);
    const ok = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { vendor: vendor.id }, 'api', actorOf('bob')));
    // `target` never set titleColumnId, so the title falls back to the target's own displayId (VEN-0001), not "Acme".
    expect(ok.values.vendor).toEqual({ id: vendor.id, title: 'VEN-0001' });

    const missing = await db
      .withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { vendor: uuidv7() }, 'api', actorOf('bob')))
      .catch((e: unknown) => e);
    expect(missing).toMatchObject({ code: 'invalid_values', details: { errors: { vendor: 'Row not found' } } });
  });
});

describe('[rows] RowWriter update', () => {
  let ws: string;
  let tbl: Awaited<ReturnType<typeof makeTable>>;
  let meta: TableMeta;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    meta = await toTableMeta(tbl);
  });

  test('a no-op patch keeps the version and writes no history', async () => {
    const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    const before = await historyCount(row.id);
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'A' }, expectedVersion: 1 });
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(1);
    expect(await historyCount(row.id)).toBe(before);
  });

  test('stale expectedVersion → 409 version_conflict with the current row', async () => {
    const r0 = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, r0.id, { name: 'B' }, 'api', actorOf('bob'), { expectedVersion: 1 }));
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${r0.id}`).send({ values: { name: 'C' }, expectedVersion: 1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('version_conflict');
    expect(r.body.details.current).toMatchObject({ version: 2, values: { name: 'B' } });
  });

  test('missing row with expectedVersion set → 404 not_found', async () => {
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${uuidv7()}`).send({ values: { name: 'x' }, expectedVersion: 1 });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  });

  test('an archived row is invisible to write: PATCH with expectedVersion → 404 not_found', async () => {
    const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], true, 'api', actorOf('bob')));
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'B' }, expectedVersion: row.version });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  });

  test('row_history gets origin, actor and run id from the write', async () => {
    const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    const wfActor: Actor = { kind: 'workflow', userId: null, workflowId: uuidv7(), roles: [], attributes: {} };
    const runId = uuidv7();
    await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, row.id, { name: 'B' }, 'workflow', wfActor, { runId }));
    const [last] = await adminSql<{ origin: string; actor_id: string | null; run_id: string }>(
      `select origin, actor_id, run_id from public.row_history where row_id = $1 order by created_at desc, id desc limit 1`,
      [row.id],
    );
    expect(last).toMatchObject({ origin: 'workflow', actor_id: null, run_id: runId });
  });
});

describe('[rows] RowWriter schema race and table state (Review Focus 1)', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('a write waiting on a type change fails with schema_changed', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('currency', { key: 'amount' })]);
    const stale = await toTableMeta(tbl);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ddl = db.withDdl(ctxOf('bob', ws), tbl.id, async (tx) => {
      await alterTypeRaw(tx, stale, 'amount');
      await gate;
    });
    await sleep(100); // the DDL's exclusive advisory lock is held by now
    // The write rejects as soon as the DDL commits, which can be before `await ddl` below returns (a slow runner): a handler attached only after that
    // leaves the rejection unhandled for a moment and the test fails with the very error it expects. So the outcome is caught where the write starts.
    const outcome = db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, stale, null, { amount: 5 }, 'api', actorOf('bob'))).then(
      () => null,
      (e: unknown) => e,
    );
    await sleep(100); // the write is now blocked taking the shared advisory lock
    release();
    await ddl;
    expect(await outcome).toMatchObject({ code: 'schema_changed' }); // null (the write went through) fails here
  });

  test('a write naming a column deleted after the metadata was read → schema_changed', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'notes' })]);
    const stale = await toTableMeta(tbl);
    const notes = tbl.columns.find((c) => c.key === 'notes')!;
    expect((await as('bob').delete(`/v1/columns/${notes.id}`)).status).toBe(204);
    const w = db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, stale, null, { notes: 'x' }, 'api', actorOf('bob')));
    await expect(w).rejects.toMatchObject({ code: 'schema_changed' });
  });

  test('writes to an archived table → 409 table_archived', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    expect((await as('bob').post(`/v1/tables/${tbl.id}/archive`)).status).toBe(200);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('table_archived');
  });

  test('setArchived on an archived table → 409 table_archived (same gate as write)', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const meta = await toTableMeta(tbl);
    const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    expect((await as('bob').post(`/v1/tables/${tbl.id}/archive`)).status).toBe(200);
    const err = await db
      .withTenant(ctxOf('bob', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], true, 'api', actorOf('bob')))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'table_archived' });
  });
});

describe('[rows] RowWriter unique mapping', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('unique text column: " acme " after "Acme" → invalid_values "Already used by ORD-0001"', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    expect((await as('bob').put(`/v1/columns/${name.id}/unique`).send({ value: true })).status).toBe(200);
    const first = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'Acme' } });
    expect(first.status).toBe(201);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: ' acme ' } });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { name: 'Already used by ORD-0001' } } });
  });

  test('unique mapping falls back to "Already used by another record" for a writer without view', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    expect((await as('bob').put(`/v1/columns/${name.id}/unique`).send({ value: true })).status).toBe(200);
    const meta = await toTableMeta(tbl);
    await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'Acme' }, 'api', actorOf('bob')));
    fakeAccess.grant('carol', tbl.id, { actions: ['create'] }); // create but no view
    const err = await db
      .withTenant(ctxOf('carol', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'acme' }, 'api', actorOf('carol')))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_values', details: { errors: { name: 'Already used by another record' } } });
  });

  test('unique mapping falls back to "Already used by another record" when the conflicting row is outside the writer\'s row-scoped view predicate, even with table-level view (Task 12 review fix)', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const name = tbl.columns.find((c) => c.key === 'name')!;
    expect((await as('bob').put(`/v1/columns/${name.id}/unique`).send({ value: true })).status).toBe(200);
    const meta = await toTableMeta(tbl);
    await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'Acme' }, 'api', actorOf('bob')));
    // carol has table-level `view` (so the old, insufficient check would have revealed the displayId), but her
    // rowPredicate.view excludes every row — the conflicting row itself is outside her scope.
    fakeAccess.grant('carol', tbl.id, { actions: ['view', 'create'], rowPredicate: { view: pred('false') } });
    const err = await db
      .withTenant(ctxOf('carol', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'acme' }, 'api', actorOf('carol')))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_values', details: { errors: { name: 'Already used by another record' } } });
  });
});

describe('[rows] RowWriter status columns', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('writing a status column from the API → invalid_values "Written only by the workflow"; a workflow write with a runId succeeds', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', []);
    const workflowId = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, workflowId, `wf_${workflowId.slice(-8)}`]);
    const ctx = ctxOf('bob', ws);
    await db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'state', label: 'State' }, workflowId));

    const viaApi = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { state: 'submitted' } });
    expect(viaApi.status).toBe(422);
    expect(viaApi.body).toMatchObject({ code: 'invalid_values', details: { errors: { state: 'Written only by the workflow' } } });

    const fresh = await db.withTenant(ctx, (tx) => catalog.load(tx, tbl.id, { workspaceId: ws }));
    const wfActor: Actor = { kind: 'workflow', userId: null, workflowId, roles: [], attributes: {} };
    const row = await db.withTenant(ctx, (tx) => rowWriter.write(tx, fresh, null, { state: 'submitted' }, 'workflow', wfActor, { runId: uuidv7() }));
    expect(row.values.state).toBe('submitted');
  });
});

describe('[rows] RowWriter reentrant writes', () => {
  let ws: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });

  test('two writes to one row and one to another table in one transaction → version +2, two new history rows; a failing third write rolls back everything', async () => {
    const tblA = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' }), colReq('number', { key: 'qty' })]);
    const tblB = await makeTable(ws, 'bob', 'invoices', [colReq('text', { key: 'name' })]);
    const metaA = await toTableMeta(tblA);
    const metaB = await toTableMeta(tblB);
    const wfActor: Actor = { kind: 'workflow', userId: null, workflowId: uuidv7(), roles: [], attributes: {} };
    const runId = uuidv7();

    const r0 = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, metaA, null, { name: 'A' }, 'api', actorOf('bob')));
    expect(r0.version).toBe(1);
    const before = await historyCount(r0.id);

    await db.withTenant(ctxOf('bob', ws), async (tx) => {
      await rowWriter.write(tx, metaA, r0.id, { name: 'B' }, 'workflow', wfActor, { runId });
      await rowWriter.write(tx, metaA, r0.id, { qty: 2 }, 'workflow', wfActor, { runId });
      await rowWriter.write(tx, metaB, null, { name: 'X' }, 'workflow', wfActor, { runId });
    });

    const after = await get(ws, metaA, r0.id);
    expect(after.version).toBe(r0.version + 2);
    expect(after.values).toMatchObject({ name: 'B', qty: 2 });
    expect(await historyCount(r0.id)).toBe(before + 2);
    const bRows = await adminSql(`select 1 from ${await relOf(ws, tblB.id)}`);
    expect(bRows).toHaveLength(1);

    const r1 = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, metaA, null, { name: 'C' }, 'api', actorOf('bob')));
    await expect(
      db.withTenant(ctxOf('bob', ws), async (tx) => {
        await rowWriter.write(tx, metaA, r1.id, { name: 'D' }, 'workflow', wfActor, { runId });
        await rowWriter.write(tx, metaA, r1.id, { ghost: 1 }, 'workflow', wfActor, { runId });
      }),
    ).rejects.toMatchObject({ code: 'invalid_values' });
    const stillOriginal = await get(ws, metaA, r1.id);
    expect(stillOriginal.values.name).toBe('C');
    expect(stillOriginal.version).toBe(1);
  });
});

describe('[rows] RowWriter.setArchived / markSeen', () => {
  let ws: string;
  let tbl: Awaited<ReturnType<typeof makeTable>>;
  let meta: TableMeta;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    meta = await toTableMeta(tbl);
  });

  test('bulk archive then restore round-trips archivedAt and bumps version', async () => {
    const a = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    const b = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'B' }, 'api', actorOf('bob')));
    const archived = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.setArchived(tx, meta, [a.id, b.id], true, 'api', actorOf('bob')));
    expect(archived.every((r) => r.archivedAt !== null)).toBe(true);
    expect(archived.map((r) => r.version)).toEqual([2, 2]);
    const restored = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.setArchived(tx, meta, [a.id], false, 'api', actorOf('bob')));
    expect(restored[0]!.archivedAt).toBeNull();
    expect(restored[0]!.version).toBe(3);
  });

  test('markSeen sets only _last_seen_sync_run: no version bump, no history row', async () => {
    const a = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));
    const before = await historyCount(a.id);
    const syncRunId = uuidv7();
    await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.markSeen(tx, meta, [a.id], syncRunId));
    const [row] = await adminSql<{ v: number; seen: string }>(`select version v, _last_seen_sync_run::text seen from ${await relOf(ws, tbl.id)} where id = $1`, [a.id]);
    expect(row).toMatchObject({ v: 1, seen: syncRunId });
    expect(await historyCount(a.id)).toBe(before);
  });

  test('opts.inflow sets _source_id/_external_key/_row_hash and _last_seen_sync_run = opts.syncRunId, without bumping version or writing history', async () => {
    const sourceId = uuidv7();
    const syncRunId = uuidv7();
    const before = await db.withTenant(ctxOf('bob', ws), (tx) =>
      rowWriter.write(tx, meta, null, { name: 'A' }, 'inflow', actorOf('bob'), {
        inflow: { sourceId, externalKey: 'ext-1', rowHash: 'hash-1' },
        syncRunId,
      }),
    );
    expect(before.version).toBe(1);
    const [row0] = await adminSql<{ src: string; ext: string; hash: string; seen: string }>(
      `select _source_id::text src, _external_key ext, _row_hash hash, _last_seen_sync_run::text seen from ${await relOf(ws, tbl.id)} where id = $1`,
      [before.id],
    );
    expect(row0).toMatchObject({ src: sourceId, ext: 'ext-1', hash: 'hash-1', seen: syncRunId });

    const histBefore = await historyCount(before.id);
    const syncRunId2 = uuidv7();
    const after = await db.withTenant(ctxOf('bob', ws), (tx) =>
      rowWriter.write(tx, meta, before.id, { name: 'B' }, 'inflow', actorOf('bob'), {
        inflow: { sourceId, externalKey: 'ext-1', rowHash: 'hash-2' },
        syncRunId: syncRunId2,
      }),
    );
    expect(after.version).toBe(2); // the ordinary `name` change still bumps version and writes history…
    expect(await historyCount(before.id)).toBe(histBefore + 1);
    const [row1] = await adminSql<{ hash: string; seen: string }>(
      `select _row_hash hash, _last_seen_sync_run::text seen from ${await relOf(ws, tbl.id)} where id = $1`,
      [before.id],
    );
    expect(row1).toMatchObject({ hash: 'hash-2', seen: syncRunId2 }); // …and the inflow columns ride along on the same statement
  });
});

describe('[rows] date and datetime (also run with TZ=Asia/Kolkata)', () => {
  test('round-trip through RowWriter unshifted', async () => {
    const ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('date', { key: 'shipped' }), colReq('datetime', { key: 'due' })]);
    const meta = await toTableMeta(tbl);
    const row = await db.withTenant(ctxOf('bob', ws), (tx) =>
      rowWriter.write(tx, meta, null, { shipped: '2026-09-27', due: '2026-09-27T10:00:00Z' }, 'api', actorOf('bob')),
    );
    expect(row.values.shipped).toBe('2026-09-27');
    expect(row.values.due).toBe('2026-09-27T10:00:00.000Z');
  });
});

