import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { PlatformError } from '../../src/common/errors';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import type { LedgerPostInput } from '../../src/modules/ledger/ledger-post-input';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };

/** Deterministic PRNG so a failing property run can be replayed. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('[integrations] LedgerPoster', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let ws: string;
  let ctx: TenantContext;

  const post = (input: LedgerPostInput) => db.withTenant(ctx, (tx) => poster.post(tx, ctx, input));
  const line = (account: string, bucket: string, amountMinor: string, currency?: string) => ({ account, bucket, amountMinor, ...(currency ? { currency } : {}) });
  const balance = async (account: string, bucket: string): Promise<string> =>
    (
      await adminSql<{ b: string }>(
        `select coalesce(sum(b.balance_minor), 0)::text as b from ledger_balances b join ledger_accounts a on a.workspace_id = b.workspace_id and a.id = b.account_id
          join ledger_buckets k on k.workspace_id = b.workspace_id and k.id = b.bucket_id where b.workspace_id = $1 and a.key = $2 and k.key = $3`,
        [ws, account, bucket],
      )
    )[0]!.b;
  const reasonOf = (e: unknown): string | undefined => (e instanceof PlatformError ? ((e.details as { reason?: string } | undefined)?.reason ?? e.code) : undefined);
  const failure = async (p: Promise<unknown>): Promise<PlatformError> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof PlatformError) return e;
      throw e;
    }
    throw new Error('expected a PlatformError');
  };

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster();
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-int-${randomUUID()}` };
    await adminSql(
      `insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'driver_1','Driver 1',false),($1,'driver_2','Driver 2',false),($1,'hub_1','Hub 1',false) on conflict (workspace_id, key) do nothing`,
      [ws],
    );
    await adminSql(
      `insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false),($1,'settled','Settled','INR',false),($1,'refunds','Refunds','INR',true)`,
      [ws],
    );
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a balanced post lands: entry, lines, cache, seq and audit', async () => {
    const r = await post({ idempotencyKey: 'k-first', lines: [line('@external', 'payable', '-1000'), line('driver_1', 'payable', '1000')], reason: 'first' });
    expect(r.replayed).toBe(false);
    expect(r.entry).toMatchObject({ kind: 'posting', seq: '1', historical: false });
    expect(r.entry.lines).toEqual(expect.arrayContaining([{ account: 'driver_1', bucket: 'payable', amountMinor: '1000', currency: 'INR' }]));
    expect(await balance('driver_1', 'payable')).toBe('1000');
    expect(await balance('@external', 'payable')).toBe('-1000');
    const audit = await adminSql<{ actor_id: string; target_id: string; data: { idempotencyKey: string } }>(`select actor_id, target_id, data from audit_log where workspace_id = $1 and action = 'ledger.post'`, [ws]);
    expect(audit).toEqual([{ actor_id: SEED.users.alice, target_id: r.entry.id, data: expect.objectContaining({ idempotencyKey: 'k-first' }) }]);
  });

  test('a replay returns the stored entry and takes no seq; a different payload is idempotency_mismatch', async () => {
    const input = { idempotencyKey: 'k-replay', lines: [line('@external', 'payable', '-50'), line('driver_2', 'payable', '50')] };
    const first = await post(input);
    const again = await post({ ...input, lines: [...input.lines].reverse() });
    expect(again).toMatchObject({ replayed: true, entry: { id: first.entry.id, seq: first.entry.seq } });
    const e = await failure(post({ ...input, lines: [line('@external', 'payable', '-51'), line('driver_2', 'payable', '51')] }));
    expect(e.code).toBe('idempotency_mismatch');
    const [row] = await adminSql<{ n: string; m: string; c: string }>(`select count(*)::text n, max(seq)::text m, (select last_seq::text from ledger_counters where workspace_id = $1) c from ledger_entries where workspace_id = $1`, [ws]);
    expect(row!.n).toBe(row!.m);
    expect(row!.c).toBe(row!.m);
    expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'ledger.post' and target_id = $2`, [ws, first.entry.id])).toHaveLength(1);
  });

  test('bad input is refused before the database: fractions, unbalanced, unknown account or bucket', async () => {
    expect(reasonOf(await failure(post({ idempotencyKey: 'k-bad1', lines: [line('@external', 'payable', '-1.5'), line('driver_1', 'payable', '1.5')] })))).toBe('amount_not_integer_minor_units');
    expect(reasonOf(await failure(post({ idempotencyKey: 'k-bad2', lines: [line('@external', 'payable', '-5'), line('driver_1', 'payable', '4')] })))).toBe('ledger_unbalanced');
    expect(reasonOf(await failure(post({ idempotencyKey: 'k-bad3', lines: [line('nobody', 'payable', '-5'), line('driver_1', 'payable', '5')] })))).toBe('ledger_account_unknown');
    expect(reasonOf(await failure(post({ idempotencyKey: 'k-bad4', lines: [line('@external', 'nowhere', '-5'), line('driver_1', 'nowhere', '5')] })))).toBe('ledger_bucket_unknown');
    expect(reasonOf(await failure(post({ idempotencyKey: 'k-bad5', source: { kind: 'refund' }, lines: [line('@external', 'payable', '-5'), line('driver_1', 'payable', '5')] })))).toBe('ledger_source_reserved');
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and idempotency_key like 'k-bad%'`, [ws])).toHaveLength(0);
  });

  test('a refused post (no-negative) rolls back only itself: the transaction stays usable', async () => {
    const out = await db.withTenant(ctx, async (tx) => {
      const ok1 = await poster.post(tx, ctx, { idempotencyKey: 'k-contain-1', lines: [line('@external', 'payable', '-10'), line('hub_1', 'payable', '10')] });
      const e = await failure(poster.post(tx, ctx, { idempotencyKey: 'k-contain-2', lines: [line('hub_1', 'payable', '-11'), line('driver_1', 'payable', '11')] }));
      const ok2 = await poster.post(tx, ctx, { idempotencyKey: 'k-contain-3', lines: [line('@external', 'payable', '-5'), line('hub_1', 'payable', '5')] });
      return { ok1, e, ok2 };
    });
    expect(out.e.message).toBe('ledger_insufficient');
    expect(await balance('hub_1', 'payable')).toBe('15');
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and idempotency_key = 'k-contain-2'`, [ws])).toHaveLength(0);
    expect(out.ok2.entry.seq).toBe(String(Number(out.ok1.entry.seq) + 1));
  });

  test('an earlier debit cannot fail a later refund at commit: each entry is checked in its own savepoint', async () => {
    await post({ idempotencyKey: 'k-r0', lines: [line('@external', 'settled', '-100'), line('driver_2', 'settled', '100')] });
    const out = await db.withTenant(ctx, async (tx) => {
      await poster.post(tx, ctx, { idempotencyKey: 'k-r1', lines: [line('driver_2', 'settled', '-100'), line('@external', 'settled', '100')] });
      return poster.post(tx, ctx, { idempotencyKey: 'refund:k:r2', internal: { refund: true }, lines: [line('driver_2', 'settled', '-30'), line('@external', 'settled', '30')] });
    });
    expect(out.entry.lines.some((l) => l.amountMinor === '-30')).toBe(true);
    expect(await balance('driver_2', 'settled')).toBe('-30');
  });

  test('the refund exemption exists only for internal producers', async () => {
    const e = await failure(post({ idempotencyKey: 'k-norefund', lines: [line('driver_2', 'settled', '-5'), line('@external', 'settled', '5')] }));
    expect(e.message).toBe('ledger_insufficient');
  });

  test('reverse: exact negation, nets to zero, once only, never a reversal of a reversal', async () => {
    const orig = await post({ idempotencyKey: 'k-rev-orig', lines: [line('@external', 'refunds', '-400'), line('driver_1', 'refunds', '400')] });
    const rev = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: orig.entry.id, idempotencyKey: 'k-rev-1', reason: 'posted by mistake' }));
    expect(rev.entry).toMatchObject({ kind: 'reversal', reverses: orig.entry.id });
    expect(await balance('driver_1', 'refunds')).toBe('0');
    const again = await failure(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: orig.entry.id, idempotencyKey: 'k-rev-2', reason: 'again' })));
    expect(again.message).toBe('ledger_already_reversed');
    const ofRev = await failure(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: rev.entry.id, idempotencyKey: 'k-rev-3', reason: 'no' })));
    expect(ofRev.message).toBe('ledger_reversal_of_reversal');
    const replay = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: orig.entry.id, idempotencyKey: 'k-rev-1', reason: 'posted by mistake' }));
    expect(replay).toMatchObject({ replayed: true, entry: { id: rev.entry.id } });
    expect(reasonOf(await failure(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: orig.entry.id, idempotencyKey: 'k-rev-x', reason: ' ' }))))).toBe('ledger_reason_required');
    expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'ledger.reverse'`, [ws])).toHaveLength(1);
  });

  test('reverse cannot claim the refund exemption, and bad ids are refused without aborting the transaction', async () => {
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'driver_r','Driver R',false)`, [ws]);
    const credit = await post({ idempotencyKey: 'k-rx-credit', lines: [line('@external', 'payable', '-400'), line('driver_r', 'payable', '400')] });
    await post({ idempotencyKey: 'k-rx-spend', lines: [line('driver_r', 'payable', '-400'), line('@external', 'payable', '400')] });
    expect(await balance('driver_r', 'payable')).toBe('0');
    const forged = await failure(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: credit.entry.id, idempotencyKey: 'k-rx-forged', reason: 'x', source: { kind: 'refund' } })));
    expect(reasonOf(forged)).toBe('ledger_source_reserved');
    const honest = await failure(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: credit.entry.id, idempotencyKey: 'k-rx-honest', reason: 'x' })));
    expect(honest.message).toBe('ledger_insufficient');
    expect(reasonOf(honest)).toBe('ledger_insufficient');
    expect(await balance('driver_r', 'payable')).toBe('0');
    // a bad id is a validation error and the caller's transaction stays usable
    await db.withTenant(ctx, async (tx) => {
      expect(reasonOf(await failure(poster.reverse(tx, ctx, { entryId: 'abc', idempotencyKey: 'k-rx-bad', reason: 'x' })))).toBe('ledger_uuid_invalid');
      expect((await sql<{ one: number }>`select 1 as one`.execute(tx)).rows[0]!.one).toBe(1);
    });
  });

  test('a failing audit write rolls the entry back with it', async () => {
    await adminSql(
      `create or replace function public.test_fail_ledger_audit() returns trigger language plpgsql as $f$ begin
         if new.action = 'ledger.post' and new.data->>'idempotencyKey' = 'k-audit-fail' then raise exception 'audit down'; end if; return new; end $f$`,
    );
    await adminSql(`create trigger test_fail_ledger_audit before insert on audit_log for each row execute function public.test_fail_ledger_audit()`);
    try {
      await db.withTenant(ctx, async (tx) => {
        await expect(poster.post(tx, ctx, { idempotencyKey: 'k-audit-fail', lines: [line('@external', 'refunds', '-5'), line('hub_1', 'refunds', '5')] })).rejects.toBeDefined();
        // the caller catches and goes on: the entry must not be there
        expect((await sql`select 1 from ledger_entries where idempotency_key = 'k-audit-fail'`.execute(tx)).rows).toHaveLength(0);
      });
      expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and idempotency_key = 'k-audit-fail'`, [ws])).toHaveLength(0);
    } finally {
      await adminSql(`drop trigger test_fail_ledger_audit on audit_log`);
      await adminSql(`drop function public.test_fail_ledger_audit()`);
    }
  });

  test('an open posting transaction in one workspace never blocks a posting in another', async () => {
    const ws2 = (await makeWorkspace('alice')).id;
    const ctx2: TenantContext = { workspaceId: ws2, actor: alice, requestId: `ledger-int-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'d','D',false) on conflict (workspace_id, key) do nothing`, [ws2]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws2]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const a = db.withTenant(ctx, async (tx) => {
      await poster.post(tx, ctx, { idempotencyKey: 'k-iso-a', lines: [line('@external', 'payable', '-3'), line('driver_1', 'payable', '3')] });
      held();
      await gate; // the transaction (and its locks) stays open
    });
    await holding;
    const b = db.withTenant(ctx2, (tx) => poster.post(tx, ctx2, { idempotencyKey: 'k-iso-b', lines: [line('@external', 'payable', '-4'), line('d', 'payable', '4')] }));
    const outcome = await Promise.race([b.then(() => 'done'), new Promise<string>((r) => setTimeout(() => r('blocked'), 5000))]);
    release();
    await a;
    await b;
    expect(outcome).toBe('done');
  });

  test('two racing posts with one key make one entry and one replay', async () => {
    const input = { idempotencyKey: 'k-race', lines: [line('@external', 'refunds', '-7'), line('hub_1', 'refunds', '7')] };
    const results = await Promise.all([post(input), post(input), post(input)]);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.entry.id)).size).toBe(1);
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1 and idempotency_key = 'k-race'`, [ws])).toHaveLength(1);
  });

  test('many concurrent posts on one bucket lose no update and leave no seq gap', async () => {
    const before = BigInt(await balance('hub_1', 'refunds'));
    await Promise.all(Array.from({ length: 25 }, (_, i) => post({ idempotencyKey: `k-par-${i}`, lines: [line('@external', 'refunds', '-3'), line('hub_1', 'refunds', '3')] })));
    expect(BigInt(await balance('hub_1', 'refunds'))).toBe(before + 75n);
    const [row] = await adminSql<{ n: string; m: string }>(`select count(*)::text n, max(seq)::text m from ledger_entries where workspace_id = $1`, [ws]);
    expect(row!.n).toBe(row!.m);
  });

  test('no-negative holds under concurrency: exactly the debits that fit succeed', async () => {
    await db.withTenant(ctx, (tx) => poster.ensureAccount(tx, ctx, { key: 'driver_c', label: 'Concurrent driver' }));
    await post({ idempotencyKey: 'k-fund', lines: [line('@external', 'payable', '-100'), line('driver_c', 'payable', '100')] });
    const start = BigInt(await balance('driver_c', 'payable'));
    const out = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => post({ idempotencyKey: `k-spend-${i}`, lines: [line('driver_c', 'payable', '-30'), line('@external', 'payable', '30')] })));
    const ok = out.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(Number(start / 30n));
    expect(BigInt(await balance('driver_c', 'payable'))).toBe(start - BigInt(ok) * 30n);
    for (const r of out) if (r.status === 'rejected') expect((r.reason as PlatformError).message).toBe('ledger_insufficient');
  });

  test('a transfer carries a group and moves value between buckets', async () => {
    const r = await post({ idempotencyKey: 'k-transfer', kind: 'transfer', lines: [line('driver_1', 'payable', '-20'), line('driver_1', 'settled', '20')] });
    expect(r.entry.kind).toBe('transfer');
    expect(await adminSql(`select 1 from ledger_entries where id = $1 and transfer_group is not null`, [r.entry.id])).toHaveLength(1);
  });

  test('ensureAccount creates once and marks @ keys as system', async () => {
    const a = await db.withTenant(ctx, (tx) => poster.ensureAccount(tx, ctx, { key: 'driver_9', label: 'Driver 9' }));
    const again = await db.withTenant(ctx, (tx) => poster.ensureAccount(tx, ctx, { key: 'driver_9', label: 'Other label' }));
    const sys = await db.withTenant(ctx, (tx) => poster.ensureAccount(tx, ctx, { key: '@suspense', label: 'Suspense' }));
    expect(again.id).toBe(a.id);
    expect(a.system).toBe(false);
    expect(sys.system).toBe(true);
  });

  test('property: random postings, transfers and reversals keep cache = sum(lines), every entry balanced, trial balance zero', async () => {
    const rnd = prng(20261013);
    const accounts = ['driver_1', 'driver_2', 'hub_1'];
    const buckets = ['refunds']; // allow-negative, so the run exercises balance rather than refusals
    const posted: string[] = [];
    for (let i = 0; i < 60; i++) {
      const roll = rnd();
      if (roll < 0.2 && posted.length > 0) {
        const id = posted.splice(Math.floor(rnd() * posted.length), 1)[0]!;
        await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: id, idempotencyKey: `k-prop-rev-${i}`, reason: 'property' }));
      } else {
        const a = accounts[Math.floor(rnd() * accounts.length)]!;
        const b = accounts[Math.floor(rnd() * accounts.length)]!;
        const amt = String(1 + Math.floor(rnd() * 5000));
        const lines = a === b ? [line('@external', buckets[0]!, `-${amt}`), line(a, buckets[0]!, amt)] : [line(a, buckets[0]!, `-${amt}`), line(b, buckets[0]!, amt)];
        const r = await post({ idempotencyKey: `k-prop-${i}`, kind: roll < 0.4 ? 'transfer' : 'posting', lines });
        posted.push(r.entry.id);
      }
    }
    const drift = await adminSql(
      `select 1 from (select account_id, bucket_id, sum(l.amount_minor) s from ledger_lines l join ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id where l.workspace_id = $1 and not e.historical group by 1, 2) x
        full join ledger_balances b using (account_id, bucket_id) where b.workspace_id = $1 and coalesce(x.s, 0) <> coalesce(b.balance_minor, 0)`,
      [ws],
    );
    expect(drift).toHaveLength(0);
    expect(await adminSql(`select entry_id from ledger_lines where workspace_id = $1 group by entry_id, currency having sum(amount_minor) <> 0`, [ws])).toHaveLength(0);
    expect((await adminSql<{ s: string }>(`select coalesce(sum(balance_minor), 0)::text s from ledger_balances where workspace_id = $1`, [ws]))[0]!.s).toBe('0');
    const [r] = await adminSql<{ n: string; m: string }>(`select count(*)::text n, max(seq)::text m from ledger_entries where workspace_id = $1`, [ws]);
    expect(r!.n).toBe(r!.m);
  });
});
