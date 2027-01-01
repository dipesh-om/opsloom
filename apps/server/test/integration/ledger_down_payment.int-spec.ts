import { randomUUID } from 'node:crypto';
import { PlatformError } from '../../src/common/errors';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerManualPostRequestSchema } from '@wb/types';
import { LedgerAdminService } from '../../src/modules/ledger/ledger-admin.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import type { LedgerPostInput } from '../../src/modules/ledger/ledger-post-input';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };

describe('[integrations] ledger down_payment entries', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let ws: string;
  let ctx: TenantContext;

  const post = (input: LedgerPostInput) => db.withTenant(ctx, (tx) => poster.post(tx, ctx, input));
  const line = (account: string, bucket: string, amountMinor: string) => ({ account, bucket, amountMinor });
  const dp = (key: string, amount: string, account = 'cust_1'): LedgerPostInput => ({ kind: 'down_payment', idempotencyKey: key, lines: [line('@clearing', 'down_payment', `-${amount}`), line(account, 'down_payment', amount)] });
  const balance = async (account: string, bucket: string): Promise<string> =>
    (
      await adminSql<{ b: string }>(
        `select coalesce(sum(b.balance_minor), 0)::text as b from ledger_balances b join ledger_accounts a on a.workspace_id = b.workspace_id and a.id = b.account_id
          join ledger_buckets k on k.workspace_id = b.workspace_id and k.id = b.bucket_id where b.workspace_id = $1 and a.key = $2 and k.key = $3`,
        [ws, account, bucket],
      )
    )[0]!.b;
  const reasonOf = (e: unknown): string | undefined => (e instanceof PlatformError ? ((e.details as { reason?: string } | undefined)?.reason ?? e.code) : undefined);
  const refused = async (p: Promise<unknown>): Promise<string | undefined> => {
    try {
      await p;
    } catch (e) {
      return reasonOf(e);
    }
    return undefined;
  };

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster();
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-dp-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@clearing','Clearing',true),($1,'cust_1','Customer 1',false),($1,'cust_2','Customer 2',false)`, [ws]);
    await adminSql(
      `insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'down_payment','Down payment','INR',false),($1,'payable','Payable','INR',false)`,
      [ws],
    );
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a down payment is a down_payment entry that moves only the down_payment bucket', async () => {
    await post({ idempotencyKey: 'k-pay', lines: [line('@clearing', 'payable', '-700'), line('cust_1', 'payable', '700')] });
    const r = await post(dp('dp:a', '5000'));
    expect(r).toMatchObject({ replayed: false, entry: { kind: 'down_payment', idempotencyKey: 'dp:a', historical: false } });
    expect(await balance('cust_1', 'down_payment')).toBe('5000');
    expect(await balance('@clearing', 'down_payment')).toBe('-5000');
    expect(await balance('cust_1', 'payable')).toBe('700');
  });

  test('a duplicate key replays the stored entry; the same key with another amount is idempotency_mismatch', async () => {
    const first = await post(dp('dp:dup', '100', 'cust_2'));
    const again = await post(dp('dp:dup', '100', 'cust_2'));
    expect(again).toMatchObject({ replayed: true, entry: { id: first.entry.id } });
    expect(await balance('cust_2', 'down_payment')).toBe('100');
    expect(await refused(post(dp('dp:dup', '101', 'cust_2')))).toBe('idempotency_mismatch');
  });

  test('the dp: prefix is reserved both ways', async () => {
    expect(await refused(post({ ...dp('plain-key', '10'), idempotencyKey: 'plain-key' }))).toBe('ledger_key_reserved');
    expect(await refused(post({ idempotencyKey: 'dp:sneaky', lines: [line('@clearing', 'payable', '-10'), line('cust_1', 'payable', '10')] }))).toBe('ledger_key_reserved');
  });

  test('shape: only the down_payment bucket, credits only, never historical, bucket must exist', async () => {
    expect(await refused(post({ kind: 'down_payment', idempotencyKey: 'dp:wrong-bucket', lines: [line('@clearing', 'payable', '-10'), line('cust_1', 'payable', '10')] }))).toBe('ledger_down_payment_shape');
    expect(await refused(post({ kind: 'down_payment', idempotencyKey: 'dp:debit', lines: [line('@clearing', 'down_payment', '10'), line('cust_1', 'down_payment', '-10')] }))).toBe('ledger_down_payment_shape');
    expect(await refused(post({ kind: 'down_payment', idempotencyKey: 'dp:sys-only', lines: [line('@clearing', 'down_payment', '-10'), line('@clearing', 'down_payment', '10')] }))).toBe('ledger_down_payment_shape');
    await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'down_payment'`, [ws]);
    try {
      expect(await refused(post(dp('dp:archived', '10')))).toBe('ledger_bucket_archived');
    } finally {
      await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'down_payment'`, [ws]);
    }
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and idempotency_key in ('dp:wrong-bucket','dp:debit','dp:sys-only','dp:archived')`, [ws])).toHaveLength(0);
  });

  test('a down payment is reversed exactly, nets to zero, once only', async () => {
    const orig = await post(dp('dp:rev', '300', 'cust_2'));
    const before = await balance('cust_2', 'down_payment');
    const rev = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: orig.entry.id, idempotencyKey: 'k-dp-rev', reason: 'paid in error' }));
    expect(rev.entry).toMatchObject({ kind: 'reversal', reverses: orig.entry.id });
    expect(await balance('cust_2', 'down_payment')).toBe(String(BigInt(before) - 300n));
    expect(await refused(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: orig.entry.id, idempotencyKey: 'k-dp-rev-2', reason: 'again' })))).toBeDefined();
  });

  test('openings are unaffected: an opening and a down payment on one account stay separate', async () => {
    const [{ n }] = await adminSql<{ n: string }>(`select count(*)::text n from ledger_entries where workspace_id = $1 and kind = 'opening'`, [ws]);
    expect(n).toBe('0');
    expect(await refused(post({ idempotencyKey: 'open:cust_1:1', lines: [line('@clearing', 'payable', '-1'), line('cust_1', 'payable', '1')] }))).toBe('ledger_key_reserved');
  });

  test('manual requests cannot file a down payment: the request schema only knows posting and transfer', () => {
    const body = { kind: 'down_payment', lines: [line('@clearing', 'down_payment', '-10'), line('cust_1', 'down_payment', '10')], reason: 'x' };
    expect(LedgerManualPostRequestSchema.safeParse(body).success).toBe(false);
    expect(LedgerManualPostRequestSchema.safeParse({ ...body, kind: 'posting' }).success).toBe(true);
  });

  test('the down_payment bucket cannot allow negative balances: create and update are refused, the database check backs it up', async () => {
    const admin = t.app.get(LedgerAdminService);
    const ws2 = (await makeWorkspace('alice')).id;
    const c2: TenantContext = { workspaceId: ws2, actor: alice, requestId: `ledger-dp-${randomUUID()}` };
    expect(await refused(admin.createBucket(c2, { key: 'down_payment', label: 'Down payment', currency: 'INR', allowNegative: true }))).toBe('ledger_down_payment_bucket_negative');
    const ok = await admin.createBucket(c2, { key: 'down_payment', label: 'Down payment', currency: 'INR', allowNegative: false });
    expect(await refused(admin.updateBucket(c2, ok.id, { allowNegative: true }))).toBe('ledger_down_payment_bucket_negative');
    expect((await adminSql<{ a: boolean }>(`select allow_negative a from ledger_buckets where workspace_id = $1 and key = 'down_payment'`, [ws2]))[0]!.a).toBe(false);
    await expect(adminSql(`update ledger_buckets set allow_negative = true where workspace_id = $1 and key = 'down_payment'`, [ws2])).rejects.toThrow(/ledger_buckets/);
  });

  test('a plain posting may credit the down_payment bucket (it is an ordinary bucket); the kind is what marks a down payment', async () => {
    const r = await post({ idempotencyKey: 'k-plain-dp', lines: [line('@clearing', 'down_payment', '-1'), line('cust_2', 'down_payment', '1')] });
    expect(r.entry.kind).toBe('posting');
  });

  test('property: random down payments, postings and reversals keep cache = sum(lines) and the trial balance zero', async () => {
    let s = 20261014;
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 0x100000000);
    const posted: string[] = [];
    for (let i = 0; i < 40; i++) {
      const roll = rnd();
      if (roll < 0.25 && posted.length > 0) {
        const id = posted.splice(Math.floor(rnd() * posted.length), 1)[0]!;
        await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: id, idempotencyKey: `k-dpprop-rev-${i}`, reason: 'property' }));
      } else {
        const amt = String(1 + Math.floor(rnd() * 5000));
        const r = roll < 0.6 ? await post(dp(`dp:prop-${i}`, amt, rnd() < 0.5 ? 'cust_1' : 'cust_2')) : await post({ idempotencyKey: `k-dpprop-${i}`, lines: [line('@clearing', 'payable', `-${amt}`), line('cust_1', 'payable', amt)] });
        posted.push(r.entry.id);
      }
    }
    expect(
      await adminSql(
        `select 1 from (select account_id, bucket_id, sum(l.amount_minor) s from ledger_lines l join ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id where l.workspace_id = $1 and not e.historical group by 1, 2) x
          full join ledger_balances b using (account_id, bucket_id) where b.workspace_id = $1 and coalesce(x.s, 0) <> coalesce(b.balance_minor, 0)`,
        [ws],
      ),
    ).toHaveLength(0);
    expect((await adminSql<{ s: string }>(`select coalesce(sum(balance_minor), 0)::text s from ledger_balances where workspace_id = $1`, [ws]))[0]!.s).toBe('0');
  });
});
