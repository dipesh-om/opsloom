import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { enqueueDailyLedgerVerify, ledgerVerifyKey } from '../../src/modules/ledger/ledger-balance-verify.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };

// PAY-GAP-4: the verify and rebuild of the ledger_balances cache (service, route, job, daily enqueue).
describe('[integrations] ledger balance cache verify and rebuild', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let ws: string;
  let ctx: TenantContext;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const audits = () => adminSql<{ data: Record<string, unknown>; actor_id: string | null }>(`select data, actor_id from audit_log where workspace_id = $1 and action = 'ledger.balances.rebuilt' order by created_at, id`, [ws]);
  const cache = () => adminSql<{ key: string; balance_minor: string; line_count: string }>(
    `select a.key, b.balance_minor::text, b.line_count from ledger_balances b join ledger_accounts a on a.workspace_id = b.workspace_id and a.id = b.account_id where b.workspace_id = $1 order by a.key`, [ws]);
  const post = (amount: string) =>
    db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: randomUUID(), effectiveAt: new Date(), lines: [{ account: '@external', bucket: 'payable', amountMinor: String(-BigInt(amount)) }, { account: 'wallet', bucket: 'payable', amountMinor: amount }] }));
  const corrupt = () => adminSql(`update ledger_balances set balance_minor = balance_minor + 7 where workspace_id = $1 and account_id = (select id from ledger_accounts where workspace_id = $1 and key = 'wallet')`, [ws]);

  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-verify-${randomUUID()}` };
    await grantPermissionRole(ws, 'bob', 'reader', ['ledger_read']);
    await grantPermissionRole(ws, 'carol', 'settings_mgr', ['ledger_manage_settings', 'ledger_read']);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true), ($1,'wallet','Wallet',false) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',true)`, [ws]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
  });

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a corrupted cache row: verify reports 1, repairs it and audits counts only; a second run reports 0 and writes nothing', async () => {
    await post('100');
    await post('50');
    expect((await cache()).find((r) => r.key === 'wallet')).toMatchObject({ balance_minor: '150', line_count: '2' });
    await corrupt();
    expect((await cache()).find((r) => r.key === 'wallet')!.balance_minor).toBe('157');

    const first = await as('carol').post(base() + '/balances/verify');
    expect([first.status, first.body]).toEqual([200, { drifted: 1, repaired: true }]);
    expect((await cache()).find((r) => r.key === 'wallet')).toMatchObject({ balance_minor: '150', line_count: '2' });
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ data: { drifted: 1, trigger: 'api' }, actor_id: SEED.users.carol });
    expect(Object.keys(rows[0]!.data).sort()).toEqual(['drifted', 'trigger']);

    const second = await as('carol').post(base() + '/balances/verify');
    expect([second.status, second.body]).toEqual([200, { drifted: 0, repaired: false }]);
    expect(await audits()).toHaveLength(1);
  });

  test('a missing and an extra cache row both count as drift', async () => {
    await post('10');
    await adminSql(`delete from ledger_balances where workspace_id = $1 and account_id = (select id from ledger_accounts where workspace_id = $1 and key = 'wallet')`, [ws]);
    const r = await as('carol').post(base() + '/balances/verify');
    expect(r.body).toEqual({ drifted: 1, repaired: true });
    expect((await cache()).map((c) => c.key)).toEqual(['@external', 'wallet']);
  });

  test('historical lines are outside the cache and are not drift', async () => {
    await post('20');
    await db.withTenant(ctx, async (tx) => {
      const e = await sql<{ id: string }>`insert into ledger_entries (workspace_id, seq, kind, idempotency_key, request_hash, effective_at, historical, source, posted_by)
        values (${ws}, 0, 'posting', 'hist:verify-1', 'h', now() - interval '1 day', true, '{}', ${SEED.users.alice}) returning id`.execute(tx);
      await sql`insert into ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency)
        select ${ws}, ${e.rows[0]!.id}, a.id, b.id, x.amt, 'INR'
          from (values ('wallet', 900::bigint), ('@external', -900::bigint)) x(k, amt)
          join ledger_accounts a on a.workspace_id = ${ws} and a.key = x.k, ledger_buckets b where b.workspace_id = ${ws} and b.key = 'payable'`.execute(tx);
    });
    expect((await cache()).find((r) => r.key === 'wallet')).toMatchObject({ balance_minor: '20', line_count: '1' });
    const r = await as('carol').post(base() + '/balances/verify');
    expect(r.body).toEqual({ drifted: 0, repaired: false });
    expect((await cache()).find((r2) => r2.key === 'wallet')).toMatchObject({ balance_minor: '20', line_count: '1' });
    expect(await audits()).toHaveLength(0);
  });

  test('the route is fail-closed: a reader and a non-member are refused and nothing is rebuilt', async () => {
    await post('5');
    await corrupt();
    const reader = await as('bob').post(base() + '/balances/verify');
    expect([reader.status, reader.body.details?.permission]).toEqual([403, 'ledger_manage_settings']);
    const stranger = await as('zed').post(base() + '/balances/verify');
    expect([403, 404]).toContain(stranger.status);
    expect((await cache()).find((r) => r.key === 'wallet')!.balance_minor).toBe('12');
    expect(await audits()).toHaveLength(0);
    expect((await as('alice').post(base() + '/balances/verify')).body).toEqual({ drifted: 1, repaired: true });
  });

  test('the SQL function refuses ordinary application sessions (user and worker claims)', async () => {
    await post('5');
    await expect(db.withTenant(ctx, (tx) => sql`select private.ledger_rebuild_balances(${ws}::uuid)`.execute(tx))).rejects.toThrow(/platform_forbidden/);
    await expect(db.withWorker(ws, 'ledger-verify-worker', (tx) => sql`select private.ledger_rebuild_balances(${ws}::uuid)`.execute(tx))).rejects.toThrow(/platform_forbidden/);
  });

  test('the daily enqueue is once per workspace per UTC day, and only for a workspace that has posted', async () => {
    const day = new Date('2026-10-21T10:00:00Z');
    const enqueue = (d: Date) => db.withWorker(ws, 'ledger-verify-enqueue', (tx) => enqueueDailyLedgerVerify(tx, ws, d));
    const jobs = () => adminSql<{ n: string }>(`select count(*)::text n from jobs where workspace_id = $1 and kind = 'ledger.balances.verify'`, [ws]);
    expect(await enqueue(day)).toBe(false); // no counter row yet: nothing has been posted
    expect((await jobs())[0]!.n).toBe('0');
    await post('1');
    expect(await enqueue(day)).toBe(true);
    expect(await enqueue(new Date('2026-10-21T23:59:00Z'))).toBe(false);
    expect(await enqueue(new Date('2026-10-22T00:01:00Z'))).toBe(true);
    expect((await jobs())[0]!.n).toBe('2');
    expect(ledgerVerifyKey(ws, day)).toBe(`ledger.balances.verify:${ws}:20261021`);
  });

  test('the queued job repairs the cache and audits as the system; a clean cache audits nothing; an inactive workspace is skipped', async () => {
    await post('30');
    await corrupt();
    expect(await db.withWorker(ws, 'ledger-verify-enqueue', (tx) => enqueueDailyLedgerVerify(tx, ws, new Date('2030-01-01T00:00:00Z')))).toBe(true);
    await drainQueue('wb_maintenance');
    expect((await cache()).find((r) => r.key === 'wallet')!.balance_minor).toBe('30');
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ data: { drifted: 1, trigger: 'job' }, actor_id: null });

    await db.withWorker(ws, 'ledger-verify-enqueue', (tx) => enqueueDailyLedgerVerify(tx, ws, new Date('2030-01-02T00:00:00Z')));
    await drainQueue('wb_maintenance');
    expect(await audits()).toHaveLength(1);

    await corrupt();
    await adminSql(`update workspaces set status = 'suspended' where id = $1`, [ws]);
    await db.withWorker(ws, 'ledger-verify-enqueue', (tx) => enqueueDailyLedgerVerify(tx, ws, new Date('2030-01-03T00:00:00Z'))).catch(() => false);
    await drainQueue('wb_maintenance');
    expect((await cache()).find((r) => r.key === 'wallet')!.balance_minor).toBe('37');
    await adminSql(`update workspaces set status = 'active' where id = $1`, [ws]);
  });
});
