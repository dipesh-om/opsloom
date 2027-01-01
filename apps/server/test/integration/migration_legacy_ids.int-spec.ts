import { uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { relOf } from '../support/physical';
import { JOBS_PORT } from '../../src/common/jobs/jobs.port';
import { runMaintenanceJobs } from '../support/jobs';
import { FakeRowAccess } from '../support/fake-access';
import { SEED } from '../support/tokens';
import { AccessService } from '../../src/modules/access/access.service';

// CE-M4 (docs/architecture/design/ce-m1-m2-import-mode.md section 6): legacy ids on migrated rows. Tags `[security]`, `[rows]`.

jest.setTimeout(60_000);

const fake = new FakeRowAccess();
let t: TestApp;
let db: DbService;
beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
});
afterEach(() => fake.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

let ws: string;
let tableId: string;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  tableId = (await makeTable(ws, 'alice', `leg_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
});

const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
type Item = { id: string; values: Record<string, unknown>; legacy?: { source: string; id: string }; createdAt?: string };

async function ready(): Promise<{ key: string; batchId: string }> {
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  expect(k.status).toBe(201);
  const key = (k.body as { key: string }).key;
  const b = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId, source: 'legacy-a' });
  expect(b.status).toBe(201);
  return { key, batchId: (b.body as { id: string }).id };
}
const put = (key: string, batchId: string, rows: Item[]) => http().post(`${base()}/batches/${batchId}/rows`).set(bearer(key)).send({ rows });
const reasonOf = (b: { details?: { reason?: string }; error?: { details?: { reason?: string } } }) => b.details?.reason ?? b.error?.details?.reason;
const legacyRows = async () =>
  adminSql<{ legacy_source: string; legacy_id: string; row_id: string }>(`select legacy_source, legacy_id, row_id from public.migration_legacy_ids where workspace_id = $1 order by legacy_id`, [ws]);
const rowCount = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int n from ${await relOf(adminSql, tableId)}`))[0]!.n;

describe('[rows] legacy ids', () => {
  test('a legacy id is recorded with the row, and a re-run changes nothing', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const item: Item = { id, values: { name: 'a' }, legacy: { source: 'old-erp', id: 'REQ-1' } };
    const r1 = await put(key, batchId, [item]);
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ inserted: 1, updated: 0, unchanged: 0 });
    expect(await legacyRows()).toEqual([{ legacy_source: 'old-erp', legacy_id: 'REQ-1', row_id: id }]);
    const r2 = await put(key, batchId, [item]);
    expect(r2.body).toEqual({ inserted: 0, updated: 0, unchanged: 1 });
    expect(await legacyRows()).toHaveLength(1);
  });

  test('the same legacy id for another row is refused and the whole call writes nothing', async () => {
    const { key, batchId } = await ready();
    await put(key, batchId, [{ id: uuidv7(), values: { name: 'a' }, legacy: { source: 'old-erp', id: 'REQ-1' } }]);
    const before = await rowCount();
    const r = await put(key, batchId, [
      { id: uuidv7(), values: { name: 'fine' } },
      { id: uuidv7(), values: { name: 'b' }, legacy: { source: 'old-erp', id: 'REQ-1' } },
    ]);
    expect(r.status).toBe(409);
    expect(reasonOf(r.body)).toBe('legacy_id_conflict');
    expect(await rowCount()).toBe(before);
    expect(await legacyRows()).toHaveLength(1);
  });

  test('a row that already has another legacy id keeps it (no re-labelling)', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    await put(key, batchId, [{ id, values: { name: 'a' }, legacy: { source: 'old-erp', id: 'REQ-1' } }]);
    const r = await put(key, batchId, [{ id, values: { name: 'a2' }, legacy: { source: 'old-erp', id: 'REQ-2' } }]);
    expect(r.status).toBe(409);
    expect(reasonOf(r.body)).toBe('legacy_id_conflict');
    expect((await legacyRows()).map((x) => x.legacy_id)).toEqual(['REQ-1']);
  });

  test('a legacy id is unique per source and per table, not globally', async () => {
    const { key, batchId } = await ready();
    const other = (await makeTable(ws, 'alice', `leg2_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    const b2 = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId: other, source: 'legacy-a' });
    expect(b2.status).toBe(201);
    expect((await put(key, batchId, [{ id: uuidv7(), values: {}, legacy: { source: 'old-erp', id: 'X' } }, { id: uuidv7(), values: {}, legacy: { source: 'old-crm', id: 'X' } }])).status).toBe(200);
    expect((await put(key, (b2.body as { id: string }).id, [{ id: uuidv7(), values: {}, legacy: { source: 'old-erp', id: 'X' } }])).status).toBe(200);
    expect(await legacyRows()).toHaveLength(3);
  });

  test('the same legacy id twice in one request is refused', async () => {
    const { key, batchId } = await ready();
    const legacy = { source: 'old-erp', id: 'REQ-1' };
    const r = await put(key, batchId, [{ id: uuidv7(), values: {}, legacy }, { id: uuidv7(), values: {}, legacy }]);
    expect(r.status).toBe(409);
    expect(await rowCount()).toBe(0);
  });

  test('legacy fields are bounded and strict', async () => {
    const { key, batchId } = await ready();
    for (const legacy of [{ source: '', id: 'a' }, { source: 'a', id: '' }, { source: 'a', id: 'x'.repeat(201) }, { source: 'a', id: 'b', extra: 1 }, { source: 'a\u0000b', id: 'c' }, { source: 'a', id: 'c\u0000' }]) {
      expect((await put(key, batchId, [{ id: uuidv7(), values: {}, legacy: legacy as never }])).status).toBe(422);
    }
    expect(await rowCount()).toBe(0);
  });

  test('[security] a normal row write cannot set a legacy id, and the mapping is hidden from other workspaces', async () => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x' }, legacy: { source: 'a', id: 'b' } });
    expect(r.status).toBe(422);
    expect(await legacyRows()).toHaveLength(0);
    expect(await rowCount()).toBe(0);
    const { key, batchId } = await ready();
    await put(key, batchId, [{ id: uuidv7(), values: {}, legacy: { source: 'old-erp', id: 'REQ-1' } }]);
    const other = (await makeWorkspace('zed')).id;
    const seen = await db.withTenant({ workspaceId: other, actor: { kind: 'user', userId: SEED.users.zed, roles: [], attributes: {} }, requestId: 'rls' }, async (tx) =>
      tx.selectFrom('migration_legacy_ids').selectAll().execute(),
    );
    expect(seen).toHaveLength(0);
  });

  test('purging the table removes its mappings (and only its mappings)', async () => {
    const { key, batchId } = await ready();
    const other = (await makeTable(ws, 'alice', `leg3_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    const b2 = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId: other, source: 'legacy-a' });
    await put(key, batchId, [{ id: uuidv7(), values: {}, legacy: { source: 'old-erp', id: 'GONE' } }]);
    await put(key, (b2.body as { id: string }).id, [{ id: uuidv7(), values: {}, legacy: { source: 'old-erp', id: 'KEPT' } }]);
    expect((await as('alice').post(`/v1/tables/${tableId}/archive`).send()).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/tables/${tableId}/purge`).send()).status).toBe(204);
    expect((await legacyRows()).map((x) => x.legacy_id)).toEqual(['KEPT']);
  });
});

describe('[rows] legacy ids of purged rows', () => {
  const claimed = async (): Promise<string[]> => (await legacyRows()).map((x) => x.legacy_id);

  test('a purged row frees its legacy id: the same legacy id can be imported again under a new row id; other rows keep theirs', async () => {
    const { key, batchId } = await ready();
    const [gone, kept] = [uuidv7(), uuidv7()];
    await put(key, batchId, [
      { id: gone, values: { name: 'a' }, legacy: { source: 'old-erp', id: 'REQ-1' } },
      { id: kept, values: { name: 'b' }, legacy: { source: 'old-erp', id: 'REQ-2' } },
    ]);
    await db.withTenant({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'purge' }, (tx) =>
      t.app.get(JOBS_PORT).enqueue(tx, { workspaceId: ws, kind: 'purge_rows', jobId: uuidv7(), idempotencyKey: `purge:${uuidv7()}`, depth: 0, rootRunId: null, payload: { tableId, rowIds: [gone] } }),
    );
    await runMaintenanceJobs(t);
    expect(await claimed()).toEqual(['REQ-2']);
    const fresh = uuidv7();
    expect((await put(key, batchId, [{ id: fresh, values: { name: 'c' }, legacy: { source: 'old-erp', id: 'REQ-1' } }])).status).toBe(200);
    expect((await legacyRows()).map((x) => [x.legacy_id, x.row_id])).toEqual([['REQ-1', fresh], ['REQ-2', kept]]);
  });
});

describe('[rows] createdAt on imported rows (CE-M4b)', () => {
  const created = async (id: string) => (await adminSql<{ c: Date; u: Date }>(`select created_at c, updated_at u from ${await relOf(adminSql, tableId)} where id = $1`, [id]))[0]!;

  test('a row is created with the old system\'s date; updated_at and history keep real time', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const r = await put(key, batchId, [{ id, values: { name: 'old' }, createdAt: '2019-03-04T05:06:07.000Z' } as Item]);
    expect(r.status).toBe(200);
    const row = await created(id);
    expect(row.c.toISOString()).toBe('2019-03-04T05:06:07.000Z');
    expect(Date.now() - row.u.getTime()).toBeLessThan(120_000);
    const h = await adminSql<{ at: Date }>(`select created_at at from public.row_history where workspace_id = $1 and row_id = $2`, [ws, id]);
    expect(Date.now() - h[0]!.at.getTime()).toBeLessThan(120_000);
  });

  test('a re-run with the same date is unchanged; a different date is refused and nothing moves', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const item = { id, values: { name: 'old' }, createdAt: '2019-03-04T05:06:07.000Z' } as Item;
    await put(key, batchId, [item]);
    expect((await put(key, batchId, [item])).body).toEqual({ inserted: 0, updated: 0, unchanged: 1 });
    const r = await put(key, batchId, [{ ...item, createdAt: '2020-01-01T00:00:00.000Z' } as Item]);
    expect(r.status).toBe(409);
    expect(reasonOf(r.body)).toBe('created_at_immutable');
    expect((await created(id)).c.toISOString()).toBe('2019-03-04T05:06:07.000Z');
  });

  test('a future date, a pre-1970 date and a non-date refuse the whole call', async () => {
    const { key, batchId } = await ready();
    const before = await rowCount();
    for (const createdAt of [new Date(Date.now() + 86_400_000).toISOString(), '1969-12-31T23:59:59.000Z']) {
      const r = await put(key, batchId, [{ id: uuidv7(), values: { name: 'fine' } }, { id: uuidv7(), values: { name: 'x' }, createdAt } as Item]);
      expect(r.status).toBe(422);
    }
    expect((await put(key, batchId, [{ id: uuidv7(), values: { name: 'x' }, createdAt: 'yesterday' } as Item])).status).toBe(422);
    expect(await rowCount()).toBe(before);
  });

  test('rows without createdAt keep the transaction time', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    await put(key, batchId, [{ id, values: { name: 'now' } }]);
    expect(Date.now() - (await created(id)).c.getTime()).toBeLessThan(120_000);
  });
});

describe('[rows] legacy ids: follow-ups (M4 LOW)', () => {
  const batchAudits = async (): Promise<Array<{ legacyIds: number }>> =>
    (await adminSql<{ data: { legacyIds: number } }>(`select data from public.audit_log where workspace_id = $1 and action = 'migration.batch.rows' order by created_at, id`, [ws])).map((r) => r.data);

  test('the audit legacyIds counts new claims only: a re-run of the same rows records 0', async () => {
    const { key, batchId } = await ready();
    const rows = [1, 2, 3].map((n) => ({ id: uuidv7(), values: { name: `r${n}` }, legacy: { source: 'old-erp', id: `REQ-${n}` } }));
    expect((await put(key, batchId, rows)).status).toBe(200);
    expect((await put(key, batchId, rows)).status).toBe(200);
    expect((await batchAudits()).map((d) => d.legacyIds)).toEqual([3, 0]);
  });

  test('two requests claiming the same legacy ids in opposite order never deadlock: one wins, the other is a 409', async () => {
    const { key, batchId } = await ready();
    // a second batch of the same table: requests on one batch are serialized by the batch lock, two batches are not
    const b2 = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: `b-${uuidv7()}`, kind: 'rows', tableId, source: 'legacy-a' });
    expect(b2.status).toBe(201);
    const batch2 = (b2.body as { id: string }).id;
    for (let round = 0; round < 6; round++) {
      const ids = Array.from({ length: 12 }, (_, n) => `R${round}-${String(n).padStart(2, '0')}`);
      const mk = (order: string[]): Item[] => order.map((id) => ({ id: uuidv7(), values: {}, legacy: { source: 'old-erp', id } }));
      const [a, b] = await Promise.all([put(key, batchId, mk(ids)), put(key, batch2, mk([...ids].reverse()))]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(reasonOf((a.status === 409 ? a : b).body)).toBe('legacy_id_conflict');
    }
  });

  test('exact bytes: case, surrounding spaces and a composed vs decomposed character are different legacy ids', async () => {
    const { key, batchId } = await ready();
    const ids = ['Req-1', 'req-1', ' req-1', 'req-1 ', 'é', 'é'];
    const r = await put(key, batchId, ids.map((id) => ({ id: uuidv7(), values: {}, legacy: { source: 'old-erp', id } })));
    expect(r.status).toBe(200);
    expect(await legacyRows()).toHaveLength(ids.length);
  });
});

describe('[rows] [security] GET /v1/tables/:id/rows/by-legacy-id', () => {
  const lookup = (user: 'alice' | 'bob' | 'zed', table: string, source: string, id: string) =>
    as(user).get(`/v1/tables/${table}/rows/by-legacy-id`).query({ source, id });

  test('finds the row an old row became; an unknown pair, another table and another source are 404', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    await put(key, batchId, [{ id, values: { name: 'found' }, legacy: { source: 'old-erp', id: 'REQ-9' } }]);
    const hit = await lookup('alice', tableId, 'old-erp', 'REQ-9');
    expect(hit.status).toBe(200);
    expect((hit.body as { row: { id: string } }).row?.id ?? (hit.body as { id: string }).id).toBe(id);
    expect((await lookup('alice', tableId, 'old-erp', 'REQ-10')).status).toBe(404);
    expect((await lookup('alice', tableId, 'old-erp', 'req-9')).status).toBe(404); // exact bytes
    expect((await lookup('alice', tableId, 'old-crm', 'REQ-9')).status).toBe(404);
    const other = (await makeTable(ws, 'alice', `leg4_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    expect((await lookup('alice', other, 'old-erp', 'REQ-9')).status).toBe(404);
  });

  test('a user who cannot read the table gets the same answer as for an unknown id, and a malformed query is 422', async () => {
    const { key, batchId } = await ready();
    await put(key, batchId, [{ id: uuidv7(), values: { name: 'x' }, legacy: { source: 'old-erp', id: 'REQ-9' } }]);
    const outsider = await lookup('zed', tableId, 'old-erp', 'REQ-9');
    const unknown = await lookup('zed', tableId, 'old-erp', 'REQ-404');
    expect(outsider.status).toBe(unknown.status);
    expect(outsider.body).toEqual(unknown.body);
    expect((await as('alice').get(`/v1/tables/${tableId}/rows/by-legacy-id`).query({ source: 'old-erp' })).status).toBe(422);
  });
});

