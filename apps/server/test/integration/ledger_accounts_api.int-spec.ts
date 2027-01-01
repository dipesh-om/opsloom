import { randomUUID } from 'node:crypto';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('[integrations] ledger accounts list and statement (PAY-GAP-3)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let midpoint: string;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const line = (account: string, bucket: string, amountMinor: string) => ({ account, bucket, amountMinor });

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const poster = t.app.get(LedgerPoster);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    other = (await makeWorkspace('zed')).id;
    await grantPermissionRole(ws, 'bob', 'ledger_reader', ['ledger_read']);
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: `pg3-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'acct_a','Account A',false),($1,'acct_b','Account B',false),($1,'acct_empty','Account Empty',false) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false),($1,'refunds','Refunds','INR',true)`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'other_only','Other Only',false) on conflict (workspace_id, key) do nothing`, [other]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',true)`, [other]);
    const octx: TenantContext = { workspaceId: other, actor: { ...alice, userId: SEED.users.zed }, requestId: `pg3-${randomUUID()}` };
    await db.withTenant(octx, (tx) => poster.post(tx, octx, { idempotencyKey: 'o1', lines: [line('@external', 'payable', '-777'), line('other_only', 'payable', '777')] }));
    const post = (p: Parameters<LedgerPoster['post']>[2]) => db.withTenant(ctx, (tx) => poster.post(tx, ctx, p));
    await post({ idempotencyKey: 's1', lines: [line('@external', 'payable', '-1000'), line('acct_a', 'payable', '1000')] });
    await post({ idempotencyKey: 's2', kind: 'transfer', lines: [line('acct_a', 'payable', '-100'), line('acct_a', 'refunds', '100')] });
    await sleep(60);
    midpoint = (await adminSql<{ t: string }>(`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t`))[0]!.t;
    await sleep(60);
    await post({ idempotencyKey: 's3', lines: [line('@external', 'payable', '-50'), line('acct_a', 'payable', '50')] });
    await post({ idempotencyKey: 's4', lines: [line('@external', 'payable', '-30'), line('acct_b', 'payable', '30')] });
    await post({ idempotencyKey: 's5', lines: [line('@external', 'payable', '-7'), line('acct_a', 'payable', '7')] });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('lists accounts by key with system flag; balances only when asked, as strings', async () => {
    const r = await as('bob').get(base() + '/accounts');
    expect(r.status).toBe(200);
    const dbOrder = (await adminSql<{ key: string; system: boolean }>(`select key, system from ledger_accounts where workspace_id = $1 order by key`, [ws])).map((a) => [a.key, a.system]);
    expect(r.body.items.map((a: { key: string; system: boolean }) => [a.key, a.system])).toEqual(dbOrder);
    expect(r.body.items[0]).not.toHaveProperty('balances');
    const withBal = await as('bob').get(base() + '/accounts').query({ balances: 'true' });
    const a = withBal.body.items.find((x: { key: string }) => x.key === 'acct_a');
    expect(a.label).toBe('Account A');
    expect(a.balances).toEqual([
      { bucket: 'payable', currency: 'INR', balanceMinor: '957' },
      { bucket: 'refunds', currency: 'INR', balanceMinor: '100' },
    ]);
    expect(withBal.body.items.find((x: { key: string }) => x.key === 'acct_empty').balances).toEqual([]);
    expect(JSON.stringify(withBal.body)).not.toContain('other_only');
  });

  test('accounts page by cursor without overlap', async () => {
    const seen: string[] = [];
    let after: string | undefined;
    do {
      const r = await as('bob').get(base() + '/accounts').query({ limit: 1, ...(after ? { after } : {}) });
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((a: { key: string }) => a.key));
      after = r.body.nextCursor ?? undefined;
    } while (after);
    const dbKeys = (await adminSql<{ key: string }>(`select key from ledger_accounts where workspace_id = $1 order by key`, [ws])).map((a) => a.key);
    expect(seen).toEqual(dbKeys);
  });

  test('statement: running balance per bucket, opening 0, closing equals the cached balance', async () => {
    const r = await as('bob').get(`${base()}/accounts/acct_a/statement`);
    expect(r.status).toBe(200);
    expect(r.body.account).toBe('acct_a');
    expect(r.body.label).toBe('Account A');
    expect(r.body.items.map((i: { amountMinor: string; bucket: string; runningMinor: string }) => [i.bucket, i.amountMinor, i.runningMinor])).toEqual([
      ['payable', '1000', '1000'],
      ['payable', '-100', '900'],
      ['refunds', '100', '100'],
      ['payable', '50', '950'],
      ['payable', '7', '957'],
    ]);
    expect(r.body.buckets).toEqual([
      { bucket: 'payable', currency: 'INR', openingMinor: '0', closingMinor: '957' },
      { bucket: 'refunds', currency: 'INR', openingMinor: '0', closingMinor: '100' },
    ]);
    expect(r.body.nextCursor).toBeNull();
    expect(r.body.items[0]).toMatchObject({ kind: 'posting', entryId: expect.any(String), seq: expect.any(String), effectiveAt: expect.any(String), currency: 'INR' });
    const bal = await as('bob').get(base() + '/balances').query({ account: 'acct_a' });
    expect(bal.body.map((b: { balanceMinor: string }) => b.balanceMinor)).toEqual(['957', '100']);
  });

  test('statement period: opening is everything before from; closing covers the whole period; bucket filter', async () => {
    const r = await as('bob').get(`${base()}/accounts/acct_a/statement`).query({ from: midpoint });
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: { amountMinor: string; runningMinor: string }) => [i.amountMinor, i.runningMinor])).toEqual([['50', '950'], ['7', '957']]);
    expect(r.body.buckets).toEqual([
      { bucket: 'payable', currency: 'INR', openingMinor: '900', closingMinor: '957' },
      { bucket: 'refunds', currency: 'INR', openingMinor: '100', closingMinor: '100' },
    ]);
    const to = await as('bob').get(`${base()}/accounts/acct_a/statement`).query({ to: midpoint, bucket: 'payable' });
    expect(to.body.items.map((i: { runningMinor: string }) => i.runningMinor)).toEqual(['1000', '900']);
    expect(to.body.buckets).toEqual([{ bucket: 'payable', currency: 'INR', openingMinor: '0', closingMinor: '900' }]);
  });

  test('statement pages by cursor and the running balance continues across pages', async () => {
    const running: string[] = [];
    let after: string | undefined;
    let pages = 0;
    do {
      const r = await as('bob').get(`${base()}/accounts/acct_a/statement`).query({ bucket: 'payable', limit: 2, ...(after ? { after } : {}) });
      expect(r.status).toBe(200);
      expect(r.body.buckets[0].closingMinor).toBe('957');
      running.push(...r.body.items.map((i: { runningMinor: string }) => i.runningMinor));
      after = r.body.nextCursor ?? undefined;
      pages++;
    } while (after);
    expect(pages).toBe(2);
    expect(running).toEqual(['1000', '900', '950', '957']);
  });

  test('an account with no lines gives an empty statement; unknown account or bucket is 404', async () => {
    const e = await as('bob').get(`${base()}/accounts/acct_empty/statement`);
    expect(e.body).toMatchObject({ account: 'acct_empty', items: [], buckets: [], nextCursor: null });
    expect((await as('bob').get(`${base()}/accounts/nobody/statement`)).status).toBe(404);
    expect((await as('bob').get(`${base()}/accounts/acct_a/statement`).query({ bucket: 'nope' })).status).toBe(404);
  });

  test('tenant scoping: another workspace account key is 404 (never 403), same keys never mix, cursors do not cross', async () => {
    const r = await as('bob').get(`${base()}/accounts/other_only/statement`);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain('777');
    const list = await as('bob').get(base() + '/accounts').query({ balances: 'true', limit: 100 });
    expect(JSON.stringify(list.body)).not.toContain('777');
    // positive control: the route does return the data to a member of the other workspace
    const own = await as('zed').get(`/v1/workspaces/${other}/ledger/accounts/other_only/statement`);
    expect(own.status).toBe(200);
    expect(own.body.items.map((i: { amountMinor: string }) => i.amountMinor)).toEqual(['777']);
    expect((await as('zed').get(`/v1/workspaces/${other}/ledger/accounts/acct_a/statement`)).status).toBe(404);
    // same key in both workspaces: only this workspace's lines (1000+50+30+7 posted against @external)
    const ext = await as('bob').get(`${base()}/accounts/@external/statement`).query({ bucket: 'payable' });
    expect(ext.status).toBe(200);
    expect(ext.body.buckets).toEqual([{ bucket: 'payable', currency: 'INR', openingMinor: '0', closingMinor: '-1087' }]);
    expect(ext.body.items.map((i: { amountMinor: string }) => i.amountMinor)).not.toContain('-777');
    // a cursor minted in the other workspace carries no data into this one
    const zedList = await as('zed').get(`/v1/workspaces/${other}/ledger/accounts`).query({ limit: 1 });
    expect(zedList.body.nextCursor).toEqual(expect.any(String));
    const crossed = await as('bob').get(base() + '/accounts').query({ after: zedList.body.nextCursor, limit: 100 });
    expect(crossed.status).toBe(200);
    expect(JSON.stringify(crossed.body)).not.toContain('other_only');
  });

  test('permission: a member without ledger_read gets 403 and no amounts; owner reads implicitly', async () => {
    for (const path of ['/accounts', '/accounts?balances=true', '/accounts/acct_a/statement']) {
      const r = await as('carol').get(base() + path);
      expect([path, r.status, r.body.code]).toEqual([path, 403, 'missing_permission']);
      expect(JSON.stringify(r.body)).not.toMatch(/957|1000|balanceMinor|amountMinor/);
    }
    expect((await as('alice').get(base() + '/accounts')).status).toBe(200);
    expect((await as('alice').get(`${base()}/accounts/acct_a/statement`)).status).toBe(200);
  });

  test('a wb_ API key is refused on both routes', async () => {
    const minted = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'pg3-probe', scopes: ['rows:read'] });
    expect(minted.status).toBe(201);
    const auth = { authorization: `Bearer ${minted.body.key}` };
    for (const path of ['/accounts', '/accounts/acct_a/statement']) {
      const r = await http().get(base() + path).set(auth);
      expect([path, r.status]).toEqual([path, 403]);
    }
  });

  test('bad input is a 422 or invalid_cursor, never a silently unfiltered statement', async () => {
    expect((await as('bob').get(base() + '/accounts').query({ acount: 'x' })).status).toBe(422);
    expect((await as('bob').get(base() + '/accounts').query({ limit: 0 })).status).toBe(422);
    expect((await as('bob').get(base() + '/accounts').query({ after: 'garbage' })).body.code).toBe('invalid_cursor');
    const st = `${base()}/accounts/acct_a/statement`;
    expect((await as('bob').get(st).query({ from: 'yesterday' })).status).toBe(422);
    expect((await as('bob').get(st).query({ from: '2030-01-02T00:00:00Z', to: '2030-01-01T00:00:00Z' })).status).toBe(422);
    expect((await as('bob').get(st).query({ from: '2030-01-01T00:00:00.000Z', to: '2030-01-01T00:00:00.000Z' })).status).toBe(422);
    expect((await as('bob').get(st).query({ from: '2030-01-01T00:00:00.0001Z', to: '2030-01-01T00:00:00.0002Z' })).status).toBe(200);
    expect((await as('bob').get(st).query({ bucketx: 'p' })).status).toBe(422);
    expect((await as('bob').get(st).query({ after: 'garbage' })).body.code).toBe('invalid_cursor');
  });
});
