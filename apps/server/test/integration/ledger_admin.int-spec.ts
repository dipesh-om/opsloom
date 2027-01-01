import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[integrations] ledger bucket and settings API', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const audit = (action: string) =>
    adminSql<{ data: Record<string, any> }>(`select data from audit_log where workspace_id = $1 and action = $2 order by created_at, id`, [ws, action]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    other = (await makeWorkspace('zed')).id;
    await grantPermissionRole(ws, 'bob', 'bucket_mgr', ['ledger_manage_buckets', 'ledger_read']);
    await grantPermissionRole(ws, 'carol', 'settings_mgr', ['ledger_manage_settings', 'ledger_read']);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'d1','D1',false) on conflict (workspace_id, key) do nothing`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('writes need their own key: ledger_read alone, or the other manage key, is 403', async () => {
    const body = { key: 'x', label: 'X' };
    expect(await as('dave').post(base() + '/buckets').send(body)).toMatchObject({ status: 403, body: { code: 'missing_permission' } });
    expect(await as('carol').post(base() + '/buckets').send(body)).toMatchObject({ status: 403, body: { code: 'missing_permission' } });
    expect(await as('bob').put(base() + '/settings').send({ settlementBucketKey: null, outstandingBucketKeys: [] })).toMatchObject({ status: 403 });
    expect((await as('dave').get(base() + '/settings')).status).toBe(403);
  });

  test('creates a bucket (defaults INR, no negative), audited; duplicate key is 409', async () => {
    const r = await as('bob').post(base() + '/buckets').send({ key: 'payable', label: 'Payable' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ key: 'payable', label: 'Payable', currency: 'INR', allowNegative: false, archived: false });
    const dup = await as('bob').post(base() + '/buckets').send({ key: 'payable', label: 'Again' });
    expect([dup.status, dup.body.details?.reason]).toEqual([409, 'ledger_bucket_key_taken']);
    // the refused insert must not have lost the audit row of the good one, nor left a second bucket
    expect((await audit('ledger.bucket.create')).map((a) => a.data.new.key)).toEqual(['payable']);
    expect((await as('bob').get(base() + '/buckets')).body).toHaveLength(1);
  });

  test('bad create input is 422: key shape, currency, unknown field', async () => {
    for (const bad of [{ key: 'Bad Key', label: 'x' }, { key: 'k', label: '' }, { key: 'k', label: 'x', currency: 'inr' }, { key: 'k', label: 'x', currency: 'XYZ' }, { key: 'k', label: 'x', extra: 1 }]) {
      expect((await as('bob').post(base() + '/buckets').send(bad)).status).toBe(422);
    }
  });

  test('updates label / allowNegative / archived with old and new in the audit; key and currency cannot be sent', async () => {
    const id = (await as('bob').post(base() + '/buckets').send({ key: 'refunds', label: 'Refunds' })).body.id;
    const r = await as('bob').patch(`${base()}/buckets/${id}`).send({ label: 'Refunds 2', allowNegative: true });
    expect(r.body).toMatchObject({ label: 'Refunds 2', allowNegative: true, archived: false });
    const arch = await as('bob').patch(`${base()}/buckets/${id}`).send({ archived: true });
    expect(arch.body.archived).toBe(true);
    expect((await as('bob').patch(`${base()}/buckets/${id}`).send({ key: 'renamed' })).status).toBe(422);
    expect((await as('bob').patch(`${base()}/buckets/${id}`).send({})).status).toBe(422);
    const a = await audit('ledger.bucket.update');
    expect(a[0]!.data).toMatchObject({ old: { label: 'Refunds', allowNegative: false }, new: { label: 'Refunds 2', allowNegative: true } });
    expect(a[1]!.data).toMatchObject({ old: { archived: false }, new: { archived: true } });
  });

  test('a PATCH that changes nothing writes no audit row; PATCH needs ledger_manage_buckets; a non-member is refused', async () => {
    const id = (await as('bob').post(base() + '/buckets').send({ key: 'noop', label: 'Noop' })).body.id;
    const before = (await audit('ledger.bucket.update')).length;
    const r = await as('bob').patch(`${base()}/buckets/${id}`).send({ label: 'Noop', allowNegative: false, archived: false });
    expect([r.status, r.body.label]).toEqual([200, 'Noop']);
    expect((await audit('ledger.bucket.update')).length).toBe(before);
    for (const u of ['dave', 'carol'] as const) expect(await as(u).patch(`${base()}/buckets/${id}`).send({ label: 'x' })).toMatchObject({ status: 403, body: { code: 'missing_permission' } });
    expect((await as('zed').patch(`${base()}/buckets/${id}`).send({ label: 'x' })).status).toBeGreaterThanOrEqual(403);
    expect((await adminSql<{ label: string }>(`select label from ledger_buckets where id = $1`, [id]))[0]!.label).toBe('Noop');
  });

  test('a bucket that holds a balance cannot be archived (409 ledger_bucket_has_balances); empty again, it can', async () => {
    const db = t.app.get(DbService);
    const poster = t.app.get(LedgerPoster);
    const actor: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
    const ctx: TenantContext = { workspaceId: ws, actor, requestId: 'ledger-admin-bal' };
    const id = (await as('bob').post(base() + '/buckets').send({ key: 'held', label: 'Held', allowNegative: true })).body.id;
    await db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: 'bal-1', lines: [{ account: '@external', bucket: 'held', amountMinor: '40' }, { account: 'd1', bucket: 'held', amountMinor: '-40' }] }));
    const r = await as('bob').patch(`${base()}/buckets/${id}`).send({ archived: true });
    expect([r.status, r.body.details?.reason]).toEqual([409, 'ledger_bucket_has_balances']);
    await db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: 'bal-2', lines: [{ account: '@external', bucket: 'held', amountMinor: '-40' }, { account: 'd1', bucket: 'held', amountMinor: '40' }] }));
    expect((await as('bob').patch(`${base()}/buckets/${id}`).send({ archived: true })).body.archived).toBe(true);
  });

  test('unknown, malformed and foreign bucket ids are 404', async () => {
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'theirs','Theirs')`, [other]);
    const foreign = (await adminSql<{ id: string }>(`select id from ledger_buckets where workspace_id = $1`, [other]))[0]!.id;
    for (const id of [foreign, '00000000-0000-4000-8000-000000000000', 'nope']) {
      expect((await as('bob').patch(`${base()}/buckets/${id}`).send({ label: 'x' })).status).toBe(404);
    }
    expect((await adminSql<{ label: string }>(`select label from ledger_buckets where workspace_id = $1`, [other]))[0]!.label).toBe('Theirs');
  });

  test('settings: empty by default; put replaces and audits old and new; bad keys are 409 with a reason', async () => {
    expect((await as('carol').get(base() + '/settings')).body).toEqual({ settlementBucketKey: null, outstandingBucketKeys: [], cutoverAt: null });
    // the cut-over date belongs to POST /ledger/cutover: a put cannot set it (past or future), only repeat what is there
    for (const cutoverAt of ['2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z']) {
      const via = await as('carol').put(base() + '/settings').send({ settlementBucketKey: 'payable', outstandingBucketKeys: ['payable'], cutoverAt });
      expect([via.status, via.body.details?.reason]).toEqual([409, 'ledger_cutover_via_service']);
    }
    expect(await adminSql(`select 1 from ledger_settings where workspace_id = $1`, [ws])).toHaveLength(0);
    const ok = await as('carol').put(base() + '/settings').send({ settlementBucketKey: 'payable', outstandingBucketKeys: ['payable'] });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ settlementBucketKey: 'payable', outstandingBucketKeys: ['payable'], cutoverAt: null });
    const unknown = await as('carol').put(base() + '/settings').send({ settlementBucketKey: 'ghost', outstandingBucketKeys: ['ghost'] });
    expect([unknown.status, unknown.body.details?.reason]).toEqual([409, 'ledger_settings_bucket_unknown']);
    const archived = await as('carol').put(base() + '/settings').send({ settlementBucketKey: null, outstandingBucketKeys: ['refunds'] });
    expect([archived.status, archived.body.details?.reason]).toEqual([409, 'ledger_settings_bucket_unknown']);
    expect((await as('carol').put(base() + '/settings').send({ settlementBucketKey: 'payable', outstandingBucketKeys: [] })).status).toBe(422);
    expect((await as('carol').put(base() + '/settings').send({ outstandingBucketKeys: [] })).status).toBe(422);
    // refused puts changed nothing and wrote no audit row
    expect((await as('carol').get(base() + '/settings')).body.outstandingBucketKeys).toEqual(['payable']);
    const a = await audit('ledger.settings');
    expect(a).toHaveLength(1);
    expect(a[0]!.data).toMatchObject({ old: { settlementBucketKey: null }, new: { settlementBucketKey: 'payable' } });
  });

  test('a bucket named in settings cannot be archived through the API (409 ledger_bucket_in_settings)', async () => {
    const id = (await as('bob').get(base() + '/buckets')).body.find((b: { key: string }) => b.key === 'payable').id;
    const r = await as('bob').patch(`${base()}/buckets/${id}`).send({ archived: true });
    expect([r.status, r.body.details?.reason]).toEqual([409, 'ledger_bucket_in_settings']);
    expect((await as('bob').get(base() + '/buckets')).body.find((b: { key: string }) => b.key === 'payable').archived).toBe(false);
  });

  test('turning allowNegative off while a driver balance is negative is 409 ledger_negative_balances', async () => {
    const db = t.app.get(DbService);
    const poster = t.app.get(LedgerPoster);
    const actor: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
    const ctx: TenantContext = { workspaceId: ws, actor, requestId: 'ledger-admin-neg' };
    const id = (await as('bob').post(base() + '/buckets').send({ key: 'credit', label: 'Credit', allowNegative: true })).body.id;
    await db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: 'neg-1', lines: [{ account: '@external', bucket: 'credit', amountMinor: '50' }, { account: 'd1', bucket: 'credit', amountMinor: '-50' }] }));
    const r = await as('bob').patch(`${base()}/buckets/${id}`).send({ allowNegative: false });
    expect([r.status, r.body.details?.reason]).toEqual([409, 'ledger_negative_balances']);
  });

  describe('archive vs settings race (the guards share-lock each other\'s rows)', () => {
    const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const keep = async () => (await as('carol').get(base() + '/settings')).body as { settlementBucketKey: string | null; outstandingBucketKeys: string[] };

    test('settings saved while an archive of a named bucket is in flight are refused once it commits', async () => {
      await as('bob').post(base() + '/buckets').send({ key: 'race_a', label: 'Race A' });
      const was = await keep();
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'race_a'`, [ws]);
        const put = as('carol').put(base() + '/settings').send({ settlementBucketKey: null, outstandingBucketKeys: [...was.outstandingBucketKeys, 'race_a'] });
        await settle(400); // the PUT is now waiting on the archived bucket's row
        await c.query('commit');
        const r = await put;
        expect([r.status, r.body.details?.reason]).toEqual([409, 'ledger_settings_bucket_unknown']);
      } finally {
        c.release();
      }
      expect((await keep()).outstandingBucketKeys).toEqual(was.outstandingBucketKeys);
    });

    test('an archive started while settings naming the bucket are being saved is refused once they commit', async () => {
      const id = (await as('bob').post(base() + '/buckets').send({ key: 'race_b', label: 'Race B' })).body.id;
      const was = await keep();
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query(`update ledger_settings set outstanding_bucket_keys = $2::text[] where workspace_id = $1`, [ws, [...was.outstandingBucketKeys, 'race_b']]);
        const arch = as('bob').patch(`${base()}/buckets/${id}`).send({ archived: true });
        await settle(400);
        await c.query('commit');
        const r = await arch;
        expect([r.status, r.body.details?.reason]).toEqual([409, 'ledger_bucket_in_settings']);
      } finally {
        c.release();
      }
      expect((await adminSql<{ archived_at: string | null }>(`select archived_at from ledger_buckets where id = $1`, [id]))[0]!.archived_at).toBeNull();
      await adminSql(`update ledger_settings set outstanding_bucket_keys = $2::text[] where workspace_id = $1`, [ws, was.outstandingBucketKeys]);
    });
  });
});
