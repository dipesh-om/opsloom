import { randomUUID } from 'node:crypto';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { LedgerOpeningService } from '../../src/modules/ledger/ledger-opening.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { outboxRows, purgeOutbox } from '../support/outbox';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };

describe('[integrations] PAY-GAP-1: a posted ledger entry emits ledger.posted', () => {
  let t: TestApp;
  let db: DbService;
  let poster: LedgerPoster;
  let opening: LedgerOpeningService;
  let ws: string;
  let ctx: TenantContext;

  const line = (account: string, bucket: string, amountMinor: string) => ({ account, bucket, amountMinor });
  const fund = (key: string, runId?: string) => ({ idempotencyKey: key, ...(runId ? { runId } : {}), reason: 'private note', lines: [line('@clearing', 'payable', '-250'), line('cust_1', 'payable', '250')] });
  const all = async () => (await outboxRows('wb_events', undefined, { workspaceId: ws })).filter((r) => r.message.kind === 'ledger.posted');

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    poster = new LedgerPoster(t.app.get(JobsService));
    opening = new LedgerOpeningService(poster);
    ws = (await makeWorkspace('alice')).id;
    ctx = { workspaceId: ws, actor: alice, requestId: `ledger-pe-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@clearing','Clearing',true),($1,'@external','External',true),($1,'cust_1','Customer 1',false),($1,'drv_1','Driver 1',false) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
  });
  beforeEach(async () => {
    await purgeOutbox('wb_events', { workspaceId: ws });
  });
  afterAll(async () => {
    await purgeOutbox('wb_events', { workspaceId: ws });
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a manual post enqueues exactly one ledger.posted that names the entry and its accounts but no amount or reason', async () => {
    const r = await db.withTenant(ctx, (tx) => poster.post(tx, ctx, fund('pe-1')));
    const rows = await all();
    expect(rows).toHaveLength(1);
    const m = rows[0]!.message;
    expect(m.idempotencyKey).toBe(`ledger.posted:${r.entry.id}`);
    expect(m.payload).toEqual({ entryId: r.entry.id, seq: r.entry.seq, kind: 'posting', reverses: null, accounts: ['@clearing', 'cust_1'], runId: null });
    expect(JSON.stringify(m)).not.toMatch(/\b250\b|private note/);
    expect([m.depth, m.rootRunId]).toEqual([0, null]);
  });

  test('a replay of the same key enqueues nothing more', async () => {
    await db.withTenant(ctx, (tx) => poster.post(tx, ctx, fund('pe-2')));
    await db.withTenant(ctx, (tx) => poster.post(tx, ctx, fund('pe-2')));
    expect(await all()).toHaveLength(1);
  });

  test('a historical entry enqueues nothing', async () => {
    await db.withTenant(ctx, (tx) => poster.postHistorical(tx, ctx, { idempotencyKey: 'hist:pe-3', effectiveAt: new Date(Date.now() - 86400000), lines: [line('@clearing', 'payable', '-5'), line('cust_1', 'payable', '5')] }));
    expect(await all()).toHaveLength(0);
  });

  test('a post with a run id carries it as rootRunId', async () => {
    const runId = randomUUID();
    await db.withTenant(ctx, (tx) => poster.post(tx, ctx, fund('pe-4', runId)));
    const m = (await all())[0]!.message;
    expect([m.rootRunId, m.depth, (m.payload as { runId: string }).runId]).toEqual([runId, 0, runId]);
  });

  test('a rolled back post enqueues nothing', async () => {
    await expect(db.withTenant(ctx, async (tx) => { await poster.post(tx, ctx, fund('pe-5')); throw new Error('abort'); })).rejects.toThrow('abort');
    expect(await all()).toHaveLength(0);
  });

  const history = (key: string) => db.withTenant(ctx, (tx) => poster.postHistorical(tx, ctx, { idempotencyKey: `hist:${key}`, effectiveAt: new Date(Date.now() - 600 * 60_000), lines: [line('@external', 'payable', '-1000'), line('drv_1', 'payable', '1000')] }));
  const recompute = (expectedGeneration: number, displayedMinor: string) =>
    db.withTenant(ctx, (tx) => opening.recompute(tx, ctx, { account: 'drv_1', asOf: new Date(Date.now() - 10 * 60_000), displayedMinor, expectedGeneration }));

  test('a cut-over emits nothing: opening generation 1 and the recompute that reverses it (generation 2)', async () => {
    await history('pe-6');
    await purgeOutbox('wb_events', { workspaceId: ws });
    const g1 = await recompute(0, '1200');
    expect(g1.generation).toBe(1);
    const g2 = await recompute(1, '1300');
    expect(g2.generation).toBe(2);
    expect(await all()).toHaveLength(0);
  });

  test('reversing a historical entry emits nothing', async () => {
    const h = await history('pe-7');
    await purgeOutbox('wb_events', { workspaceId: ws });
    await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: h.entry.id, idempotencyKey: 'pe-7-rev', reason: 'import corrected' }));
    expect(await all()).toHaveLength(0);
  });

  test('reversing a live entry still emits one ledger.posted', async () => {
    const live = await db.withTenant(ctx, (tx) => poster.post(tx, ctx, fund('pe-8')));
    await purgeOutbox('wb_events', { workspaceId: ws });
    const rev = await db.withTenant(ctx, (tx) => poster.reverse(tx, ctx, { entryId: live.entry.id, idempotencyKey: 'pe-8-rev', reason: 'posted twice' }));
    const rows = await all();
    expect(rows).toHaveLength(1);
    expect((rows[0]!.message.payload as { kind: string; reverses: string }).kind).toBe('reversal');
    expect((rows[0]!.message.payload as { reverses: string }).reverses).toBe(live.entry.id);
    expect(rows[0]!.message.idempotencyKey).toBe(`ledger.posted:${rev.entry.id}`);
  });
});
