import { randomUUID } from 'node:crypto';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerAdminService } from '../../src/modules/ledger/ledger-admin.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { LedgerReadService } from '../../src/modules/ledger/ledger-read.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, setRoleKeys } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };

describe('[integrations] ledger account create, summed balances and statement export (PAY-GAP-3)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let ctx: TenantContext;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const line = (account: string, bucket: string, amountMinor: string) => ({ account, bucket, amountMinor });
  const audits = (action: string) => adminSql<{ data: Record<string, unknown>; target_id: string | null }>(`select data, target_id from audit_log where workspace_id = $1 and action = $2 order by created_at, id`, [ws, action]);

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const poster = t.app.get(LedgerPoster);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    other = (await makeWorkspace('zed')).id;
    await grantPermissionRole(ws, 'bob', 'ledger_reader', ['ledger_read']);
    await grantPermissionRole(ws, 'carol', 'settings_mgr', ['ledger_manage_settings', 'ledger_read']);
    ctx = { workspaceId: ws, actor: alice, requestId: `pg3m-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@ext1','Ext 1',true),($1,'@ext2','Ext 2',true),($1,'drv_1','Driver One',false),($1,'drv_2','Driver Two',false),($1,'hub_1','Hub One',false),($1,'big_1','Big 1',false),($1,'big_2','Big 2',false)`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',true),($1,'refunds','Refunds','INR',true)`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'other_only','Other Only',false),($1,'@ext1','Ext',true)`, [other]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',true)`, [other]);
    const octx: TenantContext = { workspaceId: other, actor: { ...alice, userId: SEED.users.zed }, requestId: `pg3m-${randomUUID()}` };
    await db.withTenant(octx, (tx) => poster.post(tx, octx, { idempotencyKey: 'o1', lines: [line('@ext1', 'payable', '-777'), line('other_only', 'payable', '777')] }));
    const post = (p: Parameters<LedgerPoster['post']>[2]) => db.withTenant(ctx, (tx) => poster.post(tx, ctx, p));
    await post({ idempotencyKey: 'm1', lines: [line('@ext1', 'payable', '-1000'), line('drv_1', 'payable', '1000')] });
    await post({ idempotencyKey: 'm2', lines: [line('@ext1', 'payable', '-250'), line('drv_2', 'payable', '250')] });
    await post({ idempotencyKey: 'm2b', lines: [line('@ext1', 'refunds', '-3'), line('hub_1', 'refunds', '3')] });
    await post({ idempotencyKey: 'm3', lines: [line('@ext2', 'refunds', '-5'), line('drv_2', 'refunds', '5')] });
    await post({ idempotencyKey: 'm4', lines: [line('@ext1', 'payable', '-40'), line('hub_1', 'payable', '40')] });
    await post({ idempotencyKey: 'm5', lines: [line('@ext1', 'payable', '-9000000000000000000'), line('big_1', 'payable', '9000000000000000000')] });
    await post({ idempotencyKey: 'm6', lines: [line('@ext2', 'payable', '-9000000000000000000'), line('big_2', 'payable', '9000000000000000000')] });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('POST accounts', () => {
    test('needs ledger_manage_settings: read-only and plain members get 403 and nothing is created', async () => {
      for (const user of ['bob', 'dave'] as const) {
        const r = await as(user).post(base() + '/accounts').send({ key: 'denied_1', label: 'Denied' });
        expect([user, r.status, r.body.code]).toEqual([user, 403, 'missing_permission']);
      }
      expect(await adminSql(`select 1 from ledger_accounts where workspace_id = $1 and key = 'denied_1'`, [ws])).toHaveLength(0);
    });

    test('creates a plain account: 201, listed, system false, no owner link, audit has the key only, never the label', async () => {
      const r = await as('carol').post(base() + '/accounts').send({ key: 'new_1', label: 'New One' });
      expect([r.status, r.body]).toEqual([201, { key: 'new_1', label: 'New One', system: false }]);
      const row = (await adminSql<{ system: boolean; owner_table_id: string | null; owner_row_id: string | null }>(`select system, owner_table_id, owner_row_id from ledger_accounts where workspace_id = $1 and key = 'new_1'`, [ws]))[0]!;
      expect(row).toEqual({ system: false, owner_table_id: null, owner_row_id: null });
      const list = await as('bob').get(base() + '/accounts');
      expect(list.body.items.map((a: { key: string }) => a.key)).toContain('new_1');
      const a = await audits('ledger.account.create');
      expect(a).toHaveLength(1);
      expect(a[0]!.data).toEqual({ new: { key: 'new_1' } });
      expect(JSON.stringify(a[0])).not.toContain('New One');
    });

    test('an existing key is 409 ledger_account_exists and its label is untouched; a system key is refused', async () => {
      const dup = await as('carol').post(base() + '/accounts').send({ key: 'drv_1', label: 'Changed' });
      expect([dup.status, dup.body.details?.reason]).toEqual([409, 'ledger_account_exists']);
      expect((await adminSql<{ label: string }>(`select label from ledger_accounts where workspace_id = $1 and key = 'drv_1'`, [ws]))[0]!.label).toBe('Driver One');
      const sys = await as('carol').post(base() + '/accounts').send({ key: '@mine', label: 'Mine' });
      expect([sys.status, sys.body.details?.reason]).toEqual([422, 'ledger_account_system_key']);
      expect(await adminSql(`select 1 from ledger_accounts where workspace_id = $1 and key = '@mine'`, [ws])).toHaveLength(0);
      expect(await audits('ledger.account.create')).toHaveLength(1);
    });

    test('bad bodies are 422: empty or long key/label, unknown fields (owner link), NUL text', async () => {
      for (const body of [
        { key: '', label: 'x' },
        { key: 'k', label: '' },
        { key: 'k'.repeat(201), label: 'x' },
        { key: 'k', label: 'x'.repeat(201) },
        { key: 'k', label: 'x', ownerTableId: randomUUID() },
        { key: 'k', label: 'x', system: true },
        { key: 'bad\u0000key', label: 'x' },
        { key: 'a,b', label: 'x' },
        { key: ' lead', label: 'x' },
        { key: 'trail ', label: 'x' },
        { label: 'x' },
      ]) {
        const r = await as('carol').post(base() + '/accounts').send(body);
        expect([JSON.stringify(body).slice(0, 40), r.status]).toEqual([JSON.stringify(body).slice(0, 40), 422]);
      }
    });

    test('tenant scoped: the same key can exist in another workspace; a member of neither cannot create; API key refused', async () => {
      const mine = await as('zed').post(`/v1/workspaces/${other}/ledger/accounts`).send({ key: 'new_1', label: 'Zed copy' });
      expect([mine.status, mine.body.system]).toEqual([201, false]); // owner holds the gate implicitly; no clash with ws
      expect((await as('carol').post(`/v1/workspaces/${other}/ledger/accounts`).send({ key: 'x_1', label: 'x' })).status).toBeGreaterThanOrEqual(403);
      const minted = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'pg3m-create', scopes: ['rows:read'] });
      const r = await http().post(base() + '/accounts').set({ authorization: `Bearer ${minted.body.key}` }).send({ key: 'viakey', label: 'x' });
      expect(r.status).toBe(403);
      expect(await adminSql(`select 1 from ledger_accounts where workspace_id = $1 and key = 'viakey'`, [ws])).toHaveLength(0);
    });
  });

  test('POST accounts: validation runs after the permission check (403 first); a comma key is refused server side too', async () => {
    for (const body of [{ key: '@sys', label: 'x' }, { key: 'nul\u0000', label: 'x' }, { key: 'ok_but_denied', label: 'x' }]) {
      const r = await as('bob').post(base() + '/accounts').send(body);
      expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
    }
    const svc = t.app.get(LedgerAdminService);
    await expect(svc.createAccount({ ...ctx, actor: { ...alice, userId: SEED.users.carol, roles: ['member'] } }, { key: 'a,b', label: 'x' })).rejects.toMatchObject({ details: { reason: 'ledger_key_invalid' } });
    expect(await adminSql(`select 1 from ledger_accounts where workspace_id = $1 and key in ('a,b','ok_but_denied')`, [ws])).toHaveLength(0);
  });

  describe('GET balances/summary', () => {
    const get = (user: 'alice' | 'bob' | 'carol' | 'dave', q: Record<string, string> = {}) => as(user).get(base() + '/balances/summary').query(q);

    test('default: non-system accounts only, summed per bucket as strings, bigint safe', async () => {
      const r = await get('bob');
      expect(r.status).toBe(200);
      expect(r.body).toEqual([
        { bucket: 'payable', currency: 'INR', totalMinor: '18000000000000001290', accountCount: 5, scope: 'all' },
        { bucket: 'refunds', currency: 'INR', totalMinor: '8', accountCount: 2, scope: 'all' },
      ]);
    });

    test('bucket, explicit accounts, prefix and includeSystem narrow or widen the selection', async () => {
      expect((await get('bob', { bucket: 'refunds' })).body).toEqual([{ bucket: 'refunds', currency: 'INR', totalMinor: '8', accountCount: 2, scope: 'all' }]);
      expect((await get('bob', { accounts: 'drv_1,drv_2' })).body).toEqual([
        { bucket: 'payable', currency: 'INR', totalMinor: '1250', accountCount: 2, scope: 'all' },
        { bucket: 'refunds', currency: 'INR', totalMinor: '5', accountCount: 1, scope: 'all' },
      ]);
      expect((await get('bob', { prefix: 'drv_', bucket: 'payable' })).body).toEqual([{ bucket: 'payable', currency: 'INR', totalMinor: '1250', accountCount: 2, scope: 'all' }]);
      expect((await get('bob', { prefix: 'zzz' })).body).toEqual([]);
      // an explicit list is used as given: a system account is included and includeSystem is ignored
      expect((await get('bob', { accounts: '@ext2', bucket: 'refunds' })).body).toEqual([{ bucket: 'refunds', currency: 'INR', totalMinor: '-5', accountCount: 1, scope: 'all' }]);
      const all = await get('bob', { includeSystem: 'true', bucket: 'payable' });
      expect(all.body).toEqual([{ bucket: 'payable', currency: 'INR', totalMinor: '0', accountCount: 7, scope: 'all' }]);
    });

    test('bad filters: unknown account or bucket 404, accounts with prefix 422, unknown param 422, too many accounts 422', async () => {
      expect((await get('bob', { accounts: 'drv_1,nobody' })).status).toBe(404);
      expect((await get('bob', { bucket: 'nope' })).status).toBe(404);
      expect((await get('bob', { accounts: 'drv_1', prefix: 'drv' })).status).toBe(422);
      expect((await get('bob', { acounts: 'drv_1' })).status).toBe(422);
      expect((await get('bob', { accounts: Array.from({ length: 101 }, (_, i) => `a${i}`).join(',') })).status).toBe(422);
      expect((await get('bob', { accounts: 'other_only' })).status).toBe(404); // another workspace's key
    });

    test('permission, tenant and API key: no ledger_read is 403 with no amounts; other workspace amounts never mix in; keys refused', async () => {
      const denied = await get('dave');
      expect([denied.status, denied.body.code]).toEqual([403, 'missing_permission']);
      expect(JSON.stringify(denied.body)).not.toMatch(/totalMinor|1250/);
      expect(JSON.stringify((await get('bob', { includeSystem: 'true' })).body)).not.toContain('777');
      const minted = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'pg3m-probe', scopes: ['rows:read'] });
      const r = await http().get(base() + '/balances/summary').set({ authorization: `Bearer ${minted.body.key}` });
      expect(r.status).toBe(403);
    });
  });

  describe('GET accounts/:key/statement/export', () => {
    const url = (key: string) => `${base()}/accounts/${key}/statement/export`;
    const csv = (user: 'alice' | 'bob' | 'carol' | 'dave', key: string, q: Record<string, string> = {}) => as(user).get(url(key)).query(q).buffer(true).parse((res, cb) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (s += c));
      res.on('end', () => cb(null, s));
    });

    test('streams text/csv with a header, one line per statement line, no-store, filename without the account key', async () => {
      const r = await csv('bob', 'drv_2');
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toMatch(/^text\/csv/);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['content-disposition']).toMatch(/^attachment; filename="ledger-statement-\d{8}\.csv"$/);
      const lines = (r.body as string).trimEnd().split('\r\n');
      expect(lines[0]).toBe('Seq,Effective at,Kind,Entry,Bucket,Currency,Amount (minor),Running (minor),Tag');
      expect(lines).toHaveLength(3);
      const cells = lines.slice(1).map((l) => l.split(','));
      expect(cells.map((c) => [c[4], c[6], c[7]])).toEqual([['payable', '250', '250'], ['refunds', '5', '5']]);
      expect(lines.join('\n')).not.toContain('drv_2');
    });

    test('same filters as the statement: bucket and period; the export matches the statement lines', async () => {
      const st = await as('bob').get(`${base()}/accounts/drv_2/statement`).query({ bucket: 'payable' });
      const r = await csv('bob', 'drv_2', { bucket: 'payable' });
      const rows = (r.body as string).trimEnd().split('\r\n').slice(1).map((l) => l.split(','));
      expect(rows.map((c) => [c[0], c[6], c[7]])).toEqual(st.body.items.map((i: { seq: string; amountMinor: string; runningMinor: string }) => [i.seq, i.amountMinor, i.runningMinor]));
      const future = await csv('bob', 'drv_2', { from: '2999-01-01T00:00:00Z' });
      expect((future.body as string).trimEnd().split('\r\n')).toHaveLength(3); // header and one opening row per bucket, no lines
      expect((await csv('bob', 'drv_2', { from: '2999-01-02T00:00:00Z', to: '2999-01-01T00:00:00Z' })).status).toBe(422);
    });

    test('errors are normal responses before any byte: no permission 403 (no amounts), unknown or foreign account 404, strict query 422, API key 403', async () => {
      const denied = await csv('dave', 'drv_2');
      expect([denied.status, denied.headers['content-type']]).toEqual([403, expect.stringMatching(/json/)]);
      expect((await csv('bob', 'nobody')).status).toBe(404);
      expect((await csv('bob', 'other_only')).status).toBe(404);
      expect((await csv('bob', 'drv_2', { bucket: 'nope' })).status).toBe(404);
      expect((await csv('bob', 'drv_2', { limit: '5' })).status).toBe(422);
      const minted = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'pg3m-probe2', scopes: ['rows:read'] });
      expect((await http().get(url('drv_2')).set({ authorization: `Bearer ${minted.body.key}` })).status).toBe(403);
    });

    test('audit: an export writes one ledger.statement.export row with counts only, the account id as target', async () => {
      const before = (await audits('ledger.statement.export')).length;
      expect((await csv('bob', 'drv_2', { bucket: 'payable' })).status).toBe(200);
      const a = await audits('ledger.statement.export');
      expect(a).toHaveLength(before + 1);
      const mine = a[a.length - 1]!;
      expect(mine.data).toEqual({ filters: 1, rows: 1 });
      const acct = (await adminSql<{ id: string }>(`select id from ledger_accounts where workspace_id = $1 and key = 'drv_2'`, [ws]))[0]!.id;
      expect(mine.target_id).toBe(acct);
      expect(JSON.stringify(a.map((x) => x.data))).not.toMatch(/drv_|250|1000/);
    });

    test('batches re-authorize: revoking ledger_read between batches stops the export and audits the partial rows', async () => {
      const reads = t.app.get(LedgerReadService);
      const had = (await audits('ledger.statement.export')).length;
      const gen = reads.statementCsvChunks({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users.bob, roles: ['member'], attributes: {} }, requestId: `pg3m-${randomUUID()}` }, 'drv_2', {}, 1);
      const first = await gen.next();
      expect(first.done).toBe(false);
      expect(String(first.value)).toContain('Seq,');
      await setRoleKeys(ws, 'bob', []);
      await expect(gen.next()).rejects.toMatchObject({ code: 'missing_permission' });
      await setRoleKeys(ws, 'bob', ['ledger_reader']);
      const a = await audits('ledger.statement.export');
      expect(a).toHaveLength(had + 1);
      expect(a[a.length - 1]!.data).toEqual({ filters: 0, rows: 1, complete: false });
    });

    test('batches of 1 and 500 agree with the statement: running totals per bucket continue across interleaved buckets', async () => {
      const reads = t.app.get(LedgerReadService);
      const c: TenantContext = { workspaceId: ws, actor: alice, requestId: `pg3m-${randomUUID()}` };
      const mid = (await adminSql<{ t: string }>(`select to_char(effective_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t from ledger_entries where workspace_id = $1 and idempotency_key = 'm2b'`, [ws]))[0]!.t;
      const cases: Record<string, string>[] = [{}, { bucket: 'payable' }, { bucket: 'refunds' }, { from: mid }];
      for (const q of cases) {
        let small = '';
        for await (const chunk of reads.statementCsvChunks(c, '@ext1', q, 1)) small += chunk;
        let big = '';
        for await (const chunk of reads.statementCsvChunks(c, '@ext1', q, 500)) big += chunk;
        expect([JSON.stringify(q), small]).toEqual([JSON.stringify(q), big]);
        const all = small.trimEnd().split('\r\n').slice(1).map((l) => l.split(','));
        const rows = all.filter((r) => r[2] !== 'opening balance');
        // with from: one opening row per bucket carrying its opening; without: none
        expect(all.filter((r) => r[2] === 'opening balance').map((r) => [r[4], r[7]])).toEqual(q.from ? (await as('alice').get(`${base()}/accounts/@ext1/statement`).query({ ...q, limit: 100 })).body.buckets.map((x: { bucket: string; openingMinor: string }) => [x.bucket, x.openingMinor]) : []);
        const st = await as('alice').get(`${base()}/accounts/@ext1/statement`).query({ ...q, limit: 100 });
        expect(st.body.nextCursor).toBeNull();
        expect(rows.map((r) => [r[4], r[6], r[7]])).toEqual(st.body.items.map((i: { bucket: string; amountMinor: string; runningMinor: string }) => [i.bucket, i.amountMinor, i.runningMinor]));
        for (const b of st.body.buckets as { bucket: string; closingMinor: string }[]) expect(rows.filter((r) => r[4] === b.bucket).pop()![7]).toBe(b.closingMinor);
      }
      // the cases really differ: a bucket filter drops lines, and the unfiltered export interleaves both buckets
      const all = (await as('alice').get(`${base()}/accounts/@ext1/statement`).query({ limit: 100 })).body.items.map((i: { bucket: string }) => i.bucket);
      expect(new Set(all)).toEqual(new Set(['payable', 'refunds']));
      expect(all.indexOf('refunds')).toBeGreaterThan(0);
      expect(all.lastIndexOf('payable')).toBeGreaterThan(all.indexOf('refunds'));
      expect((await as('alice').get(`${base()}/accounts/@ext1/statement`).query({ bucket: 'payable', limit: 100 })).body.items.length).toBeLessThan(all.length);
    });

    test('statementPage is repeatable: a re-run of the same input gives the same output and never advances the input carry', async () => {
      const db = t.app.get(DbService);
      const reads = t.app.get(LedgerReadService) as unknown as { statementPage: (tx: unknown, ws: string, carry: unknown, q: object, limit: number, cursor: null, key: string) => Promise<{ items: { runningMinor: string }[]; carry: { running: Map<string, bigint> } }> };
      const c: TenantContext = { workspaceId: ws, actor: alice, requestId: `pg3m-${randomUUID()}` };
      const acct = (await adminSql<{ id: string }>(`select id from ledger_accounts where workspace_id = $1 and key = 'drv_2'`, [ws]))[0]!.id;
      const carry = { accountId: acct, label: 'x', bucketId: null, buckets: [], running: new Map<string, bigint>([['payable', 10n]]) };
      const run = () => db.withTenant(c, (tx) => reads.statementPage(tx, ws, carry, {}, 50, null, 'drv_2'));
      const a = await run();
      const b = await run();
      expect(a.items.map((i) => i.runningMinor)).toEqual(['260', '5']);
      expect(b.items).toEqual(a.items);
      expect([...carry.running]).toEqual([['payable', 10n]]);
      expect([...a.carry.running].sort()).toEqual([['payable', 260n], ['refunds', 5n]]);
    });
  });
});