describe('[rows] [security] by-legacy-id hides what the reader cannot see', () => {
  const lookup = (user: string, id: string) => as(user as 'alice').get(`/v1/tables/${tableId}/rows/by-legacy-id`).query({ source: 'old-erp', id });

  test('a member without view and a row outside the view scope both answer exactly like an unknown id', async () => {
    const { key, batchId } = await ready();
    const rowId = uuidv7();
    await put(key, batchId, [{ id: rowId, values: { name: 'secret' }, legacy: { source: 'old-erp', id: 'REQ-1' } }]);
    const unknown = await lookup('bob', 'REQ-404');
    expect(unknown.status).toBe(404);
    fake.grant('bob', tableId, { actions: [] });
    const noView = await lookup('bob', 'REQ-1');
    expect(noView.status).toBe(404);
    expect(noView.body).toEqual(unknown.body);
    fake.grant('bob', tableId, { actions: ['view'], rowPredicate: { view: { sql: '"r"."id" <> $1', params: [rowId] } } });
    const hidden = await lookup('bob', 'REQ-1');
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(unknown.body);
    fake.grant('bob', tableId, { actions: ['view'], rowPredicate: { view: null } });
    expect((await lookup('bob', 'REQ-1')).status).toBe(200);
  });

  test('a table of another workspace and an archived row', async () => {
    const { key, batchId } = await ready();
    const rowId = uuidv7();
    await put(key, batchId, [{ id: rowId, values: { name: 'a' }, legacy: { source: 'old-erp', id: 'REQ-2' } }]);
    const foreign = (await makeWorkspace('zed', {})).id;
    const foreignTable = (await makeTable(foreign, 'zed', `leg_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    const unknown = await as('alice').get(`/v1/tables/${foreignTable}/rows/by-legacy-id`).query({ source: 'old-erp', id: 'REQ-2' });
    expect(unknown.status).toBe(404);
    const archive = await as('alice').post(`/v1/tables/${tableId}/rows/${rowId}/archive`).send();
    expect(archive.status).toBeLessThan(300);
    const after = await lookup('alice', 'REQ-2');
    expect(after.status).toBe(200); // an archived row keeps its claim and stays readable like GET .../rows/:rowId
    expect((await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`)).status).toBe(200);
  });
});

describe('[rows] legacy ids of archived rows', () => {
  const claimed = async (): Promise<string[]> => (await legacyRows()).map((x) => x.legacy_id);

  test('an archived row keeps its legacy id: importing the same legacy id under another row id is refused', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    await put(key, batchId, [{ id, values: { name: 'a' }, legacy: { source: 'old-erp', id: 'REQ-1' } }]);
    expect((await as('alice').post(`/v1/tables/${tableId}/rows/${id}/archive`).send()).status).toBeLessThan(300);
    expect(await claimed()).toEqual(['REQ-1']);
    const again = await put(key, batchId, [{ id: uuidv7(), values: { name: 'b' }, legacy: { source: 'old-erp', id: 'REQ-1' } }]);
    expect(again.status).toBe(409);
    expect(reasonOf(again.body)).toBe('legacy_id_conflict');
    expect(await claimed()).toEqual(['REQ-1']);
  });
});
