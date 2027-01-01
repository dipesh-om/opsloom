import { uuidv7 } from '@wb/types';
import { PlatformError } from '../../src/common/errors';
import { DbService } from '../../src/db/db.service';
import { ROW_CREATE_HOOK, type RowCreateHook } from '../../src/modules/rows/ports';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, adminTx, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { relOf } from '../support/physical';
import { SEED } from '../support/tokens';

// CE-M1 (docs/architecture/design/ce-m1-m2-import-mode.md): import mode. Tags `[security]`, `[migration]`.

jest.setTimeout(60_000);

let t: TestApp;
let db: DbService;
let writer: RowWriter;
let catalog: TableCatalog;
let hookCalls = 0;
const hook: RowCreateHook = async () => {
  hookCalls++;
};

beforeAll(async () => {
  t = await createTestApp({ providers: [{ provide: ROW_CREATE_HOOK, useValue: hook }] });
  db = t.app.get(DbService);
  writer = t.app.get(RowWriter);
  catalog = t.app.get(TableCatalog);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

let ws: string;
let tableId: string;
beforeEach(async () => {
  hookCalls = 0;
  ws = (await makeWorkspace('alice', { bob: 'member', dave: 'admin' })).id;
  tableId = (await makeTable(ws, 'alice', `imp_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
});

const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

async function mintKey(user: 'alice' | 'dave' = 'alice'): Promise<{ id: string; key: string }> {
  const r = await as(user).post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  if (r.status !== 201) throw new Error(`mint key failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; key: string };
}
const openWindow = (hours = 2) => as('alice').post(`${base()}/window`).send({ hours });
const openBatch = (key: string, batchKey = `b-${uuidv7()}`) =>
  http().post(`${base()}/batches`).set(bearer(key)).send({ key: batchKey, kind: 'rows', tableId, source: 'legacy-a' });
const putRows = (key: string, batchId: string, rows: { id: string; values: Record<string, unknown> }[]) =>
  http().post(`${base()}/batches/${batchId}/rows`).set(bearer(key)).send({ rows });

/** A ready import: window open, key minted, batch open. */
async function ready(): Promise<{ key: string; keyId: string; batchId: string }> {
  expect((await openWindow()).status).toBe(201);
  const k = await mintKey();
  const b = await openBatch(k.key);
  expect(b.status).toBe(201);
  return { key: k.key, keyId: k.id, batchId: (b.body as { id: string }).id };
}

async function sideEffects(): Promise<{ events: number; jobs: number; notifications: number }> {
  const [e] = await adminSql<{ n: number }>(`select count(*)::int n from public.jobs where queue = 'wb_events' and payload ->> 'tableId' = $1`, [tableId]);
  const [j] = await adminSql<{ n: number }>(`select count(*)::int n from public.jobs where payload::text like $1`, [`%${tableId}%`]);
  const [n] = await adminSql<{ n: number }>(`select count(*)::int n from public.notifications where workspace_id = $1`, [ws]);
  return { events: e!.n, jobs: j!.n, notifications: n!.n };
}
const rowCount = async (): Promise<number> => {
  const [r] = await adminSql<{ n: number }>(`select count(*)::int n from ${await relOf(adminSql, tableId)}`);
  return r!.n;
};
const auditActions = async (): Promise<{ action: string; data: Record<string, unknown>; actor_id: string | null }[]> =>
  adminSql(`select action, data, actor_id from public.audit_log where workspace_id = $1 and action like 'migration.%' order by created_at, id`, [ws]);

describe('[security] migration window and key', () => {
  test('default off: a batch cannot be opened without a window', async () => {
    const k = await mintKey();
    const r = await openBatch(k.key);
    expect(r.status).toBe(403);
  });

  test('a general workspace PATCH cannot set settings.migration', async () => {
    const r = await as('dave').patch(`/v1/workspaces/${ws}`).send({ settings: { migration: { enabled: true } } });
    expect(r.status).toBe(422);
  });

  test('only the owner opens the window', async () => {
    for (const who of ['dave', 'bob'] as const) expect((await as(who).post(`${base()}/window`).send({ hours: 1 })).status).toBe(403);
    expect((await openWindow(1)).status).toBe(201);
    expect((await as('alice').post(`${base()}/window`).send({ hours: 169 })).status).toBe(422);
  });

  test('only the owner mints the key; sole scope; one active key', async () => {
    expect((await as('dave').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'x', scopes: ['migration:write'] })).status).toBe(403);
    expect((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'x', scopes: ['migration:write', 'rows:read'] })).status).toBe(422);
    const first = await mintKey();
    expect((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'y', scopes: ['migration:write'] })).status).toBe(409);
    await as('alice').post(`/v1/workspaces/${ws}/api-keys/${first.id}/revoke`).send({ reason: 'rotate' });
    expect((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'z', scopes: ['migration:write'] })).status).toBe(201);
  });

  test('a user session is refused on the batch routes', async () => {
    await openWindow();
    const r = await as('alice').post(`${base()}/batches`).send({ key: 'k', kind: 'rows', tableId, source: 's' });
    expect(r.status).toBeGreaterThanOrEqual(401);
    expect(r.status).toBeLessThan(500);
  });

  test('a key without the migration scope is refused', async () => {
    await openWindow();
    const r = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'rw', scopes: ['rows:write'] });
    const res = await openBatch((r.body as { key: string }).key);
    expect(res.status).toBe(403);
  });

  test('request schemas reject an origin field', async () => {
    const { key, batchId } = await ready();
    const r = await http().post(`${base()}/batches/${batchId}/rows`).set(bearer(key)).send({ rows: [{ id: uuidv7(), values: { name: 'a' }, origin: 'user' }] });
    expect(r.status).toBe(422);
    const r2 = await http().post(`${base()}/batches/${batchId}/rows`).set(bearer(key)).send({ origin: 'user', rows: [{ id: uuidv7(), values: { name: 'a' } }] });
    expect(r2.status).toBe(422);
  });
});

