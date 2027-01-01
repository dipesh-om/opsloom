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

describe('[integrations] ledger read API', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let ctx: TenantContext;
  let entryIds: string[] = [];
  const base = () => `/v1/workspaces/${ws}/ledger`;

  const line = (account: string, bucket: string, amountMinor: string) => ({ account, bucket, amountMinor });

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const poster = t.app.get(LedgerPoster);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'admin' })).id;
    other = (await makeWorkspace('zed')).id;
    await grantPermissionRole(ws, 'bob', 'ledger_reader', ['ledger_read']);
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-api-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'driver_1','Driver 1',false),($1,'driver_2','Driver 2',false) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false),($1,'refunds','Refunds','INR',true)`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative, archived_at) values ($1,'old','Old','INR',true, now())`, [ws]);
    // other workspace has its own entry that must never show up here
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'driver_1','Driver 1',false) on conflict (workspace_id, key) do nothing`, [other]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',true)`, [other]);
    const octx: TenantContext = { workspaceId: other, actor: { ...alice, userId: SEED.users.zed }, requestId: `ledger-api-${randomUUID()}` };
    await db.withTenant(octx, (tx) => poster.post(tx, octx, { idempotencyKey: 'other-1', lines: [line('@external', 'payable', '-999'), line('driver_1', 'payable', '999')] }));
    const posts = [
      { idempotencyKey: 'a1', lines: [line('@external', 'payable', '-1000'), line('driver_1', 'payable', '1000')] },
      { idempotencyKey: 'a2', lines: [line('@external', 'payable', '-250'), line('driver_2', 'payable', '250')] },
      { idempotencyKey: 'a3', kind: 'transfer' as const, lines: [line('driver_1', 'payable', '-100'), line('driver_1', 'refunds', '100')] },
      { idempotencyKey: 'a4', lines: [line('@external', 'refunds', '-5'), line('driver_2', 'refunds', '5')] },
      { idempotencyKey: 'a5', lines: [line('@external', 'payable', '-1'), line('driver_2', 'payable', '1')] },
    ];
    for (const p of posts) entryIds.push((await db.withTenant(ctx, (tx) => poster.post(tx, ctx, p))).entry.id);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('every read needs ledger_read: a member without it gets 403 missing_permission', async () => {
    for (const path of ['/entries', `/entries/${entryIds[0]}`, '/balances?account=driver_1', '/buckets']) {
      const r = await as('carol').get(base() + path);
      expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
    }
  });

  test('lists entries newest first with lines and string amounts, and pages by cursor without overlap', async () => {
    const first = await as('bob').get(base() + '/entries').query({ limit: 2 });
    expect(first.status).toBe(200);
    expect(first.body.items.map((e: { idempotencyKey: string }) => e.idempotencyKey)).toEqual(['a5', 'a4']);
    expect(first.body.items[0].lines).toEqual(expect.arrayContaining([{ account: 'driver_2', bucket: 'payable', amountMinor: '1', currency: 'INR' }]));
    expect(typeof first.body.items[0].seq).toBe('string');
    const seen = [...first.body.items.map((e: { id: string }) => e.id)];
    let cursor: string | null = first.body.nextCursor;
    while (cursor) {
      const page = await as('bob').get(base() + '/entries').query({ limit: 2, before: cursor });
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((e: { id: string }) => e.id));
      cursor = page.body.nextCursor;
    }
    expect(seen).toEqual([...entryIds].reverse());
    expect(new Set(seen).size).toBe(5);
  });

  test('filters by account, bucket and kind', async () => {
    const byAccount = await as('bob').get(base() + '/entries').query({ account: 'driver_1' });
    expect(byAccount.body.items.map((e: { idempotencyKey: string }) => e.idempotencyKey)).toEqual(['a3', 'a1']);
    const byBucket = await as('bob').get(base() + '/entries').query({ bucket: 'refunds' });
    expect(byBucket.body.items.map((e: { idempotencyKey: string }) => e.idempotencyKey)).toEqual(['a4', 'a3']);
    const byKind = await as('bob').get(base() + '/entries').query({ kind: 'transfer' });
    expect(byKind.body.items).toHaveLength(1);
    expect(byKind.body.items[0].transferGroup).toEqual(expect.any(String));
    const none = await as('bob').get(base() + '/entries').query({ account: 'nobody' });
    expect(none.body).toEqual({ items: [], nextCursor: null });
  });

  test('gets one entry; an unknown or malformed id is 404; another workspace entry is invisible', async () => {
    const ok = await as('bob').get(`${base()}/entries/${entryIds[2]}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ id: entryIds[2], kind: 'transfer', idempotencyKey: 'a3' });
    expect(ok.body.lines).toHaveLength(2);
    expect((await as('bob').get(`${base()}/entries/${randomUUID()}`)).status).toBe(404);
    expect((await as('bob').get(`${base()}/entries/not-a-uuid`)).status).toBe(404);
    const foreign = (await adminSql<{ id: string }>(`select id from ledger_entries where workspace_id = $1`, [other]))[0]!.id;
    expect((await as('bob').get(`${base()}/entries/${foreign}`)).status).toBe(404);
    const all = await as('bob').get(base() + '/entries').query({ limit: 100 });
    expect(all.body.items.map((e: { idempotencyKey: string }) => e.idempotencyKey)).not.toContain('other-1');
  });

  test('balances of one account, optionally one bucket; amounts are strings', async () => {
    const r = await as('bob').get(base() + '/balances').query({ account: 'driver_1' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { account: 'driver_1', bucket: 'payable', currency: 'INR', balanceMinor: '900', lineCount: 2, lastSeq: '3' },
      { account: 'driver_1', bucket: 'refunds', currency: 'INR', balanceMinor: '100', lineCount: 1, lastSeq: '3' },
    ]);
    const one = await as('bob').get(base() + '/balances').query({ account: 'driver_1', bucket: 'refunds' });
    expect(one.body).toHaveLength(1);
    expect((await as('bob').get(base() + '/balances').query({ account: 'nobody' })).body).toEqual([]);
    expect((await as('bob').get(base() + '/balances')).status).toBe(422);
  });

  test('lists buckets with archived flag', async () => {
    const r = await as('bob').get(base() + '/buckets');
    expect(r.status).toBe(200);
    expect(r.body.map((b: { key: string; archived: boolean; allowNegative: boolean }) => [b.key, b.archived, b.allowNegative])).toEqual([
      ['old', true, true],
      ['payable', false, false],
      ['refunds', false, true],
    ]);
  });

  test('bad input is a validation error, not a 500', async () => {
    expect((await as('bob').get(base() + '/entries').query({ before: 'garbage' })).body.code).toBe('invalid_cursor');
    expect((await as('bob').get(base() + '/entries').query({ limit: 0 })).status).toBe(422);
    expect((await as('bob').get(base() + '/entries').query({ limit: 101 })).status).toBe(422);
    expect((await as('bob').get(base() + '/entries').query({ kind: 'nope' })).status).toBe(422);
  });

  test('owner and admin read without a grant (implicit), over HTTP', async () => {
    for (const user of ['alice', 'dave'] as const) {
      const r = await as(user).get(base() + '/entries').query({ limit: 1 });
      expect([user, r.status]).toEqual([user, 200]);
      expect(r.body.items).toHaveLength(1);
      expect((await as(user).get(base() + '/buckets')).status).toBe(200);
    }
  });

  test('a wb_ API key is refused on every ledger route (user sessions only)', async () => {
    const minted = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'ledger-probe', scopes: ['rows:read'] });
    expect(minted.status).toBe(201);
    const auth = { authorization: `Bearer ${minted.body.key}` };
    for (const path of ['/entries', `/entries/${entryIds[0]}`, '/balances?account=driver_1', '/buckets']) {
      const r = await http().get(base() + path).set(auth);
      expect([path, r.status]).toEqual([path, 403]);
    }
  });

  test('an unknown query parameter is a 422, not a silently unfiltered ledger', async () => {
    expect((await as('bob').get(base() + '/entries').query({ acount: 'driver_1' })).status).toBe(422);
    expect((await as('bob').get(base() + '/balances').query({ account: 'driver_1', buckett: 'x' })).status).toBe(422);
  });

  test('a user outside the workspace cannot read it', async () => {
    const r = await as('zed').get(base() + '/entries');
    expect([403, 404]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain('a1');
  });
});
