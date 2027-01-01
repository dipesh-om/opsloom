import { type RowDTO, type TableDTO, uuidv7 } from '@wb/types';
import { PlatformError } from '../../src/common/errors';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { RetryLaterError } from '../../src/modules/jobs/retry-later.error';
import { AccessService } from '../../src/modules/access/access.service';
import { ROW_CREATE_HOOK, type RowCreateHook } from '../../src/modules/rows/ports';

import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';
import { relOf as storedRelOf } from '../support/physical';

// Task 15e (Rev 7 H6, Rev 7b F4): Idempotency-Key on POST /v1/tables/:id/rows and PATCH /v1/tables/:id/rows.

jest.setTimeout(60_000);

let t: TestApp;
const fake = new FakeRowAccess();
// ROW_CREATE_HOOK: bound once at app boot, reassigned per test.
let hookImpl: RowCreateHook = async () => {};
const hookProvider: RowCreateHook = (...args) => hookImpl(...args);
let capacityImpl: JobsService['assertCapacity'] = async () => {};

beforeAll(async () => {
  t = await createTestApp({ providers: [
      fake.provider(),
      { provide: ROW_CREATE_HOOK, useValue: hookProvider },
    ], });
  jest.spyOn(t.app.get(JobsService), 'assertCapacity').mockImplementation((...a) => capacityImpl(...a));
  fake.delegateTo(t.app.get(AccessService));
});
afterEach(() => {
  fake.reset();
  hookImpl = async () => {};
  capacityImpl = async () => {};
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let ws: string;
let tbl: TableDTO;
let tbl2: TableDTO;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  tbl = await makeTable(ws, 'bob', 'idem_a', [colReq('text', { key: 'name' }), colReq('number', { key: 'qty' })]);
  tbl2 = await makeTable(ws, 'bob', 'idem_b', [colReq('text', { key: 'name' }), colReq('number', { key: 'qty' })]);
});

const postRowTo = (table: TableDTO, values: Record<string, unknown>, headers: Record<string, string> = {}, user: SeedUser = 'carol') =>
  as(user).post(`/v1/tables/${table.id}/rows`).set(headers).send({ values });
const postRow = (values: Record<string, unknown>, headers: Record<string, string> = {}, user: SeedUser = 'carol') =>
  postRowTo(tbl, values, headers, user);
const patchBulk = (ids: string[], values: Record<string, unknown>, headers: Record<string, string> = {}) =>
  as('carol').patch(`/v1/tables/${tbl.id}/rows`).set(headers).send({ rowIds: ids, values });

const relOf = (table: TableDTO): Promise<string> => storedRelOf(adminSql, table.id);
const rowCount = async (table: TableDTO): Promise<number> =>
  (await adminSql<{ n: number }>(`select count(*)::int n from ${await relOf(table)}`))[0]?.n ?? 0;
const historyCount = async (rowId: string): Promise<number> =>
  (await adminSql<{ n: number }>(`select count(*)::int n from public.row_history where row_id = $1`, [rowId]))[0]?.n ?? 0;
const idemRows = async (key: string): Promise<{ actor_id: string; status: string }[]> =>
  adminSql(`select actor_id, status from public.request_idempotency where workspace_id = $1 and key = $2`, [ws, key]);