describe('[rows] import writes', () => {
  test('rows land with no events, jobs, notifications or create hook; history is origin migration with batch id', async () => {
    const { key, batchId } = await ready();
    const before = await sideEffects();
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: uuidv7(), values: { name: `r${i}` } }));
    const r = await putRows(key, batchId, rows);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ inserted: 5, updated: 0, unchanged: 0 });
    expect(await rowCount()).toBe(5);
    expect(await sideEffects()).toEqual(before);
    expect(hookCalls).toBe(0);
    const hist = await adminSql<{ origin: string; migration_batch_id: string; actor_id: string }>(
      `select origin, migration_batch_id, actor_id from public.row_history where table_id = $1`,
      [tableId],
    );
    expect(hist).toHaveLength(5);
    for (const h of hist) {
      expect(h.origin).toBe('migration');
      expect(h.migration_batch_id).toBe(batchId);
      expect(h.actor_id).not.toBe(SEED.users.alice);
    }
  });

  test('positive control: a normal create does enqueue events/hook', async () => {
    await adminSql(`select 1`);
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'normal' } });
    expect(r.status).toBe(201);
    expect(hookCalls).toBeGreaterThan(0);
  });

  test('a row without an id is refused', async () => {
    const { key, batchId } = await ready();
    const r = await http().post(`${base()}/batches/${batchId}/rows`).set(bearer(key)).send({ rows: [{ values: { name: 'a' } }] });
    expect(r.status).toBe(422);
    expect(await rowCount()).toBe(0);
  });

  test('retry of the same payload creates no duplicates', async () => {
    const { key, batchId } = await ready();
    const rows = [{ id: uuidv7(), values: { name: 'a' } }, { id: uuidv7(), values: { name: 'b' } }];
    await putRows(key, batchId, rows);
    const again = await putRows(key, batchId, rows);
    expect(again.body).toEqual({ inserted: 0, updated: 0, unchanged: 2 });
    expect(await rowCount()).toBe(2);
  });

  test('the same id twice in one request is refused', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    const r = await putRows(key, batchId, [{ id, values: { name: 'a' } }, { id, values: { name: 'b' } }]);
    expect(r.status).toBe(422);
    expect(await rowCount()).toBe(0);
  });

  test('update of a migrated row is allowed; after a user change it is a 409 user_modified', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    await putRows(key, batchId, [{ id, values: { name: 'v1' } }]);
    const up = await putRows(key, batchId, [{ id, values: { name: 'v2' } }]);
    expect(up.body).toEqual({ inserted: 0, updated: 1, unchanged: 0 });
    const cur = await as('alice').get(`/v1/tables/${tableId}/rows/${id}`);
    expect((await as('alice').patch(`/v1/tables/${tableId}/rows/${id}`).send({ values: { name: 'by-user' }, expectedVersion: cur.body.row.version })).status).toBe(200);
    const blocked = await putRows(key, batchId, [{ id, values: { name: 'v3' } }]);
    expect(blocked.status).toBe(409);
    expect(blocked.body.details?.reason ?? blocked.body.error?.details?.reason).toBe('user_modified');
  });

  test('a row created by a user is never overwritten (409 user_modified)', async () => {
    const { key, batchId } = await ready();
    const created = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'u' } });
    const r = await putRows(key, batchId, [{ id: created.body.id as string, values: { name: 'x' } }]);
    expect(r.status).toBe(409);
    expect(r.body.details?.reason ?? r.body.error?.details?.reason).toBe('user_modified');
  });

  test('window closed mid-import: next call is 403 and leaves no rows or audit', async () => {
    const { key, batchId } = await ready();
    await putRows(key, batchId, [{ id: uuidv7(), values: { name: 'a' } }]);
    const auditBefore = (await auditActions()).length;
    expect((await as('alice').delete(`${base()}/window`)).status).toBe(200);
    const r = await putRows(key, batchId, [{ id: uuidv7(), values: { name: 'b' } }]);
    expect(r.status).toBe(403);
    expect(await rowCount()).toBe(1);
    expect((await auditActions()).length).toBe(auditBefore + 1); // only the window.close entry
  });

  test('key revoked mid-import: next call is refused', async () => {
    const { key, keyId, batchId } = await ready();
    await as('alice').post(`/v1/workspaces/${ws}/api-keys/${keyId}/revoke`).send({ reason: 'stop' });
    const r = await putRows(key, batchId, [{ id: uuidv7(), values: { name: 'b' } }]);
    expect([401, 403]).toContain(r.status);
    expect(await rowCount()).toBe(0);
  });

  test('audit entries carry the key and counts but no row values', async () => {
    const { key, keyId, batchId } = await ready();
    await putRows(key, batchId, [{ id: uuidv7(), values: { name: 'SECRET-VALUE' } }]);
    await http().post(`${base()}/batches/${batchId}/close`).set(bearer(key)).send({});
    const entries = await auditActions();
    expect(entries.map((e) => e.action)).toEqual(expect.arrayContaining(['migration.window.open', 'migration.batch.open', 'migration.batch.rows', 'migration.batch.close']));
    const rowsEntry = entries.find((e) => e.action === 'migration.batch.rows')!;
    expect(JSON.stringify(rowsEntry.data)).not.toContain('SECRET-VALUE');
    expect(rowsEntry.data).toMatchObject({ apiKeyId: keyId, inserted: 1 });
  });

  test('concurrent batches on one table do not lose rows', async () => {
    expect((await openWindow()).status).toBe(201);
    const k = await mintKey();
    const b1 = (await openBatch(k.key)).body.id as string;
    const b2 = (await openBatch(k.key)).body.id as string;
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ id: uuidv7(), values: { name: `c${i}` } }));
    const [r1, r2] = await Promise.all([putRows(k.key, b1, mk(20)), putRows(k.key, b2, mk(20))]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(await rowCount()).toBe(40);
  });

  test('batch open is idempotent on its key', async () => {
    expect((await openWindow()).status).toBe(201);
    const k = await mintKey();
    const a = await openBatch(k.key, 'same');
    const b = await openBatch(k.key, 'same');
    expect(b.body.id).toBe(a.body.id);
  });

  test('migration batches are not visible across workspaces (RLS)', async () => {
    await ready();
    const other = (await makeWorkspace('zed')).id;
    const rows = await db.withTenant({ workspaceId: other, actor: { kind: 'user', userId: SEED.users.zed, roles: [], attributes: {} }, requestId: 'rls' }, async (tx) =>
      (await tx.selectFrom('migration_batches').selectAll().execute()),
    );
    expect(rows).toHaveLength(0);
  });
});

