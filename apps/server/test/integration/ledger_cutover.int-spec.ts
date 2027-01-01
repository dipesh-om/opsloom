import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { PlatformError } from '../../src/common/errors';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerOpeningService } from '../../src/modules/ledger/ledger-opening.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
const minutesAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('[integrations] ledger cut-over (quiesce, final dry run, freeze)', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let opening: LedgerOpeningService;
  let ws: string;
  let ctx: TenantContext;
  let n = 0;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const audit = (action: string) => adminSql<{ data: Record<string, any> }>(`select data from audit_log where workspace_id = $1 and action = $2 order by created_at, id`, [ws, action]);
  const cutoverAt = async (): Promise<string | null> => (await adminSql<{ c: string | null }>(`select cutover_at::text c from ledger_settings where workspace_id = $1`, [ws]))[0]?.c ?? null;
  const recompute = (body: Record<string, unknown>) => as('carol').post(base() + '/openings/recompute').send(body);
  const cut = (user: 'alice' | 'bob' | 'carol' | 'dave' | 'zed', body: Record<string, unknown> = {}) => as(user).post(base() + '/cutover').send(body);
  const reasonOf = (e: unknown): string | undefined => (e instanceof PlatformError ? ((e.details as { reason?: string } | undefined)?.reason ?? e.code) : undefined);

  /** A new workspace per test: a cut-over is final. */
  const fresh = async (): Promise<void> => {
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-cutover-${randomUUID()}` };
    await grantPermissionRole(ws, 'bob', 'reader', ['ledger_read']);
    await grantPermissionRole(ws, 'carol', 'settings_mgr', ['ledger_manage_settings', 'ledger_read']);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
  };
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
  const livePost = (account: string, amountMinor: string, key = randomUUID()) =>
    db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: key, effectiveAt: new Date(), lines: [{ account: '@external', bucket: 'payable', amountMinor: String(-BigInt(amountMinor)) }, { account, bucket: 'payable', amountMinor }] }));

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster();
    opening = new LedgerOpeningService(poster);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('refused while a live posting landed after the last recompute; allowed after a fresh recompute; nothing is set by a refusal', async () => {
    await fresh();
    const d = await driver('1000');
    const first = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '1250', expectedGeneration: 0 });
    expect(first.status).toBe(200);
    await livePost(d, '30');
    const refused = await cut('carol');
    expect([refused.status, refused.body.details?.reason]).toEqual([409, 'cutover_opening_stale']);
    expect(refused.body.details.accounts).toEqual([expect.objectContaining({ account: d, generation: 1, reason: 'opening_source_changed' })]);
    expect(await cutoverAt()).toBeNull();
    expect(await audit('ledger.cutover')).toHaveLength(0);
    // a recompute that sees the posting (the same displayed figure, now with the extra live line) makes the final check pass
    const again = await recompute({ account: d, asOf: minutesAgo(5), displayedMinor: '1250', expectedGeneration: 1 });
    expect(again.body).toMatchObject({ generation: 2, unchanged: false });
    const ok = await cut('carol');
    expect([ok.status, ok.body.alreadyCutOver, ok.body.accountsChecked]).toEqual([200, false, 1]);
    expect(await cutoverAt()).not.toBeNull();
  });

  test('success: result, audit; repeating is a no-op; another instant is cutover_frozen; the PUT and the database cannot move it', async () => {
    await fresh();
    const d = await driver('500');
    await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '560', expectedGeneration: 0 });
    const ok = await cut('carol');
    expect(ok.status).toBe(200);
    const at = ok.body.cutoverAt;
    expect(ok.body).toMatchObject({ alreadyCutOver: false, accountsChecked: 1 });
    const a = await audit('ledger.cutover');
    expect(a).toHaveLength(1);
    expect(a[0]!.data).toMatchObject({ old: null, cutoverAt: at, accounts: [d] });
    expect((await cut('carol')).body).toEqual({ cutoverAt: at, alreadyCutOver: true, accountsChecked: 0 });
    expect((await cut('carol', { at })).body.alreadyCutOver).toBe(true);
    const moved = await cut('carol', { at: minutesAgo(60) });
    expect([moved.status, moved.body.details?.reason]).toEqual([409, 'cutover_frozen']);
    const put = await as('carol').put(base() + '/settings').send({ settlementBucketKey: 'payable', outstandingBucketKeys: ['payable'], cutoverAt: null });
    expect([put.status, put.body.details?.reason]).toEqual([409, 'ledger_cutover_via_service']);
    // absent means unchanged: the buckets can still be edited after the cut-over
    const absent = await as('carol').put(base() + '/settings').send({ settlementBucketKey: 'payable', outstandingBucketKeys: ['payable'] });
    expect([absent.status, absent.body.cutoverAt]).toEqual([200, expect.stringContaining('T')]);
    const same = await as('carol').put(base() + '/settings').send({ settlementBucketKey: 'payable', outstandingBucketKeys: ['payable'], cutoverAt: at });
    expect(same.status).toBe(200);
    await expect(adminSql(`update ledger_settings set cutover_at = null where workspace_id = $1`, [ws])).rejects.toThrow(/cutover_frozen/);
    expect((await audit('ledger.cutover')).length).toBe(1);
  });

  test('after the cut-over: no recompute, no reversal of an opening (poster or manual route); ordinary postings and reversals continue', async () => {
    await fresh();
    const d = await driver('100');
    const r = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '140', expectedGeneration: 0 });
    expect((await cut('carol')).status).toBe(200);
    const again = await recompute({ account: d, asOf: minutesAgo(5), displayedMinor: '150', expectedGeneration: 1 });
    expect([again.status, again.body.details?.reason]).toEqual([409, 'opening_after_cutover']);
    const other = await driver('10');
    const noOpening = await recompute({ account: other, asOf: minutesAgo(5), displayedMinor: '20', expectedGeneration: 0 });
    expect([noOpening.status, noOpening.body.details?.reason]).toEqual([409, 'opening_after_cutover']);
    const rev = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: r.body.entryId, idempotencyKey: `undo-${d}`, reason: 'undo' })).catch((e) => e);
    expect(reasonOf(rev)).toBe('opening_after_cutover');
    expect((await adminSql(`select 1 from ledger_entries where workspace_id = $1 and reverses = $2`, [ws, r.body.entryId]))).toHaveLength(0);
    const posted = await livePost(d, '7');
    const reversed = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: posted.entry.id, idempotencyKey: `undo-live-${d}`, reason: 'undo' }));
    expect(reversed.entry.kind).toBe('reversal');
  });

  test('a no-history opening is checked from its stored split: fresh until a live posting lands', async () => {
    await fresh();
    const d = await driver(null);
    const made = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '300', expectedGeneration: 0, noHistory: true, split: [{ bucket: 'payable', amountMinor: '300' }] });
    expect(made.status).toBe(200);
    expect((await db.withTenant(ctx, (tx) => opening.dryRun(tx, ws, d)))).toMatchObject({ fresh: true, generation: 1 });
    await livePost(d, '5');
    expect((await db.withTenant(ctx, (tx) => opening.dryRun(tx, ws, d)))).toMatchObject({ fresh: false, reason: 'opening_source_changed' });
    expect((await cut('carol')).body.details.accounts).toEqual([expect.objectContaining({ account: d })]);
  });

  test('an opening without stored inputs counts as stale', async () => {
    await fresh();
    const d = await driver('100');
    await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '120', expectedGeneration: 0 });
    await adminSql(`alter table ledger_entries disable trigger user`);
    try {
      await adminSql(`update ledger_entries set source = '{}' where workspace_id = $1 and kind = 'opening'`, [ws]);
    } finally {
      await adminSql(`alter table ledger_entries enable trigger user`);
    }
    const r = await cut('carol');
    expect(r.body.details.accounts).toEqual([expect.objectContaining({ account: d, reason: 'opening_inputs_missing' })]);
  });

  test('a posting in flight holds the cut-over until it commits, and the cut-over then sees it (no posting slips behind the check)', async () => {
    await fresh();
    const d = await driver('1000');
    await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '1100', expectedGeneration: 0 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let posted!: () => void;
    const inFlight = new Promise<void>((r) => (posted = r));
    const writer = db.withTenant(ctx, async (tx) => {
      await poster.post(tx, ctx, { idempotencyKey: randomUUID(), effectiveAt: new Date(), lines: [{ account: '@external', bucket: 'payable', amountMinor: '-9' }, { account: d, bucket: 'payable', amountMinor: '9' }] });
      posted();
      await gate;
    });
    await inFlight;
    let done = false;
    const cutting = cut('carol').then((r) => ((done = true), r));
    await sleep(600);
    expect(done).toBe(false);
    release();
    await writer;
    const r = await cutting;
    expect([r.status, r.body.details?.reason]).toEqual([409, 'cutover_opening_stale']);
    expect(await cutoverAt()).toBeNull();
  });

  test('an opening that commits while the cut-over is starting is not missed: the cut-over refuses and sets nothing', async () => {
    await fresh();
    const a = await driver('100');
    const late = await driver('200');
    await recompute({ account: a, asOf: minutesAgo(10), displayedMinor: '120', expectedGeneration: 0 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let posted!: () => void;
    const inFlight = new Promise<void>((r) => (posted = r));
    // the opening of `late` is written but not committed: the cut-over cannot see it when it first lists the accounts, then queues behind it at the quiesce
    const writer = db.withTenant(ctx, async (tx) => {
      await opening.recompute(tx, ctx, { account: late, asOf: minutesAgo(10), displayedMinor: '230', expectedGeneration: 0 });
      posted();
      await gate;
    });
    await inFlight;
    let done = false;
    const cutting = cut('carol').then((r) => ((done = true), r));
    await sleep(600);
    expect(done).toBe(false);
    release();
    await writer;
    const r = await cutting;
    expect([r.status, r.body.details?.reason, r.body.details?.accounts]).toEqual([409, 'cutover_accounts_changed', [late]]);
    expect(await cutoverAt()).toBeNull();
    expect((await cut('carol')).body.accountsChecked).toBe(2);
  });

  test('no live openings: nothing to check, the date is set; settings are required; the future is refused', async () => {
    await fresh();
    for (const ms of [3_600_000, 60_000, 5_000]) {
      const future = await cut('carol', { at: new Date(Date.now() + ms).toISOString() });
      expect([future.status, future.body.details?.reason]).toEqual([422, 'effective_at_invalid']);
    }
    expect(await cutoverAt()).toBeNull();
    expect((await cut('carol', { at: 'yesterday' })).status).toBe(422);
    expect((await cut('carol', { nope: 1 })).status).toBe(422);
    const ok = await cut('carol');
    expect(ok.body).toMatchObject({ alreadyCutOver: false, accountsChecked: 0 });
    // the default instant is the database's clock
    const [{ drift }] = await adminSql<{ drift: string }>(`select abs(extract(epoch from (cutover_at - now())))::text drift from ledger_settings where workspace_id = $1`, [ws]);
    expect(Number(drift)).toBeLessThan(30);
    await fresh();
    await adminSql(`delete from ledger_settings where workspace_id = $1`, [ws]);
    const none = await cut('carol');
    expect([none.status, none.body.details?.reason]).toEqual([409, 'opening_settings_missing']);
  });

  test('permissions and tenancy: ledger_read alone and no permission are 403; another workspace cannot cut this one over', async () => {
    await fresh();
    for (const u of ['bob', 'dave'] as const) expect(await cut(u)).toMatchObject({ status: 403, body: { code: 'missing_permission' } });
    expect([403, 404]).toContain((await cut('zed')).status);
    expect(await cutoverAt()).toBeNull();
    expect(await audit('ledger.cutover')).toHaveLength(0);
    const other = (await makeWorkspace('zed')).id;
    expect((await adminSql(`select 1 from ledger_settings where workspace_id = $1 and cutover_at is not null`, [other]))).toHaveLength(0);
  });
});