describe('[rows] Idempotency-Key (Rev 7 H6)', () => {
  test('a replayed create returns the stored response and writes once', async () => {
    const k = uuidv7();
    const a = await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    const b = await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body).toEqual(a.body);
    expect(a.headers['idempotent-replayed']).toBeUndefined();
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(await rowCount(tbl)).toBe(1);
    expect(await historyCount((a.body as RowDTO).id)).toBe(1);
  });

  test('same key, different body → 422 idempotency_mismatch', async () => {
    const k = uuidv7();
    await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    const b = await postRow({ name: 'B' }, { 'Idempotency-Key': k });
    expect(b.status).toBe(422);
    expect(b.body.code).toBe('idempotency_mismatch');
    expect(await rowCount(tbl)).toBe(1);
  });

  test('a concurrent repeat → 409 idempotency_in_progress', async () => {
    const k = uuidv7();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inHook = new Promise<void>((r) => (entered = r));
    let calls = 0;
    hookImpl = async () => {
      if (calls++ > 0) return; // only the first request is held open
      entered();
      await gate;
    };
    const first = postRow({ name: 'A' }, { 'Idempotency-Key': k }).then((r) => r);
    let second: Awaited<ReturnType<typeof postRow>>;
    try {
      await Promise.race([inHook, first]); // first settling without reaching the hook fails below instead of hanging
      second = await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    } finally {
      release(); // never leave the first request's transaction open, even when an assertion above fails
    }
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('idempotency_in_progress');
    const a = await first;
    expect(a.status).toBe(201);
    expect(await rowCount(tbl)).toBe(1);
    // once the first has committed a repeat replays
    const third = await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    expect(third.headers['idempotent-replayed']).toBe('true');
    expect(third.body).toEqual(a.body);
  });

  test('a replayed bulk patch returns the same BulkResult and bumps versions once', async () => {
    const r1 = (await postRow({ name: 'one', qty: 1 })).body as RowDTO;
    const r2 = (await postRow({ name: 'two', qty: 2 })).body as RowDTO;
    const k = uuidv7();
    const a = await patchBulk([r1.id, r2.id], { qty: 9 }, { 'Idempotency-Key': k });
    const b = await patchBulk([r1.id, r2.id], { qty: 9 }, { 'Idempotency-Key': k });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(a.body.updated.sort()).toEqual([r1.id, r2.id].sort());
    expect(b.headers['idempotent-replayed']).toBe('true');
    const rows = await adminSql<{ id: string; version: number }>(
      `select id, version from ${await relOf(tbl)} where id = any($1::uuid[])`,
      [[r1.id, r2.id]],
    );
    for (const r of rows) expect(Number(r.version)).toBe(Number((r.id === r1.id ? r1 : r2).version) + 1);
    expect(await historyCount(r1.id)).toBe(2);
  });

  test('a failed request stores nothing: the same key with a corrected body succeeds', async () => {
    const k = uuidv7();
    const bad = await postRow({ qty: 'not a number' }, { 'Idempotency-Key': k });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_values');
    expect(await idemRows(k)).toEqual([]);
    const ok = await postRow({ name: 'A', qty: 3 }, { 'Idempotency-Key': k });
    expect(ok.status).toBe(201);
    expect(ok.headers['idempotent-replayed']).toBeUndefined();
    expect(await rowCount(tbl)).toBe(1);
  });

  test('without the header two creates make two rows', async () => {
    await postRow({ name: 'A' });
    await postRow({ name: 'A' });
    expect(await rowCount(tbl)).toBe(2);
  });

  test('(Rev 7b F4) the same key on another table → 422 idempotency_mismatch (concrete path), no row written', async () => {
    const k = uuidv7();
    await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    const r = await postRowTo(tbl2, { name: 'A' }, { 'Idempotency-Key': k });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('idempotency_mismatch');
    expect(await rowCount(tbl2)).toBe(0);
  });

  test('(Rev 7b F4) another user with the same key gets no replay: a second row', async () => {
    const k = uuidv7();
    const a = await postRow({ name: 'A' }, { 'Idempotency-Key': k }, 'carol');
    const b = await postRow({ name: 'A' }, { 'Idempotency-Key': k }, 'bob');
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect((b.body as RowDTO).id).not.toBe((a.body as RowDTO).id);
    expect(await rowCount(tbl)).toBe(2);
    expect((await idemRows(k)).map((r) => r.actor_id).sort()).toEqual([SEED.users.bob, SEED.users.carol].sort());
  });

  test('(Rev 7b F4) the idempotency row commits in the write transaction', async () => {
    const k = uuidv7();
    hookImpl = async () => {
      throw new PlatformError('checks_failed', 'refused');
    };
    const r = await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(await idemRows(k)).toEqual([]);
    expect(await rowCount(tbl)).toBe(0);
    // and a committed one leaves a done row
    hookImpl = async () => {};
    const ok = await postRow({ name: 'A' }, { 'Idempotency-Key': k });
    expect(ok.status).toBe(201);
    expect((await idemRows(k)).map((x) => x.status)).toEqual(['done']);
  });

  test('a bulk patch refused by backpressure (503) stores nothing: the retry with the same key runs', async () => {
    const r1 = (await postRow({ name: 'one', qty: 1 })).body as RowDTO;
    const wf = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
    await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_updated', $4, true)`, [
      ws,
      uuidv7(),
      wf,
      tbl.id,
    ]);
    capacityImpl = async () => {
      throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
    };
    const k = uuidv7();
    const paused = await patchBulk([r1.id], { qty: 9 }, { 'Idempotency-Key': k });
    expect(paused.status).toBe(503);
    expect(paused.body.code).toBe('queue_backpressure');
    expect(await idemRows(k)).toEqual([]);
    capacityImpl = async () => {};
    const ok = await patchBulk([r1.id], { qty: 9 }, { 'Idempotency-Key': k });
    expect(ok.status).toBe(200);
    expect(ok.headers['idempotent-replayed']).toBeUndefined();
    expect(ok.body.updated).toEqual([r1.id]);
    expect((await idemRows(k)).map((x) => x.status)).toEqual(['done']);
  });

  test('an invalid Idempotency-Key is a 400', async () => {
    const r = await postRow({ name: 'A' }, { 'Idempotency-Key': 'short' });
    expect(r.status).toBe(400);
    expect(await rowCount(tbl)).toBe(0);
  });
});