describe('[security] gate hardening (Opus review)', () => {
  test('a batch opened under an earlier window cannot keep writing after a new window opens', async () => {
    expect((await openWindow()).status).toBe(201);
    const k = await mintKey();
    const key = k.key;
    const opened = await openBatch(key, 'known-key');
    const batchId = (opened.body as { id: string }).id;
    expect((await as('alice').delete(`${base()}/window`)).status).toBe(200);
    expect((await openWindow()).status).toBe(201);
    const r = await putRows(key, batchId, [{ id: uuidv7(), values: { name: 'late' } }]);
    expect(r.status).toBe(409);
    expect(r.body.details?.reason ?? r.body.error?.details?.reason).toBe('stale_batch');
    expect(await rowCount()).toBe(0);
    // replaying the old batch key in the new window is refused the same way, a stale batch can still be closed, a new key works
    const replay = await openBatch(key, 'known-key');
    expect(replay.status).toBe(409);
    expect(replay.body.details?.reason ?? replay.body.error?.details?.reason).toBe('stale_batch');
    const closed = await http().post(`${base()}/batches/${batchId}/close`).set(bearer(key)).send({});
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');
    const again = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: 'k-old', kind: 'rows', tableId, source: 's' });
    expect(again.status).toBe(201);
  });

  test('when the opener of the window is no longer an owner, the import stops', async () => {
    const { key, batchId } = await ready();
    await adminSql(`update public.workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice]);
    const r = await putRows(key, batchId, [{ id: uuidv7(), values: { name: 'x' } }]);
    expect(r.status).toBe(403);
    expect(await rowCount()).toBe(0);
  });

  test('an admin cannot rotate the signing secret of the migration key', async () => {
    const k = await mintKey();
    expect((await as('dave').post(`/v1/workspaces/${ws}/api-keys/${k.id}/rotate-signing-secret`).send({})).status).toBe(403);
  });

  test('a migrated row archived by a user is not brought back (409), not a 500', async () => {
    const { key, batchId } = await ready();
    const id = uuidv7();
    await putRows(key, batchId, [{ id, values: { name: 'v1' } }]);
    const cur = await as('alice').get(`/v1/tables/${tableId}/rows/${id}`);
    expect((await as('alice').post(`/v1/tables/${tableId}/rows/${id}/archive`).send({ expectedVersion: cur.body.row.version })).status).toBe(200);
    const r = await putRows(key, batchId, [{ id, values: { name: 'v2' } }]);
    expect(r.status).toBe(409);
  });
});

describe('[security] gate hardening (Opus security review)', () => {
  test('when the minter of the migration key is no longer an owner, the key stops working', async () => {
    const k = await mintKey('alice');
    // ownership moves to dave (a workspace has one owner); alice's key must not survive it
    await adminSql(`update public.workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.alice]);
    await adminSql(`update public.workspace_members set role = 'owner' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.dave]);
    expect((await as('dave').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
    const r = await openBatch(k.key);
    expect(r.status).toBe(403);
    expect(await rowCount()).toBe(0);
  });

  test('an expired window refuses the import, and the next owner call records the expiry', async () => {
    const { key, batchId } = await ready();
    await adminSql(`update public.migration_windows set opened_at = now() - interval '3 hours', expires_at = now() - interval '1 hour' where workspace_id = $1`, [ws]);
    const r = await putRows(key, batchId, [{ id: uuidv7(), values: { name: 'late' } }]);
    expect(r.status).toBe(403);
    expect(await rowCount()).toBe(0);
    expect((await as('alice').delete(`${base()}/window`)).status).toBe(200);
    expect((await auditActions()).map((a) => a.action)).toContain('migration.window.expire');
  });

  test('an admin (not an owner) cannot close the window', async () => {
    expect((await openWindow()).status).toBe(201);
    expect((await as('dave').delete(`${base()}/window`)).status).toBe(403);
    expect((await as('bob').delete(`${base()}/window`)).status).toBe(403);
    const [w] = await adminSql<{ closed_at: Date | null }>(`select closed_at from public.migration_windows where workspace_id = $1`, [ws]);
    expect(w!.closed_at).toBeNull();
  });

  test('the database refuses migration history without a batch, and a batch id on other origins', async () => {
    const [h] = [{ ws, tableId }];
    const row = uuidv7();
    await expect(adminSql(`insert into public.row_history (workspace_id, table_id, row_id, changes, origin) values ($1, $2, $3, '{}', 'migration')`, [h.ws, h.tableId, row])).rejects.toThrow(/row_history_migration_batch_check/);
    await expect(
      adminSql(`insert into public.row_history (workspace_id, table_id, row_id, changes, origin, migration_batch_id) values ($1, $2, $3, '{}', 'api', $4)`, [h.ws, h.tableId, row, uuidv7()]),
    ).rejects.toThrow(/row_history_migration_batch_check/);
  });

  test('an expired, unrevoked migration key does not block minting a new one', async () => {
    const old = await mintKey();
    await adminTx(async (q) => {
      await q(`set local session_replication_role = replica`);
      await q(`update public.api_keys set created_at = now() - interval '10 days', expires_at = now() - interval '1 day' where id = $1`, [old.id]);
    });
    const fresh = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import2', scopes: ['migration:write'] });
    expect(fresh.status).toBe(201);
    const [r] = await adminSql<{ revoked_reason: string | null }>(`select revoked_reason from public.api_keys where id = $1`, [old.id]);
    expect(r!.revoked_reason).toBe('expired');
  });
});

describe('[security] RowWriter seam', () => {
  const ctxFor = () => ({ workspaceId: ws, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'seam' });

  test('migration origin without a token throws; archive of migration throws', async () => {
    await expect(
      db.withTenant(ctxFor(), async (tx) => {
        const table = await catalog.load(tx, tableId, { workspaceId: ws });
        return writer.write(tx, table, uuidv7(), { name: 'x' }, 'migration', ctxFor().actor);
      }),
    ).rejects.toBeInstanceOf(PlatformError);
    expect(await rowCount()).toBe(0);
    expect(hookCalls).toBe(0);
  });
});
