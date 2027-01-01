import { randomUUID } from 'node:crypto';
import { PlatformError } from '../../src/common/errors';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerHistoryService, type LedgerHistoryEntryInput } from '../../src/modules/ledger/ledger-history.service';
import { LedgerOpeningService } from '../../src/modules/ledger/ledger-opening.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, adminTx } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
const daysAgo = (d: number): string => new Date(Date.now() - d * 86_400_000).toISOString();

describe('[integrations] ledger history import (CE-L2)', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let history: LedgerHistoryService;
  let ws: string;
  let ctx: TenantContext;
  let n = 0;

  const imp = (entries: LedgerHistoryEntryInput[]) => db.withTenant(ctx, (tx) => history.importEntries(tx, ctx, entries));
  const entry = (account: string, amount: string, key = `e${++n}`, extra: Partial<LedgerHistoryEntryInput> = {}): LedgerHistoryEntryInput => ({
    key,
    effectiveAt: daysAgo(30),
    lines: [{ account: '@external', bucket: 'payable', amountMinor: String(-BigInt(amount)) }, { account, bucket: 'payable', amountMinor: amount }],
    ...extra,
  });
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
  const count = async (sqlText = ''): Promise<number> => Number((await adminSql<{ c: string }>(`select count(*)::text c from ledger_entries where workspace_id = $1 ${sqlText}`, [ws]))[0]!.c);
  const cache = async (): Promise<number> => Number((await adminSql<{ c: string }>(`select count(*)::text c from ledger_balances where workspace_id = $1`, [ws]))[0]!.c);

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster();
    history = new LedgerHistoryService(poster);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-hist-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a historical entry is stored and listed but is in no balance and not in the cache; the account is created on first use', async () => {
    const r = await imp([entry('hdriver_1', '700'), entry('hdriver_1', '300')]);
    expect(r).toEqual({ inserted: 2, unchanged: 0 });
    const rows = await adminSql<{ historical: boolean; kind: string; idempotency_key: string; effective_at: Date }>(`select historical, kind, idempotency_key, effective_at from ledger_entries where workspace_id = $1 order by seq`, [ws]);
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.historical && x.kind === 'posting' && x.idempotency_key.startsWith('hist:'))).toBe(true);
    expect(await cache()).toBe(0);
    const acc = await adminSql<{ system: boolean }>(`select system from ledger_accounts where workspace_id = $1 and key = 'hdriver_1'`, [ws]);
    expect(acc).toEqual([{ system: false }]);
    const audit = await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'ledger.historical'`, [ws]);
    expect(audit).toHaveLength(2);
  });

  test('a replay is unchanged (no seq burned); the same key with another body is idempotency_mismatch and nothing is written', async () => {
    const e = entry('hdriver_2', '500', 'replay-1');
    expect(await imp([e])).toEqual({ inserted: 1, unchanged: 0 });
    const before = await count();
    expect(await imp([e])).toEqual({ inserted: 0, unchanged: 1 });
    expect(await count()).toBe(before);
    expect(await refused(imp([entry('hdriver_2', '501', 'replay-1')]))).toBe('idempotency_mismatch');
    expect(await count()).toBe(before);
  });

  test('a bad entry refuses the whole call before any write', async () => {
    const before = await count();
    const bad = entry('hdriver_3', '10', 'bad-1', { effectiveAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(await refused(imp([entry('hdriver_3', '10', 'good-1'), bad]))).toBe('effective_at_out_of_range');
    expect(await refused(imp([entry('hdriver_3', '10', 'dup'), entry('hdriver_3', '10', 'dup')]))).toBe('ledger_history_duplicate_key');
    expect(await refused(imp([{ ...entry('hdriver_3', '10', 'unbal'), lines: [{ account: '@external', bucket: 'payable', amountMinor: '-9' }, { account: 'hdriver_3', bucket: 'payable', amountMinor: '10' }] }]))).toBe('ledger_unbalanced');
    expect(await refused(imp([entry('hdriver_3', '10', 'sys', { lines: [{ account: '@nope', bucket: 'payable', amountMinor: '-10' }, { account: 'hdriver_3', bucket: 'payable', amountMinor: '10' }] })]))).toBe('ledger_account_unknown');
    expect(await refused(imp([]))).toBe('ledger_history_size');
    expect(await refused(imp(Array.from({ length: 501 }, (_, i) => entry('hdriver_3', '1', `many-${i}`))))).toBe('ledger_history_size');
    expect(await count()).toBe(before);
  });

  test('the hist: prefix is reserved: a live post cannot take it and a historical entry needs it', async () => {
    const live = db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: 'hist:sneaky', lines: [{ account: '@external', bucket: 'payable', amountMinor: '-5' }, { account: 'hdriver_1', bucket: 'payable', amountMinor: '5' }] }));
    expect(await refused(live)).toBe('ledger_key_reserved');
    const noPrefix = db.withTenant(ctx, (tx) => poster.postHistorical(tx, ctx, { idempotencyKey: 'plain', effectiveAt: daysAgo(1), lines: [{ account: '@external', bucket: 'payable', amountMinor: '-5' }, { account: 'hdriver_1', bucket: 'payable', amountMinor: '5' }] }));
    expect(await refused(noPrefix)).toBe('ledger_key_reserved');
    expect(await cache()).toBe(0);
  });

  test('a historical entry may leave an account negative (history is as it was)', async () => {
    const neg = { ...entry('hdriver_4', '10', 'neg-1'), lines: [{ account: '@external', bucket: 'payable', amountMinor: '10' }, { account: 'hdriver_4', bucket: 'payable', amountMinor: '-10' }] };
    expect(await imp([neg])).toEqual({ inserted: 1, unchanged: 0 });
  });

  test('reversing a historical entry stays historical and still moves no balance', async () => {
    await imp([entry('hdriver_5', '40', 'rev-1')]);
    const [{ id }] = await adminSql<{ id: string }>(`select id from ledger_entries where workspace_id = $1 and idempotency_key = 'hist:rev-1'`, [ws]);
    const r = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: id!, idempotencyKey: 'rev-of-rev-1', reason: 'imported wrongly' }));
    expect(r.entry).toMatchObject({ kind: 'reversal', historical: true });
    expect(await cache()).toBe(0);
  });

  test('history first, then the opening: the opening carries the history and drift, the balance is D, history stays out', async () => {
    await imp([entry('hdriver_6', '1000', 'open-flow-1')]);
    const opening = new LedgerOpeningService(poster);
    const r = await db.withTenant(ctx, (tx) => opening.recompute(tx, ctx, { account: 'hdriver_6', asOf: daysAgo(1), displayedMinor: '1250', expectedGeneration: 0 }));
    expect(r).toMatchObject({ generation: 1, historyMinor: '1000', driftMinor: '250' });
    const [{ b }] = await adminSql<{ b: string }>(`select coalesce(sum(b.balance_minor),0)::text b from ledger_balances b join ledger_accounts a on a.workspace_id = b.workspace_id and a.id = b.account_id where b.workspace_id = $1 and a.key = 'hdriver_6'`, [ws]);
    expect(b).toBe('1250');
  });

  test('after the cut-over the import is refused and writes nothing', async () => {
    const [{ id }] = await adminSql<{ id: string }>(`select id from ledger_accounts where workspace_id = $1 and key = 'hdriver_6'`, [ws]);
    expect(id).toBeTruthy();
    const before = await count();
    await adminSql(`update ledger_settings set cutover_at = now() - interval '1 second' where workspace_id = $1`, [ws]);
    expect(await refused(imp([entry('hdriver_7', '5', 'late-1')]))).toBe('history_after_cutover');
    expect(await count()).toBe(before);
    // a pure replay writes nothing either, but a cut-over workspace is refused first: history is closed
    expect(await refused(imp([entry('hdriver_6', '1000', 'open-flow-1')]))).toBe('history_after_cutover');
  });

  test('a cut-over that commits while an import waits on the counter wins: the import refuses and writes nothing', async () => {
    const wsRace = (await makeWorkspace('alice')).id;
    const c2: TenantContext = { workspaceId: wsRace, actor: alice, requestId: `ledger-race-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true) on conflict (workspace_id, key) do nothing`, [wsRace]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [wsRace]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [wsRace]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    // the cut-over's side: it holds the workspace counter row (what private.ledger_quiesce does) and sets the date, uncommitted
    const cutover = adminTx(async (q) => {
      await q(`select private.ledger_quiesce($1::uuid)`, [wsRace]);
      await q(`update ledger_settings set cutover_at = now() where workspace_id = $1`, [wsRace]);
      held();
      await gate;
    });
    await holding;
    const racing = db.withTenant(c2, (tx) => history.importEntries(tx, c2, [entry('hdriver_race', '5', 'race-1')]));
    const outcome = refused(racing);
    await new Promise((r) => setTimeout(r, 700));
    release();
    await cutover;
    expect(await outcome).toBe('history_after_cutover');
    expect(Number((await adminSql<{ c: string }>(`select count(*)::text c from ledger_entries where workspace_id = $1`, [wsRace]))[0]!.c)).toBe(0);
  });

  test('a historical entry cannot be reversed after the cut-over (before it, it can)', async () => {
    const w = (await makeWorkspace('alice')).id;
    const c: TenantContext = { workspaceId: w, actor: alice, requestId: `ledger-rcut-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true) on conflict (workspace_id, key) do nothing`, [w]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [w]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [w]);
    await db.withTenant(c, (tx) => history.importEntries(tx, c, [entry('hdriver_r1', '30', 'rcut-1'), entry('hdriver_r2', '30', 'rcut-2')]));
    const id = async (k: string) => (await adminSql<{ id: string }>(`select id from ledger_entries where workspace_id = $1 and idempotency_key = $2`, [w, k]))[0]!.id;
    const rev = async (k: string, key: string) => db.withTenant(c, async (tx) => poster.reverse(tx, c, { entryId: await id(k), idempotencyKey: key, reason: 'imported wrongly' }));
    expect((await rev('hist:rcut-1', 'rcut-rev-1')).entry).toMatchObject({ kind: 'reversal', historical: true });
    await adminSql(`update ledger_settings set cutover_at = now() - interval '1 second' where workspace_id = $1`, [w]);
    expect(await refused(rev('hist:rcut-2', 'rcut-rev-2'))).toBe('history_after_cutover');
    expect(Number((await adminSql<{ c: string }>(`select count(*)::text c from ledger_entries where workspace_id = $1 and kind = 'reversal'`, [w]))[0]!.c)).toBe(1);
  });
});
