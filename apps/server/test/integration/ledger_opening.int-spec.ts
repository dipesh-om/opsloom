import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { PlatformError } from '../../src/common/errors';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerOpeningService, type RecomputeOpeningInput } from '../../src/modules/ledger/ledger-opening.service';
import { LedgerPoster, lockOpeningAccount } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
const minutesAgo = (m: number): Date => new Date(Date.now() - m * 60_000);

describe('[integrations] ledger openings (recompute)', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let opening: LedgerOpeningService;
  let ws: string;
  let ctx: TenantContext;
  let n = 0;

  const recompute = (input: RecomputeOpeningInput) => db.withTenant(ctx, (tx) => opening.recompute(tx, ctx, input));
  const reasonOf = (e: unknown): string | undefined => (e instanceof PlatformError ? ((e.details as { reason?: string } | undefined)?.reason ?? e.code) : undefined);
  const refused = async (p: Promise<unknown>): Promise<string | undefined> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof PlatformError) return reasonOf(e);
      throw e;
    }
    throw new Error('expected a refusal');
  };
  const balance = async (account: string, bucket = 'payable'): Promise<string> =>
    (
      await adminSql<{ b: string }>(
        `select coalesce(sum(b.balance_minor), 0)::text as b from ledger_balances b join ledger_accounts a on a.workspace_id = b.workspace_id and a.id = b.account_id
          join ledger_buckets k on k.workspace_id = b.workspace_id and k.id = b.bucket_id where b.workspace_id = $1 and a.key = $2 and k.key = $3`,
        [ws, account, bucket],
      )
    )[0]!.b;
  const liveOpenings = async (account: string): Promise<string[]> =>
    (
      await adminSql<{ k: string }>(
        `select e.idempotency_key k from ledger_entries e join ledger_lines l on l.workspace_id = e.workspace_id and l.entry_id = e.id join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id
          where e.workspace_id = $1 and e.kind = 'opening' and a.key = $2 and not exists (select 1 from ledger_entries r where r.reverses = e.id) group by e.idempotency_key`,
        [ws, account],
      )
    ).map((r) => r.k);
  const count = async (account: string, kind: string): Promise<number> =>
    Number((await adminSql<{ c: string }>(`select count(distinct e.id)::text c from ledger_entries e join ledger_lines l on l.workspace_id = e.workspace_id and l.entry_id = e.id join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id where e.workspace_id = $1 and e.kind = $2 and a.key = $3`, [ws, kind, account]))[0]!.c);

  /** A fresh driver with imported history (a historical entry against @external; the cache is not touched). */
  const driver = async (history: string | null): Promise<string> => {
    const key = `drv_${++n}`;
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,$2,$2,false)`, [ws, key]);
    if (history !== null) {
      await db.withTenant(ctx, async (tx) => {
        const e = await sql<{ id: string }>`insert into ledger_entries (workspace_id, seq, kind, idempotency_key, request_hash, effective_at, historical, source, posted_by)
          values (${ws}, 0, 'posting', ${'hist:' + key}, 'h', ${minutesAgo(600)}, true, '{}', ${alice.userId}) returning id`.execute(tx);
        const id = e.rows[0]!.id;
        await sql`insert into ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency)
          select ${ws}, ${id}, a.id, b.id, x.amt, 'INR' from (values (${key}, ${history}::bigint), ('@external', (-${history}::bigint))) x(k, amt)
            join ledger_accounts a on a.workspace_id = ${ws} and a.key = x.k, ledger_buckets b where b.workspace_id = ${ws} and b.key = 'payable'`.execute(tx);
      });
    }
    return key;
  };
  const live = (account: string, amountMinor: string, effectiveAt: Date, key = randomUUID()) =>
    db.withTenant(ctx, (tx) =>
      poster.post(tx, ctx, { idempotencyKey: key, effectiveAt, lines: [{ account: '@external', bucket: 'payable', amountMinor: String(-BigInt(amountMinor)) }, { account, bucket: 'payable', amountMinor }] }),
    );

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster();
    opening = new LedgerOpeningService(poster);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-open-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false),($1,'refunds','Refunds','INR',true)`, [ws]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('history 1000, shown 1250, a live +50 inside the snapshot: drift 200, balance 1250 (counted once)', async () => {
    const d = await driver('1000');
    await live(d, '50', minutesAgo(30));
    const r = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '1250', expectedGeneration: 0 });
    expect(r).toMatchObject({ generation: 1, unchanged: false, historyMinor: '1000', liveMinor: '50', driftMinor: '200' });
    expect(r.entry!.idempotencyKey).toBe(`open:${d}:1`);
    expect(r.entry!.lines).toEqual(
      expect.arrayContaining([
        { account: d, bucket: 'payable', amountMinor: '1000', currency: 'INR' },
        { account: d, bucket: 'payable', amountMinor: '200', currency: 'INR' },
        { account: '@opening_equity', bucket: 'payable', amountMinor: '-1200', currency: 'INR' },
      ]),
    );
    expect(await balance(d)).toBe('1250');
    const tagged = await adminSql<{ amount_minor: string }>(`select amount_minor from ledger_lines where workspace_id = $1 and entry_id = $2 and tag = 'opening_drift'`, [ws, r.entry!.id]);
    expect(tagged).toEqual([{ amount_minor: '200' }]);
    const audit = await adminSql<{ data: { generation: number; driftMinor: string } }>(`select data from audit_log where workspace_id = $1 and action = 'ledger.opening.recompute' and target_id = (select id::text from ledger_accounts where workspace_id = $1 and key = $2)`, [ws, d]);
    expect(audit[0]!.data).toMatchObject({ generation: 1, driftMinor: '200' });
  });

  test('zero drift posts no drift line; a live posting after T survives and is added once', async () => {
    const d = await driver('500');
    const r = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '500', expectedGeneration: 0 });
    expect(r.driftMinor).toBe('0');
    expect(r.entry!.lines.filter((l) => l.account === d)).toEqual([{ account: d, bucket: 'payable', amountMinor: '500', currency: 'INR' }]);
    await live(d, '70', minutesAgo(1));
    expect(await balance(d)).toBe('570');
    // a recompute with the same figure: the posting after T is not in D, so the balance stays D + 70; the new posting changes the hash
    const again = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '500', expectedGeneration: 1 });
    expect(again).toMatchObject({ generation: 2, unchanged: false, liveMinor: '0', driftMinor: '0' });
    expect(await balance(d)).toBe('570');
    expect(await liveOpenings(d)).toEqual([`open:${d}:2`]);
  });

  test('the same inputs again are a no-op: no entry, no seq', async () => {
    const d = await driver('300');
    const asOf = minutesAgo(10);
    const first = await recompute({ account: d, asOf, displayedMinor: '350', expectedGeneration: 0 });
    const [{ s: before }] = await adminSql<{ s: string }>(`select last_seq::text s from ledger_counters where workspace_id = $1`, [ws]);
    const again = await recompute({ account: d, asOf, displayedMinor: '350', expectedGeneration: 1 });
    expect(again).toMatchObject({ unchanged: true, generation: 1, sourceHash: first.sourceHash });
    expect(again.entry!.id).toBe(first.entry!.id);
    // a delayed retry that still says generation 0 gets the same answer
    expect((await recompute({ account: d, asOf, displayedMinor: '350', expectedGeneration: 0 })).unchanged).toBe(true);
    const [{ s: after }] = await adminSql<{ s: string }>(`select last_seq::text s from ledger_counters where workspace_id = $1`, [ws]);
    expect(after).toBe(before);
  });

  test('A, B, A leaves generation 3 live; a delayed retry of B is stale and changes nothing', async () => {
    const d = await driver('100');
    const asOf = minutesAgo(10);
    const A = { account: d, asOf, displayedMinor: '150' };
    const B = { account: d, asOf, displayedMinor: '180' };
    await recompute({ ...A, expectedGeneration: 0 });
    await recompute({ ...B, expectedGeneration: 1 });
    const third = await recompute({ ...A, expectedGeneration: 2 });
    expect(third.generation).toBe(3);
    expect(await liveOpenings(d)).toEqual([`open:${d}:3`]);
    expect(await balance(d)).toBe('150');
    expect(await count(d, 'opening')).toBe(3);
    expect(await refused(recompute({ ...B, expectedGeneration: 1 }))).toBe('opening_stale');
    expect(await balance(d)).toBe('150');
    expect(await liveOpenings(d)).toEqual([`open:${d}:3`]);
  });

  test('no history: refused without noHistory; with a split totalling D - P it posts plain lines and no drift', async () => {
    const d = await driver(null);
    await live(d, '50', minutesAgo(30));
    const base = { account: d, asOf: minutesAgo(10), displayedMinor: '1250', expectedGeneration: 0 };
    expect(await refused(recompute(base))).toBe('opening_requires_history');
    expect(await refused(recompute({ ...base, noHistory: true, split: [{ bucket: 'payable', amountMinor: '1250' }] }))).toBe('opening_split_mismatch');
    expect(await refused(recompute({ ...base, noHistory: true, split: [{ bucket: 'refunds', amountMinor: '1200' }] }))).toBe('opening_split_bucket');
    const r = await recompute({ ...base, noHistory: true, split: [{ bucket: 'payable', amountMinor: '1200' }] });
    expect(r).toMatchObject({ generation: 1, driftMinor: '0', liveMinor: '50' });
    expect(await balance(d)).toBe('1250');
    expect(await adminSql(`select 1 from ledger_lines where workspace_id = $1 and entry_id = $2 and tag is not null`, [ws, r.entry!.id])).toHaveLength(0);
    // an account that has history cannot use the escape
    const h = await driver('10');
    expect(await refused(recompute({ account: h, asOf: minutesAgo(10), displayedMinor: '10', expectedGeneration: 0, noHistory: true, split: [{ bucket: 'payable', amountMinor: '10' }] }))).toBe('opening_history_exists');
  });

  test('a negative opening is opening_negative_balance on generation 1 and on a later generation, and a refused recompute changes nothing', async () => {
    const first = await driver('1000');
    expect(await refused(recompute({ account: first, asOf: minutesAgo(5), displayedMinor: '-100', expectedGeneration: 0 }))).toBe('opening_negative_balance');
    expect(await count(first, 'opening')).toBe(0);

    const d = await driver('1000');
    await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '1000', expectedGeneration: 0 });
    // D = -100 would leave the account negative in a bucket that does not allow it
    expect(await refused(recompute({ account: d, asOf: minutesAgo(5), displayedMinor: '-100', expectedGeneration: 1 }))).toBe('opening_negative_balance');
    expect(await balance(d)).toBe('1000');
    expect(await liveOpenings(d)).toEqual([`open:${d}:1`]);
    expect(await count(d, 'opening')).toBe(1);
    expect(await count(d, 'reversal')).toBe(0);
    // the transaction machinery is still healthy and the next good recompute takes generation 2
    expect((await recompute({ account: d, asOf: minutesAgo(5), displayedMinor: '1100', expectedGeneration: 1 })).generation).toBe(2);
  });

  test('two recomputes at once with the same expected generation: exactly one wins, the other is stale', async () => {
    const d = await driver('100');
    const asOf = minutesAgo(10);
    const results = await Promise.allSettled([
      recompute({ account: d, asOf, displayedMinor: '150', expectedGeneration: 0 }),
      recompute({ account: d, asOf, displayedMinor: '160', expectedGeneration: 0 }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(reasonOf(lost.reason)).toBe('opening_stale');
    expect(await liveOpenings(d)).toEqual([`open:${d}:1`]);
  });

  test('a recompute waits for a transaction that holds the account opening lock (same key, taken first)', async () => {
    const d = await driver('100');
    const acct = (await adminSql<{ id: string }>(`select id from ledger_accounts where workspace_id = $1 and key = $2`, [ws, d]))[0]!.id;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.withTenant(ctx, async (tx) => {
      await lockOpeningAccount(tx, ws, acct);
      locked();
      await held;
    });
    await isLocked;
    let done = false;
    const pending = recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '120', expectedGeneration: 0 }).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(done).toBe(false);
    release();
    await holder;
    expect((await pending).generation).toBe(1);
  });

  test('a reversal of an opening waits for the account opening lock', async () => {
    const d = await driver('100');
    const first = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '130', expectedGeneration: 0 });
    const acct = (await adminSql<{ id: string }>(`select id from ledger_accounts where workspace_id = $1 and key = $2`, [ws, d]))[0]!.id;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.withTenant(ctx, async (tx) => {
      await lockOpeningAccount(tx, ws, acct);
      locked();
      await held;
    });
    await isLocked;
    let done = false;
    const pending = db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: first.entry!.id, idempotencyKey: `undo-${d}`, reason: 'undo' })).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(done).toBe(false);
    release();
    await holder;
    expect((await pending).replayed).toBe(false);
    expect(await liveOpenings(d)).toEqual([]);
  });

  test('the open: and openrev: keys are the opening service\'s', async () => {
    const d = await driver('100');
    const lines = [{ account: '@external', bucket: 'payable', amountMinor: '-5' }, { account: d, bucket: 'payable', amountMinor: '5' }];
    expect(await refused(db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: `open:${d}:1`, lines })))).toBe('ledger_key_reserved');
    expect(await refused(db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: `openrev:${d}:1`, lines })))).toBe('ledger_key_reserved');
    const first = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '130', expectedGeneration: 0 });
    expect(await refused(db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: first.entry!.id, idempotencyKey: `openrev:${d}:1`, reason: 'sneaky' })))).toBe('ledger_key_reserved');
    expect(await liveOpenings(d)).toEqual([`open:${d}:1`]);
  });

  test('a recompute racing a reversal of the opening: no deadlock, never two live openings', async () => {
    for (let i = 0; i < 4; i++) {
      const d = await driver('100');
      const first = await recompute({ account: d, asOf: minutesAgo(10), displayedMinor: '130', expectedGeneration: 0 });
      const outcomes = await Promise.allSettled([
        recompute({ account: d, asOf: minutesAgo(5), displayedMinor: '140', expectedGeneration: 1 }),
        db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: first.entry!.id, idempotencyKey: `manual-undo-${d}`, reason: 'undo' })),
      ]);
      // only the two clean losses: the recompute saw nothing left to reverse differently, or the reversal found it already reversed
      for (const o of outcomes) if (o.status === 'rejected') expect(['opening_stale', 'ledger_already_reversed']).toContain(reasonOf(o.reason));
      expect((await liveOpenings(d)).length).toBeLessThanOrEqual(1);
      const live = (await liveOpenings(d))[0];
      // whatever the interleaving, the balance is the live opening's figure (or nothing) plus no stray remainder
      expect(['0', '130', '140']).toContain(await balance(d));
      if (live === undefined) expect(await balance(d)).toBe('0');
    }
  });

  test('bad input is refused up front', async () => {
    const d = await driver('100');
    const base = { account: d, asOf: minutesAgo(10), displayedMinor: '100', expectedGeneration: 0 };
    expect(await refused(recompute({ ...base, displayedMinor: '10.5' }))).toBe('amount_not_integer_minor_units');
    expect(await refused(recompute({ ...base, asOf: new Date(Date.now() + 3_600_000) }))).toBe('effective_at_invalid');
    expect(await refused(recompute({ ...base, expectedGeneration: -1 }))).toBe('opening_generation_invalid');
    expect(await refused(recompute({ ...base, account: '@external' }))).toBe('ledger_key_invalid');
    expect(await refused(recompute({ ...base, account: 'nobody' }))).toBe('ledger_account_unknown');
    expect(await refused(recompute({ ...base, split: [{ bucket: 'payable', amountMinor: '1' }] }))).toBe('opening_split_unexpected');
  });
});
