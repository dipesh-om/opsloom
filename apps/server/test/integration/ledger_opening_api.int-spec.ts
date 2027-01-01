import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
const minutesAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();

describe('[integrations] ledger openings API (recompute, drift list, drift review)', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let other: string;
  let ctx: TenantContext;
  let n = 0;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const audit = (action: string) => adminSql<{ target_id: string; data: Record<string, any> }>(`select target_id, data from audit_log where workspace_id = $1 and action = $2 order by created_at, id`, [ws, action]);
  const driftLine = async (account: string): Promise<string> =>
    (
      await adminSql<{ id: string }>(
        `select l.id from ledger_lines l join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
          where l.workspace_id = $1 and a.key = $2 and l.tag = 'opening_drift' order by l.id desc limit 1`,
        [ws, account],
      )
    )[0]!.id;

  /** A driver with imported history (a historical entry against @external). */
  const driver = async (history: string | null): Promise<string> => {
    const key = `drv_${++n}`;
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,$2,$2,false)`, [ws, key]);
    if (history !== null) {
      await db.withTenant(ctx, async (tx) => {
        const e = await sql<{ id: string }>`insert into ledger_entries (workspace_id, seq, kind, idempotency_key, request_hash, effective_at, historical, source, posted_by)
          values (${ws}, 0, 'posting', ${'hist:' + key}, 'h', ${minutesAgo(600)}::timestamptz, true, '{}', ${alice.userId}) returning id`.execute(tx);
        await sql`insert into ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency)
          select ${ws}, ${e.rows[0]!.id}, a.id, b.id, x.amt, 'INR' from (values (${key}, ${history}::bigint), ('@external', (-${history}::bigint))) x(k, amt)
            join ledger_accounts a on a.workspace_id = ${ws} and a.key = x.k, ledger_buckets b where b.workspace_id = ${ws} and b.key = 'payable'`.execute(tx);
      });
    }
    return key;
  };
  const recompute = (user: 'alice' | 'bob' | 'carol' | 'dave', body: Record<string, unknown>) => as(user).post(base() + '/openings/recompute').send(body);

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    other = (await makeWorkspace('zed')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-openapi-${randomUUID()}` };
    await grantPermissionRole(ws, 'bob', 'reader', ['ledger_read']);
    await grantPermissionRole(ws, 'carol', 'settings_mgr', ['ledger_manage_settings', 'ledger_read']);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('recompute needs ledger_manage_settings; ledger_read alone and no permission are 403; another workspace cannot see it', async () => {
    const d = await driver('100');
    const body = { account: d, asOf: minutesAgo(10), displayedMinor: '150', expectedGeneration: 0 };
    for (const u of ['bob', 'dave'] as const) expect(await recompute(u, body)).toMatchObject({ status: 403, body: { code: 'missing_permission' } });
    expect([403, 404]).toContain((await as('zed').post(base() + '/openings/recompute').send(body)).status);
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and kind = 'opening'`, [ws])).toHaveLength(0);
  });

  test('recompute: result, drift, audit; the same body again is unchanged; a stale generation is 409 opening_stale', async () => {
    const d = await driver('1000');
    const body = { account: d, asOf: minutesAgo(10), displayedMinor: '1250', expectedGeneration: 0 };
    const r = await recompute('carol', body);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ generation: 1, unchanged: false, historyMinor: '1000', liveMinor: '0', driftMinor: '250' });
    expect(r.body.entryId).toEqual(expect.any(String));
    const again = await recompute('carol', { ...body, expectedGeneration: 1 });
    expect(again.body).toMatchObject({ generation: 1, unchanged: true, entryId: r.body.entryId, sourceHash: r.body.sourceHash });
    const stale = await recompute('carol', { ...body, displayedMinor: '1300', expectedGeneration: 0 });
    expect([stale.status, stale.body.details?.reason]).toEqual([409, 'opening_stale']);
    expect((await audit('ledger.opening.recompute')).some((a) => a.data.account === d && a.data.driftMinor === '250')).toBe(true);
  });

  test('bad bodies are 422: a float, an unknown field, a negative generation, a missing field', async () => {
    const d = await driver('10');
    const ok = { account: d, asOf: minutesAgo(10), displayedMinor: '10', expectedGeneration: 0 };
    for (const bad of [{ ...ok, displayedMinor: '10.5' }, { ...ok, extra: 1 }, { ...ok, expectedGeneration: -1 }, { account: d }, { ...ok, asOf: 'yesterday' }]) {
      expect((await recompute('carol', bad)).status).toBe(422);
    }
  });

  test('the drift list shows live drift lines with filters and cursor; a recompute replaces the line; no-history openings have their own list', async () => {
    const a = await driver('500');
    const b = await driver('500');
    await recompute('carol', { account: a, asOf: minutesAgo(10), displayedMinor: '560', expectedGeneration: 0 });
    await recompute('carol', { account: b, asOf: minutesAgo(10), displayedMinor: '540', expectedGeneration: 0 });
    const all = (await as('bob').get(base() + '/opening-drift?account=' + a)).body;
    expect(all.items).toHaveLength(1);
    expect(all.items[0]).toMatchObject({ kind: 'drift', account: a, bucket: 'payable', amountMinor: '60', currency: 'INR', generation: 1, review: null });
    // a new generation replaces the line: only the live one is listed
    await recompute('carol', { account: a, asOf: minutesAgo(5), displayedMinor: '570', expectedGeneration: 1 });
    const after = (await as('bob').get(base() + '/opening-drift?account=' + a)).body;
    expect(after.items.map((i: any) => [i.generation, i.amountMinor])).toEqual([[2, '70']]);
    // page of one, then the rest
    const first = (await as('bob').get(base() + '/opening-drift?limit=1')).body;
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (await as('bob').get(base() + `/opening-drift?limit=100&before=${encodeURIComponent(first.nextCursor)}`)).body;
    expect(second.items.every((i: any) => i.seq < first.items[0].seq)).toBe(true);
    expect((await as('bob').get(base() + '/opening-drift?before=garbage')).status).toBeGreaterThanOrEqual(400);
    // a window that excludes the as-of
    expect((await as('bob').get(base() + `/opening-drift?account=${a}&to=${encodeURIComponent(minutesAgo(60))}`)).body.items).toHaveLength(0);
    // no history
    const nh = await driver(null);
    const r = await recompute('carol', { account: nh, asOf: minutesAgo(10), displayedMinor: '300', expectedGeneration: 0, noHistory: true, split: [{ bucket: 'payable', amountMinor: '300' }] });
    expect(r.status).toBe(200);
    const list = (await as('bob').get(base() + '/opening-drift?kind=no_history')).body;
    expect(list.items).toEqual([expect.objectContaining({ kind: 'no_history', account: nh, lineId: null, amountMinor: '300', generation: 1 })]);
    expect((await as('bob').get(base() + `/opening-drift?account=${nh}`)).body.items).toHaveLength(0);
    expect((await as('dave').get(base() + '/opening-drift')).status).toBe(403);
  });

  test('acknowledge: needs manage_settings and a note; once per line; audited once; shows in the list and filters', async () => {
    const d = await driver('100');
    await recompute('carol', { account: d, asOf: minutesAgo(10), displayedMinor: '140', expectedGeneration: 0 });
    const line = await driftLine(d);
    const url = `${base()}/opening-drift/${line}/acknowledge`;
    expect(await as('bob').post(url).send({ note: 'checked' })).toMatchObject({ status: 403, body: { code: 'missing_permission' } });
    expect((await as('carol').post(url).send({})).status).toBe(422);
    expect((await as('carol').post(url).send({ note: '' })).status).toBe(422);
    const ok = await as('carol').post(url).send({ note: 'matches the old statement' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ lineId: line, reviewedBy: SEED.users.carol, note: 'matches the old statement' });
    const same = await as('alice').post(url).send({ note: 'matches the old statement' });
    expect([same.status, same.body]).toEqual([200, ok.body]);
    const other = await as('alice').post(url).send({ note: 'something else' });
    expect([other.status, other.body.details?.reason]).toEqual([409, 'already_reviewed']);
    expect(JSON.stringify(other.body)).not.toContain('matches the old statement');
    expect((await audit('ledger.drift.review')).filter((a) => a.target_id === line)).toHaveLength(1);
    const listed = (await as('bob').get(base() + `/opening-drift?account=${d}`)).body.items[0];
    expect(listed.review).toMatchObject({ note: 'matches the old statement' });
    expect((await as('bob').get(base() + `/opening-drift?account=${d}&acknowledged=false`)).body.items).toHaveLength(0);
    expect((await as('bob').get(base() + `/opening-drift?account=${d}&acknowledged=true`)).body.items).toHaveLength(1);
  });

  test('amounts above the bigint range are a 422, not a server error', async () => {
    const d = await driver('100');
    for (const displayedMinor of ['9999999999999999999', '-9999999999999999999', '9223372036854775808']) {
      expect((await recompute('carol', { account: d, asOf: minutesAgo(10), displayedMinor, expectedGeneration: 0 })).status).toBe(422);
    }
    const split = await recompute('carol', { account: d, asOf: minutesAgo(10), displayedMinor: '1', expectedGeneration: 0, noHistory: true, split: [{ bucket: 'payable', amountMinor: '9223372036854775808' }] });
    expect(split.status).toBe(422);
  });

  test('acknowledge: unknown, malformed, other-workspace and non-drift line ids are 404; a reversed opening\'s line is 409', async () => {
    const d = await driver('100');
    await recompute('carol', { account: d, asOf: minutesAgo(10), displayedMinor: '140', expectedGeneration: 0 });
    const line = await driftLine(d);
    for (const id of [randomUUID(), 'not-a-uuid']) expect((await as('carol').post(`${base()}/opening-drift/${id}/acknowledge`).send({ note: 'x' })).status).toBe(404);
    const plain = (await adminSql<{ id: string }>(`select l.id from ledger_lines l where l.workspace_id = $1 and l.tag is null limit 1`, [ws]))[0]!.id;
    expect((await as('carol').post(`${base()}/opening-drift/${plain}/acknowledge`).send({ note: 'x' })).status).toBe(404);
    expect([403, 404]).toContain((await as('zed').post(`/v1/workspaces/${other}/ledger/opening-drift/${line}/acknowledge`).send({ note: 'x' })).status);
    expect(await adminSql(`select 1 from ledger_drift_reviews where workspace_id = $1`, [other])).toHaveLength(0);
    // a newer generation reverses the old opening: its drift line can no longer be acknowledged
    await recompute('carol', { account: d, asOf: minutesAgo(5), displayedMinor: '150', expectedGeneration: 1 });
    const stale = await as('carol').post(`${base()}/opening-drift/${line}/acknowledge`).send({ note: 'late' });
    expect([stale.status, stale.body.details?.reason]).toEqual([409, 'ledger_drift_not_live']);
  });
});
