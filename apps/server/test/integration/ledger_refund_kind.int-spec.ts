import { randomUUID } from 'node:crypto';
import { PlatformError } from '../../src/common/errors';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import type { LedgerPostInput } from '../../src/modules/ledger/ledger-post-input';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, adminTx } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };

describe('[integrations] ledger refund entries (SP-CB-10: a native entry kind)', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let ws: string;
  let ctx: TenantContext;

  const post = (input: LedgerPostInput) => db.withTenant(ctx, (tx) => poster.post(tx, ctx, input));
  const line = (account: string, bucket: string, amountMinor: string) => ({ account, bucket, amountMinor });
  const refund = (key: string, amount: string, account = 'cust_1'): LedgerPostInput => ({ kind: 'refund', internal: { refund: true }, idempotencyKey: key, lines: [line(account, 'payable', `-${amount}`), line('@clearing', 'payable', amount)] });
  const reasonOf = (e: unknown): string | undefined => (e instanceof PlatformError ? ((e.details as { reason?: string } | undefined)?.reason ?? e.code) : undefined);
  const refused = async (p: Promise<unknown>): Promise<string | undefined> => {
    try {
      await p;
    } catch (e) {
      return reasonOf(e) ?? (e as Error).message;
    }
    return undefined;
  };
  const balance = async (account: string): Promise<string> =>
    (await adminSql<{ b: string }>(`select coalesce(sum(b.balance_minor), 0)::text as b from ledger_balances b join ledger_accounts a on a.workspace_id = b.workspace_id and a.id = b.account_id where b.workspace_id = $1 and a.key = $2`, [ws, account]))[0]!.b;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster();
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-rf-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@clearing','Clearing',true),($1,'cust_1','Customer 1',false),($1,'cust_2','Customer 2',false)`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws]);
    await post({ idempotencyKey: 'k-fund-1', lines: [line('@clearing', 'payable', '-100'), line('cust_1', 'payable', '100')] });
    await post({ idempotencyKey: 'k-spend-1', lines: [line('cust_1', 'payable', '-100'), line('@clearing', 'payable', '100')] });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a refund is stored with kind refund and takes the payer negative; a plain posting still cannot', async () => {
    expect(await refused(post({ idempotencyKey: 'k-plain-neg', lines: [line('cust_1', 'payable', '-5'), line('@clearing', 'payable', '5')] }))).toBe('ledger_insufficient');
    const r = await post(refund('refund:c1:r-1', '30'));
    expect(r.entry).toMatchObject({ kind: 'refund' });
    expect(await balance('cust_1')).toBe('-30');
    const row = (await adminSql<{ kind: string; source: Record<string, unknown> }>(`select kind, source from ledger_entries where workspace_id = $1 and idempotency_key = 'refund:c1:r-1'`, [ws]))[0]!;
    expect(row.kind).toBe('refund');
    expect(row.source.kind).toBeUndefined();
  });

  test('a replay of a refund returns the same entry; two refunds are two entries', async () => {
    const a = await post(refund('refund:c1:r-2', '10'));
    const again = await post(refund('refund:c1:r-2', '10'));
    expect(again).toMatchObject({ replayed: true, entry: { id: a.entry.id } });
    const b = await post(refund('refund:c1:r-3', '10'));
    expect(b.entry.id).not.toBe(a.entry.id);
  });

  test('the refund kind is for internal producers only', async () => {
    expect(await refused(post({ kind: 'refund', idempotencyKey: 'refund:c1:r-x', lines: [line('cust_1', 'payable', '-5'), line('@clearing', 'payable', '5')] }))).toBe('ledger_kind_invalid');
    // the refund flag with another kind is a contradiction, refused rather than picked
    expect(await refused(post({ kind: 'transfer', internal: { refund: true }, idempotencyKey: 'refund:c1:r-y', lines: [line('cust_1', 'payable', '-5'), line('@clearing', 'payable', '5')] }))).toBe('ledger_kind_invalid');
    // the source word stays reserved
    expect(await refused(post({ idempotencyKey: 'k-src', source: { kind: 'refund' }, lines: [line('cust_2', 'payable', '-5'), line('@clearing', 'payable', '5')] }))).toBe('ledger_source_reserved');
  });

  test('the refund: key belongs to refunds, both ways (poster)', async () => {
    expect(await refused(post({ idempotencyKey: 'refund:c1:r-z', lines: [line('@clearing', 'payable', '-5'), line('cust_2', 'payable', '5')] }))).toBe('ledger_key_reserved');
    expect(await refused(post({ kind: 'refund', internal: { refund: true }, idempotencyKey: 'k-not-a-refund-key', lines: [line('cust_1', 'payable', '-5'), line('@clearing', 'payable', '5')] }))).toBe('ledger_key_reserved');
  });

  test('the database enforces the key and the shape on a raw insert, whatever the application does', async () => {
    const insert = async (key: string, kind: string, historical: boolean): Promise<string> => {
      const id = randomUUID();
      try {
        await adminTx(async (q) => {
          await q(`insert into ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, historical, source) values ($1,$2,$3,$4,'h',now(),$5,'{}')`, [ws, id, kind, key, historical]);
          for (const [account, amount] of [['cust_2', 5], ['@clearing', -5]] as const) {
            await q(
              `insert into ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency)
               select $1, $2, (select id from ledger_accounts where workspace_id = $1 and key = $3), (select id from ledger_buckets where workspace_id = $1 and key = 'payable'), $4, 'INR'`,
              [ws, id, account, amount],
            );
          }
          await q('set constraints all immediate');
        });
        return 'ok';
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(await insert('refund:c1:raw-1', 'posting', false)).toMatch(/ledger_refund_key/);
    expect(await insert('k-raw-refund', 'refund', false)).toMatch(/ledger_refund_key/);
    expect(await insert('refund:c1:raw-2', 'refund', true)).toMatch(/ledger_refund_shape|ledger_historical_key/);
    expect(await insert('refund:c1:raw-3', 'refund', false)).toBe('ok');
  });

  test('a refund can be reversed (a failed refund): ordinary reversal, no exemption, reverse cannot claim the old marker', async () => {
    const start = BigInt(await balance('cust_2'));
    const r = await post(refund('refund:c1:r-4', '20', 'cust_2'));
    expect(BigInt(await balance('cust_2'))).toBe(start - 20n);
    // exact negation puts cust_2 back to zero: allowed
    const rev = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: r.entry.id, idempotencyKey: 'refundfail:c1:r-4', reason: 'refund failed at the provider' }));
    expect(rev.entry).toMatchObject({ kind: 'reversal', reverses: r.entry.id });
    expect(BigInt(await balance('cust_2'))).toBe(start);
    expect(await refused(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: r.entry.id, idempotencyKey: 'k-forged', reason: 'x', source: { kind: 'refund' } })))).toBe('ledger_source_reserved');
  });
  test('another workspace can neither reverse nor replay a refund entry of this one', async () => {
    const mine = await post(refund('refund:c1:r-5', '10'));
    const other = (await makeWorkspace('alice')).id;
    const octx: TenantContext = { workspaceId: other, actor: alice, requestId: `ledger-rf-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@clearing','Clearing',true),($1,'cust_1','Customer 1',false)`, [other]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [other]);
    // my entry id means nothing there
    expect(await refused(db.withTenant(octx, (tx) => poster.reverse(tx, octx, { entryId: mine.entry.id, idempotencyKey: 'refundfail:c1:r-5', reason: 'x' })))).toBe('not_found');
    // the same key there is a new entry of that workspace, never a replay of mine
    const theirs = await db.withTenant(octx, (tx) => poster.post(tx, octx, refund('refund:c1:r-5', '10')));
    expect(theirs.replayed).toBe(false);
    expect(theirs.entry.id).not.toBe(mine.entry.id);
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and idempotency_key = 'refund:c1:r-5'`, [ws])).toHaveLength(1);
  });
});
