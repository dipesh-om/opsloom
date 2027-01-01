import { randomUUID } from 'node:crypto';
import type { JsonLogic } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { LedgerReadService } from '../../src/modules/ledger/ledger-read.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, defineAttr, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setGrant } from '../support/factories';
import { as } from '../support/http';
import { relOf } from '../support/physical';
import { SEED } from '../support/tokens';

// PAY-GAP-8a: `ledger_read_owned` shows an ordinary account only when the account's owner row is one the reader can read under the
// owner table's row scope. Fictional customers, branches and amounts. Accounts: acct_c1 / acct_c1u (INR / USD, owner row of bob), acct_c2 / acct_c2u
// (north branch), acct_c3 (south branch, owned by alice), acct_plain (no owner), acct_orphan (owner row that does not exist), @external,
// @external_usd and @owned_sys (system; the last one even has an owner row that bob can read). An account holds one currency.
// bob holds only `ledger_read_owned` (attribute region = north); carol both permissions; dave only `ledger_read`; erin neither.
const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };

describe('[integrations] owner-scoped ledger reads (PAY-GAP-8a)', () => {
  let t: TestApp;
  let ws: string;
  let customers: string;
  let rowOf: Record<'c1' | 'c2' | 'c3', string>;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const line = (account: string, bucket: string, amountMinor: string) => ({ account, bucket, amountMinor, ...(bucket === 'usd' ? { currency: 'USD' } : {}) });
  const allRows: JsonLogic | null = null;
  const byMember: JsonLogic = { '==': [{ var: 'row.owner' }, { var: 'actor.id' }] };
  const byLink: JsonLogic = { '==': [{ var: 'row.branch.region' }, { var: 'actor.attributes.region' }] };
  const scopeIs = (view: JsonLogic | null) => setGrant(ws, customers, 'member', ['view'], view ? { view } : {});
  const keys = (r: { body: { items: { key: string }[] } }) => r.body.items.map((a) => a.key);
  const stranger = () => as('bob').get(base() + '/accounts/does_not_exist/statement');

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const poster = t.app.get(LedgerPoster);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'field', ['ledger_read_owned']);
    await grantPermissionRole(ws, 'carol', 'both', ['ledger_read', 'ledger_read_owned']);
    await grantPermissionRole(ws, 'dave', 'auditor', ['ledger_read']);
    await defineAttr(ws, 'region', 'text');
    await adminSql(`update public.workspace_members set attributes = '{"region":"north"}'::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users.bob]);

    const branches = await makeTable(ws, 'alice', 'branches', [colReq('text', { key: 'region' })]);
    const north = (await as('alice').post(`/v1/tables/${branches.id}/rows`).send({ values: { region: 'north' } })).body.id as string;
    const south = (await as('alice').post(`/v1/tables/${branches.id}/rows`).send({ values: { region: 'south' } })).body.id as string;
    customers = (await makeTable(ws, 'alice', 'customers', [colReq('text', { key: 'name' }), colReq('member', { key: 'owner' }), colReq('link', { key: 'branch', linkTableId: branches.id })])).id;
    const mk = async (name: string, owner: string, branch: string) => {
      const r = await as('alice').post(`/v1/tables/${customers}/rows`).send({ values: { name, owner, branch } });
      expect(r.status).toBe(201);
      return r.body.id as string;
    };
    rowOf = { c1: await mk('Customer One', SEED.users.bob, south), c2: await mk('Customer Two', SEED.users.alice, north), c3: await mk('Customer Three', SEED.users.alice, south) };

    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',true),($1,'usd','Dollar','USD',true)`, [ws]);
    const own = (key: string, row: string | null, tableId: string | null = customers) =>
      adminSql(`insert into ledger_accounts (workspace_id, key, label, system, owner_table_id, owner_row_id) values ($1,$2,$2,false,$3,$4)`, [ws, key, row ? tableId : null, row]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'@external_usd','External USD',true) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system, owner_table_id, owner_row_id) values ($1,'@owned_sys','Owned system',true,$2,$3)`, [ws, customers, rowOf.c1]);
    await own('acct_c1', rowOf.c1);
    await own('acct_c1u', rowOf.c1);
    await own('acct_c2', rowOf.c2);
    await own('acct_c2u', rowOf.c2);
    await own('acct_c3', rowOf.c3);
    await own('acct_plain', null);
    await own('acct_orphan', randomUUID());
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: `pg8a-${randomUUID()}` };
    const post = (p: Parameters<LedgerPoster['post']>[2]) => db.withTenant(ctx, (tx) => poster.post(tx, ctx, p));
    await post({ idempotencyKey: 'e1', lines: [line('@external', 'payable', '-1000'), line('acct_c1', 'payable', '600'), line('acct_c2', 'payable', '400')] });
    await post({ idempotencyKey: 'e2', lines: [line('@external', 'payable', '-30'), line('acct_c3', 'payable', '30')] });
    await post({ idempotencyKey: 'e3', lines: [line('@external', 'payable', '-100'), line('acct_c1', 'payable', '60'), line('acct_c2', 'payable', '40'), line('@external_usd', 'usd', '-7'), line('acct_c1u', 'usd', '5'), line('acct_c2u', 'usd', '2')] });
    await post({ idempotencyKey: 'e4', lines: [line('@external', 'payable', '-7'), line('acct_plain', 'payable', '7')] });
  }, 90_000);
  afterEach(() => scopeIs(allRows));
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('owned reader lists only accounts whose owner row it can read', async () => {
    await scopeIs(byMember);
    expect(keys(await as('bob').get(base() + '/accounts'))).toEqual(['acct_c1', 'acct_c1u']);
    await scopeIs(allRows);
    expect(keys(await as('bob').get(base() + '/accounts'))).toEqual(['acct_c1', 'acct_c1u', 'acct_c2', 'acct_c2u', 'acct_c3']);
    const withBal = await as('bob').get(base() + '/accounts').query({ balances: 'true', limit: 2 });
    expect(withBal.body.items.map((a: { key: string }) => a.key)).toEqual(['acct_c1', 'acct_c1u']);
    expect(withBal.body.items[0].balances).toEqual([{ bucket: 'payable', currency: 'INR', balanceMinor: '660' }]);
    const page2 = await as('bob').get(base() + '/accounts').query({ limit: 2, after: withBal.body.nextCursor });
    expect(keys(page2)).toEqual(['acct_c2', 'acct_c2u']);
    expect(keys(await as('bob').get(base() + '/accounts').query({ limit: 2, after: page2.body.nextCursor }))).toEqual(['acct_c3']);
  });

  test('system and ownerless accounts are never visible to an owned reader', async () => {
    const seen = JSON.stringify((await as('bob').get(base() + '/accounts')).body);
    for (const hidden of ['@external', '@owned_sys', 'acct_plain', 'acct_orphan']) expect(seen).not.toContain(hidden);
    for (const hidden of ['@external', '@external_usd', '@owned_sys', 'acct_plain', 'acct_orphan']) {
      expect((await as('bob').get(base() + `/accounts/${hidden}/statement`)).status).toBe(404);
      expect((await as('bob').get(base() + '/balances').query({ account: hidden })).body).toEqual([]);
    }
    const sum = await as('bob').get(base() + '/balances/summary').query({ includeSystem: 'true' });
    expect(sum.body).toEqual([{ bucket: 'payable', currency: 'INR', totalMinor: '1130', accountCount: 3, scope: 'owned' }, { bucket: 'usd', currency: 'USD', totalMinor: '7', accountCount: 2, scope: 'owned' }]);
  });

  test('statement of a hidden account is 404 like an unknown account', async () => {
    await scopeIs(byMember);
    expect((await as('bob').get(base() + '/accounts/acct_c1/statement')).status).toBe(200);
    const hidden = await as('bob').get(base() + '/accounts/acct_c2/statement');
    const unknown = await stranger();
    expect([hidden.status, hidden.body]).toEqual([unknown.status, unknown.body]);
    expect(hidden.status).toBe(404);
    const exportHidden = await as('bob').get(base() + '/accounts/acct_c2/statement/export');
    const exportUnknown = await as('bob').get(base() + '/accounts/does_not_exist/statement/export');
    expect([exportHidden.status, exportHidden.body]).toEqual([exportUnknown.status, exportUnknown.body]);
    expect((await as('bob').get(base() + '/accounts/acct_c1/statement/export')).status).toBe(200);
    expect((await as('bob').get(base() + '/balances').query({ account: 'acct_c2' })).body).toEqual([]);
    expect((await as('bob').get(base() + '/entries').query({ account: 'acct_c2' })).body.items).toEqual([]);
    expect((await as('bob').get(base() + '/balances/summary').query({ accounts: 'acct_c1,acct_c2' })).status).toBe(404);
  });

  test('entry touching a hidden account shows one Other accounts line per currency and sums to zero', async () => {
    await scopeIs(byMember);
    const r = await as('bob').get(base() + '/entries');
    expect(r.status).toBe(200);
    // e1 and e3 touch acct_c1; e2 and e4 touch no visible account
    // (their idempotency keys are hidden from bob, so the entries are told apart by position: newest first)
    expect(r.body.items).toHaveLength(2);
    const [e3, e1] = r.body.items;
    expect(e1.lines).toEqual([
      { account: 'acct_c1', bucket: 'payable', amountMinor: '600', currency: 'INR' },
      { account: null, bucket: null, label: 'Other accounts', amountMinor: '-600', currency: 'INR' },
    ]);
    expect(e3.lines).toEqual([
      { account: 'acct_c1', bucket: 'payable', amountMinor: '60', currency: 'INR' },
      { account: 'acct_c1u', bucket: 'usd', amountMinor: '5', currency: 'USD' },
      { account: null, bucket: null, label: 'Other accounts', amountMinor: '-60', currency: 'INR' },
      { account: null, bucket: null, label: 'Other accounts', amountMinor: '-5', currency: 'USD' },
    ]);
    const perCurrency = new Map<string, bigint>();
    for (const l of e3.lines as { amountMinor: string; currency: string }[]) perCurrency.set(l.currency, (perCurrency.get(l.currency) ?? 0n) + BigInt(l.amountMinor));
    expect([...perCurrency.values()].every((v) => v === 0n)).toBe(true);
    expect(e3.lines.filter((l: { account: string | null; currency: string }) => l.account === null).map((l: { currency: string }) => l.currency).sort()).toEqual(['INR', 'USD']);
    const text = JSON.stringify(r.body);
    for (const leaked of ['acct_c2', 'acct_c3', '@external', 'acct_plain']) expect(text).not.toContain(leaked);
    // one entry by id: the same collapse; an entry with no visible line is 404, like an unknown id
    expect((await as('bob').get(base() + `/entries/${e1.id}`)).body.lines).toEqual(e1.lines);
    const e2 = (await as('dave').get(base() + '/entries')).body.items.find((e: { idempotencyKey: string }) => e.idempotencyKey === 'e2');
    expect((await as('bob').get(base() + `/entries/${e2.id}`)).status).toBe(404);
    expect((await as('bob').get(base() + `/entries/${randomUUID()}`)).status).toBe(404);
  });

  test('summary sums visible accounts only and returns scope owned', async () => {
    await scopeIs(byMember);
    expect((await as('bob').get(base() + '/balances/summary')).body).toEqual([
      { bucket: 'payable', currency: 'INR', totalMinor: '660', accountCount: 1, scope: 'owned' },
      { bucket: 'usd', currency: 'USD', totalMinor: '5', accountCount: 1, scope: 'owned' },
    ]);
    const all = await as('dave').get(base() + '/balances/summary');
    expect(all.body.map((s: { scope: string }) => s.scope)).toEqual(['all', 'all']);
    expect(all.body).toMatchObject([{ bucket: 'payable', totalMinor: '1137', accountCount: 4 }, { bucket: 'usd', totalMinor: '7', accountCount: 2 }]);
  });

  test('holding ledger_read and ledger_read_owned shows everything', async () => {
    await scopeIs(byMember);
    const both = await as('carol').get(base() + '/accounts');
    expect(keys(both)).toEqual((await adminSql<{ key: string }>(`select key from ledger_accounts where workspace_id = $1 order by key`, [ws])).map((a) => a.key));
    expect(keys(both)).toHaveLength(10);
    expect((await as('carol').get(base() + '/balances/summary')).body.every((s: { scope: string }) => s.scope === 'all')).toBe(true);
    expect((await as('carol').get(base() + '/accounts/acct_c2/statement')).status).toBe(200);
    expect((await as('alice').get(base() + '/accounts')).body.items).toHaveLength(10);
  });

  test('a reader with neither permission is refused on every ledger read route', async () => {
    for (const path of ['/accounts', '/entries', '/buckets', '/balances/summary', '/accounts/acct_c1/statement', '/accounts/acct_c1/statement/export']) {
      const r = await as('erin').get(base() + path);
      expect([path, r.status, r.body.code]).toEqual([path, 403, 'missing_permission']);
    }
    expect((await as('bob').get(base() + '/buckets')).body.map((b: { key: string }) => b.key)).toEqual(['payable', 'usd']); // definitions only, no account data
    // ledger_read_owned opens the reads above, not the manual requests, settings or drift lists
    for (const path of ['/settings', '/manual-requests', '/opening-drift']) expect([path, (await as('bob').get(base() + path)).status]).toEqual([path, 403]);
  });

  test('owned accounts match the row read for all, by-member and by-link scopes', async () => {
    const owned = await adminSql<{ key: string; owner_row_id: string }>(`select key, owner_row_id from ledger_accounts where workspace_id = $1 and owner_row_id is not null`, [ws]);
    const accountsOf = (rowId: string) => owned.filter((a) => a.owner_row_id === rowId && !a.key.startsWith('@')).map((a) => a.key); // a system account is never shown
    for (const [name, scope, expected] of [['all', allRows, 5], ['by-member', byMember, 2], ['by-link', byLink, 2]] as const) {
      await scopeIs(scope);
      const rows = await as('bob').get(`/v1/tables/${customers}/rows`).query({ limit: 100 });
      expect(rows.status).toBe(200);
      const fromRows = (rows.body.rows as { id: string }[]).flatMap((r) => accountsOf(r.id)).sort();
      const fromLedger = keys(await as('bob').get(base() + '/accounts')).sort();
      expect([name, fromLedger]).toEqual([name, fromRows]);
      expect([name, fromLedger.length]).toEqual([name, expected]);
    }
  });

  test('a change of row scope applies on the next read', async () => {
    await scopeIs(byMember);
    expect(keys(await as('bob').get(base() + '/accounts'))).toEqual(['acct_c1', 'acct_c1u']);
    await scopeIs(byLink);
    expect(keys(await as('bob').get(base() + '/accounts'))).toEqual(['acct_c2', 'acct_c2u']);
    expect((await as('bob').get(base() + '/accounts/acct_c1/statement')).status).toBe(404);
    expect((await as('bob').get(base() + '/accounts/acct_c2/statement')).status).toBe(200);
    await adminSql(`update public.workspace_members set attributes = '{"region":"south"}'::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users.bob]);
    expect(keys(await as('bob').get(base() + '/accounts'))).toEqual(['acct_c1', 'acct_c1u', 'acct_c3']);
    await adminSql(`update public.workspace_members set attributes = '{"region":"north"}'::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users.bob]);
    await scopeIs(allRows);
    // an archived owner row stays readable by id, so its account stays visible
    await adminSql(`update ${await relOf(adminSql, customers)} set archived_at = now() where id = $1`, [rowOf.c3]);
    expect(keys(await as('bob').get(base() + '/accounts'))).toContain('acct_c3');
  });

  test('an export stops at the next batch when the row scope no longer shows the account', async () => {
    await scopeIs(byMember);
    const bob: Actor = { kind: 'user', userId: SEED.users.bob, roles: ['member', 'field'], attributes: { region: 'north' } };
    const chunks = t.app.get(LedgerReadService).statementCsvChunks({ workspaceId: ws, actor: bob, requestId: `pg8a-${randomUUID()}` }, 'acct_c1', {}, 1);
    const first = await chunks.next();
    expect(first.done).toBe(false);
    await scopeIs(byLink); // acct_c1's owner row is in the south branch: no longer readable
    await expect(chunks.next()).rejects.toMatchObject({ code: 'not_found' });
  });

  test('a view-less grant on the owner table shows no owned accounts', async () => {
    await setGrant(ws, customers, 'member', ['comment'], {});
    expect(keys(await as('bob').get(base() + '/accounts'))).toEqual([]);
    expect((await as('bob').get(base() + '/accounts/acct_c1/statement')).status).toBe(404);
  });

  test('the bucket filter on entries matches only through a visible line', async () => {
    await scopeIs(byMember);
    const db = t.app.get(DbService);
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: `pg8a-${randomUUID()}` };
    // visible through acct_c1 in payable; its only usd line is on the hidden acct_c2u
    await db.withTenant(ctx, (tx) =>
      t.app.get(LedgerPoster).post(tx, ctx, {
        idempotencyKey: 'e5',
        lines: [line('@external', 'payable', '-10'), line('acct_c1', 'payable', '10'), line('@external_usd', 'usd', '-3'), line('acct_c2u', 'usd', '3')],
      }),
    );
    // bob does not see the idempotency key of an entry that touches a hidden account (PAY-GAP-8c), so entries are compared by id
    const all = (await as('dave').get(base() + '/entries')).body.items as { id: string; idempotencyKey: string }[];
    const idOf = (key: string) => all.find((e) => e.idempotencyKey === key)!.id;
    const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((e) => e.id);
    expect(ids(await as('bob').get(base() + '/entries').query({ bucket: 'payable' }))).toContain(idOf('e5'));
    expect(ids(await as('bob').get(base() + '/entries').query({ bucket: 'usd' }))).toEqual([idOf('e3')]);
    expect(ids(await as('dave').get(base() + '/entries').query({ bucket: 'usd' }))).toContain(idOf('e5'));
  });

  // PAY-GAP-8c: the free-text fields can name who is on the other side of an entry. They are absent (not blank) for a reader who holds only
  // ledger_read_owned, on every entry that also touches an account that reader cannot see. A system account names nobody.
  const FREE_TEXT = ['reason', 'source', 'idempotencyKey'];
  const entryById = (items: Record<string, unknown>[], id: string) => items.find((e) => e.id === id);
  // each test posts its own entry (unique key), so it passes alone as well as in file order
  const postFree = async (p: Omit<Parameters<LedgerPoster['post']>[2], 'idempotencyKey'> & { idempotencyKey: string }) => {
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: `pg8c-${randomUUID()}` };
    return (await t.app.get(DbService).withTenant(ctx, (tx) => t.app.get(LedgerPoster).post(tx, ctx, p))).entry.id;
  };

  test('owned reader sees no reason/source/idempotencyKey on an entry touching a hidden account', async () => {
    await scopeIs(byMember);
    // acct_c1 is visible to bob, acct_c2 is not
    const id = await postFree({
      idempotencyKey: 'who-is-on-the-other-side-a',
      reason: 'refund for Customer Two',
      source: { note: 'Customer Two called' },
      lines: [line('acct_c1', 'payable', '-8'), line('acct_c2', 'payable', '8')],
    });
    const list = await as('bob').get(base() + '/entries');
    expect(list.status).toBe(200);
    const mixed = entryById(list.body.items, id) as Record<string, unknown>;
    expect(mixed).toBeDefined();
    for (const f of FREE_TEXT) expect(Object.keys(mixed)).not.toContain(f);
    expect(JSON.stringify(list.body)).not.toMatch(/who-is-on-the-other-side|Customer Two|refund for/);
    // the single-entry read
    const one = await as('bob').get(base() + `/entries/${id}`);
    expect(one.status).toBe(200);
    for (const f of FREE_TEXT) expect(Object.keys(one.body)).not.toContain(f);
    expect(JSON.stringify(one.body)).not.toMatch(/who-is-on-the-other-side|Customer Two|refund for/);
    // the other fields are still there
    expect(one.body).toMatchObject({ id, kind: 'posting', historical: false });
  });

  test('owned reader keeps them on an entry with only visible and system accounts', async () => {
    await scopeIs(byMember);
    const id = await postFree({
      idempotencyKey: 'visible-and-system',
      reason: 'top-up',
      source: { channel: 'cash' },
      lines: [line('@external', 'payable', '-11'), line('acct_c1', 'payable', '11')],
    });
    const list = await as('bob').get(base() + '/entries');
    const e = entryById(list.body.items, id) as Record<string, unknown>;
    expect(e).toMatchObject({ idempotencyKey: 'visible-and-system', reason: 'top-up', source: { channel: 'cash' } });
    const one = await as('bob').get(base() + `/entries/${id}`);
    expect(one.body).toMatchObject({ idempotencyKey: 'visible-and-system', reason: 'top-up', source: { channel: 'cash' } });
    // the system account is still collapsed into Other accounts
    expect(one.body.lines).toEqual([
      { account: 'acct_c1', bucket: 'payable', amountMinor: '11', currency: 'INR' },
      { account: null, bucket: null, label: 'Other accounts', amountMinor: '-11', currency: 'INR' },
    ]);
  });

  test('ledger_read holder sees everything', async () => {
    await scopeIs(byMember);
    const id = await postFree({
      idempotencyKey: 'who-is-on-the-other-side-b',
      reason: 'refund for Customer Two',
      source: { note: 'Customer Two called' },
      lines: [line('acct_c1', 'payable', '-9'), line('acct_c2', 'payable', '9')],
    });
    for (const who of ['carol', 'dave'] as const) {
      const list = await as(who).get(base() + '/entries');
      expect(list.status).toBe(200);
      const mixed = entryById(list.body.items, id) as Record<string, unknown>;
      expect(mixed).toMatchObject({ idempotencyKey: 'who-is-on-the-other-side-b', reason: 'refund for Customer Two', source: { note: 'Customer Two called' } });
      const one = await as(who).get(base() + `/entries/${id}`);
      expect(one.body).toMatchObject({ idempotencyKey: 'who-is-on-the-other-side-b', reason: 'refund for Customer Two', source: { note: 'Customer Two called' } });
      for (const e of list.body.items) for (const f of FREE_TEXT) expect(Object.keys(e)).toContain(f);
    }
  });
});
