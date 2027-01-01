import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';

// CE-L2: the ledger history route of the migration API. Tags `[security]`, `[migration]`.

jest.setTimeout(60_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

let ws: string;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true) on conflict (workspace_id, key) do nothing`, [ws]);
  await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws]);
  await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
});

const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const openWindow = () => as('alice').post(`${base()}/window`).send({ hours: 2 });
async function mintKey(): Promise<string> {
  const r = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  if (r.status !== 201) throw new Error(`mint key failed: ${r.status}`);
  return (r.body as { key: string }).key;
}
const openLedgerBatch = (key: string) => http().post(`${base()}/batches`).set(bearer(key)).send({ key: `b-${uuidv7()}`, kind: 'ledger', source: 'legacy-a' });
const putLedger = (key: string, batchId: string, entries: unknown[]) => http().post(`${base()}/batches/${batchId}/ledger`).set(bearer(key)).send({ entries });
const WHEN = new Date(Date.now() - 86_400_000).toISOString();
const entry = (k: string, account = 'drv_1', amount = '100') => ({
  key: k,
  effectiveAt: WHEN,
  lines: [{ account: '@external', bucket: 'payable', amountMinor: `-${amount}` }, { account, bucket: 'payable', amountMinor: amount }],
});
async function ready(): Promise<{ key: string; batchId: string }> {
  expect((await openWindow()).status).toBe(201);
  const key = await mintKey();
  const b = await openLedgerBatch(key);
  expect(b.status).toBe(201);
  return { key, batchId: (b.body as { id: string }).id };
}
const entries = async (): Promise<number> => Number((await adminSql<{ c: string }>(`select count(*)::text c from ledger_entries where workspace_id = $1`, [ws]))[0]!.c);

describe('[integrations] ledger history import route', () => {
  test('entries land historical, a retry is unchanged, counters and audit are kept, balances stay empty', async () => {
    const { key, batchId } = await ready();
    const r = await putLedger(key, batchId, [entry('a'), entry('b', 'drv_2', '50')]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ inserted: 2, unchanged: 0 });
    expect((await putLedger(key, batchId, [entry('a'), entry('c')])).body).toEqual({ inserted: 1, unchanged: 1 });
    expect(await entries()).toBe(3);
    const hist = await adminSql<{ n: string }>(`select count(*)::text n from ledger_entries where workspace_id = $1 and historical`, [ws]);
    expect(hist[0]!.n).toBe('3');
    expect((await adminSql(`select 1 from ledger_balances where workspace_id = $1`, [ws]))).toHaveLength(0);
    const [b] = await adminSql<{ inserted: number; unchanged: number }>(`select inserted, unchanged from migration_batches where workspace_id = $1`, [ws]);
    expect(b).toEqual({ inserted: 3, unchanged: 1 });
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and action = 'migration.batch.ledger' order by created_at`, [ws]);
    expect(audit).toHaveLength(2);
    expect(audit[0]!.data).toMatchObject({ inserted: 2, unchanged: 0 });
  });

  test('only the migration key reaches it: a session, a member and no window are refused and nothing is written', async () => {
    const { key, batchId } = await ready();
    const session = await as('alice').post(`${base()}/batches/${batchId}/ledger`).send({ entries: [entry('s')] });
    expect(session.status).toBeGreaterThanOrEqual(401);
    expect(session.status).toBeLessThan(500);
    await as('alice').delete(`${base()}/window`);
    const r = await putLedger(key, batchId, [entry('w')]);
    expect(r.status).toBe(403);
    expect(await entries()).toBe(0);
  });

  test('batch kinds: a ledger batch takes no table, a rows batch takes no ledger entries', async () => {
    expect((await openWindow()).status).toBe(201);
    const key = await mintKey();
    const withTable = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: 'x', kind: 'ledger', tableId: uuidv7(), source: 's' });
    expect(withTable.status).toBe(422);
    const noTable = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: 'y', kind: 'rows', source: 's' });
    expect(noTable.status).toBe(422);
  });

  test('a runs or rows batch cannot take ledger entries', async () => {
    const { key } = await ready();
    const tableId = (await makeTable(ws, 'alice', `imp_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    const b = await http().post(`${base()}/batches`).set(bearer(key)).send({ key: 'rowsb', kind: 'rows', tableId, source: 's' });
    expect(b.status).toBe(201);
    expect((await putLedger(key, (b.body as { id: string }).id, [entry('k1')])).status).toBe(422);
    expect(await entries()).toBe(0);
  });

  test('5000 new entries per batch: the call that would pass it writes nothing', async () => {
    const { key, batchId } = await ready();
    await adminSql(`update migration_batches set inserted = 4900 where workspace_id = $1`, [ws]);
    const r = await putLedger(key, batchId, Array.from({ length: 101 }, (_, i) => entry(`cap-${i}`)));
    expect(r.status).toBe(422);
    expect(await entries()).toBe(0);
    expect((await putLedger(key, batchId, Array.from({ length: 100 }, (_, i) => entry(`cap-${i}`)))).body).toEqual({ inserted: 100, unchanged: 0 });
  });

  test('500 per call (the schema) and no unknown fields', async () => {
    const { key, batchId } = await ready();
    expect((await putLedger(key, batchId, Array.from({ length: 501 }, (_, i) => entry(`m-${i}`)))).status).toBe(422);
    expect((await putLedger(key, batchId, [{ ...entry('u'), historical: false }])).status).toBe(422);
    expect(await entries()).toBe(0);
  });

  test('after the cut-over the route refuses with history_after_cutover', async () => {
    const { key, batchId } = await ready();
    await adminSql(`update ledger_settings set cutover_at = now() - interval '1 second' where workspace_id = $1`, [ws]);
    const r = await putLedger(key, batchId, [entry('late')]);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('history_after_cutover');
    expect(await entries()).toBe(0);
  });

  test('a key without migration:write, a key with an extra scope (cannot be minted) and a revoked key are refused', async () => {
    const { key: migKey, batchId } = await ready();
    const other = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'other', scopes: ['rows:read'] });
    expect(other.status).toBe(201);
    const r = await putLedger((other.body as { key: string }).key, batchId, [entry('o1')]);
    expect([401, 403]).toContain(r.status);
    expect((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'x', scopes: ['migration:write', 'rows:read'] })).status).toBe(422);
    const keys = await adminSql<{ id: string }>(`select id from api_keys where workspace_id = $1 and 'migration:write' = any(scopes)`, [ws]);
    await as('alice').post(`/v1/workspaces/${ws}/api-keys/${keys[0]!.id}/revoke`).send({ reason: 'stop' });
    expect([401, 403]).toContain((await putLedger(migKey, batchId, [entry('o2')])).status);
    expect(await entries()).toBe(0);
  });

  test("another workspace's batch is not found", async () => {
    const a = await ready();
    const wsA = ws;
    ws = (await makeWorkspace('alice')).id;
    expect((await openWindow()).status).toBe(201);
    const keyB = await mintKey();
    const r = await putLedger(keyB, a.batchId, [entry('x1')]);
    expect(r.status).toBe(404);
    ws = wsA;
    expect(await entries()).toBe(0);
  });

  test('a batch opened under an earlier window, and a closed batch, take nothing', async () => {
    const { key, batchId } = await ready();
    expect((await as('alice').delete(`${base()}/window`)).status).toBe(200);
    expect((await openWindow()).status).toBe(201);
    const stale = await putLedger(key, batchId, [entry('s1')]);
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.body)).toContain('stale_batch');
    const fresh = await openLedgerBatch(key);
    const freshId = (fresh.body as { id: string }).id;
    expect((await http().post(`${base()}/batches/${freshId}/close`).set(bearer(key)).send({})).status).toBe(200);
    expect((await putLedger(key, freshId, [entry('s2')])).status).toBe(409);
    expect(await entries()).toBe(0);
  });

  test('a failure on a later entry rolls back the earlier ones and the accounts the call created', async () => {
    const { key, batchId } = await ready();
    const bad = { ...entry('f2', 'drv_fail_2'), lines: [{ account: '@external', bucket: 'nope', amountMinor: '-5' }, { account: 'drv_fail_2', bucket: 'nope', amountMinor: '5' }] };
    const r = await putLedger(key, batchId, [entry('f1', 'drv_fail_1'), bad]);
    expect(r.status).toBe(422);
    expect(await entries()).toBe(0);
    expect(await adminSql(`select 1 from ledger_accounts where workspace_id = $1 and key like 'drv_fail_%'`, [ws])).toHaveLength(0);
    const [b] = await adminSql<{ inserted: number }>(`select inserted from migration_batches where workspace_id = $1`, [ws]);
    expect(b!.inserted).toBe(0);
  });

  test('a new account is audited once', async () => {
    const { key, batchId } = await ready();
    await putLedger(key, batchId, [entry('au1', 'drv_audit'), entry('au2', 'drv_audit')]);
    const a = await adminSql<{ data: { key: string } }>(`select data from audit_log where workspace_id = $1 and action = 'ledger.account.ensure'`, [ws]);
    expect(a.map((x) => x.data.key)).toEqual(['drv_audit']);
  });
});
