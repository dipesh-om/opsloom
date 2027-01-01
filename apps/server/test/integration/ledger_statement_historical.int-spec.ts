import { randomUUID } from 'node:crypto';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { LedgerHistoryService } from '../../src/modules/ledger/ledger-history.service';
import { LedgerOpeningService } from '../../src/modules/ledger/ledger-opening.service';
import { LedgerPoster } from '../../src/modules/ledger/ledger-poster';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
const minutesAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();
const daysAgo = (d: number): string => new Date(Date.now() - d * 86_400_000).toISOString();

// The balance cache and the summary skip historical entries, so a statement must too: its closing is the cached balance.
describe('[integrations] ledger statement excludes historical entries (PAY-GAP-3)', () => {
  let t: TestApp;
  let ws: string;
  const base = () => `/v1/workspaces/${ws}/ledger`;
  const csv = (q: Record<string, string> = {}) =>
    as('bob').get(`${base()}/accounts/drv_h/statement/export`).query(q).buffer(true).parse((res, cb) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (s += c));
      res.on('end', () => cb(null, s));
    });
  const rowsOf = (body: unknown): string[][] => (body as string).trimEnd().split('\r\n').slice(1).map((l) => l.split(','));

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const poster = t.app.get(LedgerPoster);
    const history = new LedgerHistoryService(poster);
    const opening = new LedgerOpeningService(poster);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await grantPermissionRole(ws, 'bob', 'ledger_reader', ['ledger_read']);
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: `pg3h-${randomUUID()}` };
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@external','External',true),($1,'drv_h','Driver H',false) on conflict (workspace_id, key) do nothing`, [ws]);
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, currency, allow_negative) values ($1,'payable','Payable','INR',false)`, [ws]);
    await adminSql(`insert into ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values ($1,'payable','{payable}')`, [ws]);
    // historical +1000 (the real import), then an opening of 1200 (history 1000 + drift 200, live), then a live posting +50
    await db.withTenant(ctx, (tx) =>
      history.importEntries(tx, ctx, [{ key: 'h1', effectiveAt: daysAgo(30), lines: [{ account: '@external', bucket: 'payable', amountMinor: '-1000' }, { account: 'drv_h', bucket: 'payable', amountMinor: '1000' }] }]),
    );
    await db.withTenant(ctx, (tx) => opening.recompute(tx, ctx, { account: 'drv_h', asOf: new Date(minutesAgo(10)), displayedMinor: '1200', expectedGeneration: 0 }));
    await db.withTenant(ctx, (tx) => poster.post(tx, ctx, { idempotencyKey: 'live1', lines: [{ account: '@external', bucket: 'payable', amountMinor: '-50' }, { account: 'drv_h', bucket: 'payable', amountMinor: '50' }] }));
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('closing equals the cached balance and the summary total; no historical line is listed', async () => {
    const cached = (await as('bob').get(`${base()}/balances`).query({ account: 'drv_h' })).body[0].balanceMinor;
    const summary = (await as('bob').get(`${base()}/balances/summary`).query({ accounts: 'drv_h' })).body[0].totalMinor;
    expect([cached, summary]).toEqual(['1250', '1250']);
    const r = await as('bob').get(`${base()}/accounts/drv_h/statement`);
    expect(r.body.buckets).toEqual([{ bucket: 'payable', currency: 'INR', openingMinor: '0', closingMinor: '1250' }]);
    expect(r.body.items.at(-1).runningMinor).toBe('1250');
    const hist = await adminSql<{ c: string }>(`select count(*)::text c from ledger_entries where workspace_id = $1 and historical`, [ws]);
    expect(hist[0]!.c).toBe('1');
    const total = r.body.items.reduce((s: bigint, i: { amountMinor: string }) => s + BigInt(i.amountMinor), 0n);
    expect(total).toBe(1250n);
  });

  test('a period starting after the historical entry: the opening is the live sum before from', async () => {
    const early = await as('bob').get(`${base()}/accounts/drv_h/statement`).query({ from: daysAgo(20) });
    expect(early.body.buckets).toEqual([{ bucket: 'payable', currency: 'INR', openingMinor: '0', closingMinor: '1250' }]);
    const late = await as('bob').get(`${base()}/accounts/drv_h/statement`).query({ from: minutesAgo(5) });
    expect(late.body.buckets).toEqual([{ bucket: 'payable', currency: 'INR', openingMinor: '1200', closingMinor: '1250' }]);
    expect(late.body.items.map((i: { amountMinor: string; runningMinor: string }) => [i.amountMinor, i.runningMinor])).toEqual([['50', '1250']]);
  });

  test('paging by cursor: the running balance continues and ends at the cached balance', async () => {
    for (const q of [{}, { from: daysAgo(20) }]) {
      const running: string[] = [];
      let after: string | undefined;
      let pages = 0;
      do {
        const r = await as('bob').get(`${base()}/accounts/drv_h/statement`).query({ ...q, limit: 1, ...(after ? { after } : {}) });
        expect(r.status).toBe(200);
        expect(r.body.buckets[0].closingMinor).toBe('1250');
        running.push(...r.body.items.map((i: { runningMinor: string }) => i.runningMinor));
        after = r.body.nextCursor ?? undefined;
        pages++;
      } while (after);
      expect(pages).toBeGreaterThan(1);
      expect(running.at(-1)).toBe('1250');
      expect(running.every((v) => BigInt(v) <= 1250n)).toBe(true);
    }
  });

  test('CSV: the last running value equals the cached balance', async () => {
    const all = await csv();
    expect(all.status).toBe(200);
    expect(rowsOf(all.body).at(-1)![7]).toBe('1250');
    const part = await csv({ from: daysAgo(20) });
    expect(rowsOf(part.body).at(-1)![7]).toBe('1250');
  });

  test('CSV with from: an opening row per bucket carries the opening balance, then the lines continue from it', async () => {
    const r = await csv({ from: minutesAgo(5) });
    const rows = rowsOf(r.body);
    expect(rows.map((c) => [c[2], c[4], c[5], c[6], c[7]])).toEqual([
      ['opening balance', 'payable', 'INR', '', '1200'],
      ['posting', 'payable', 'INR', '50', '1250'],
    ]);
    // without from there is no opening row (the opening is 0)
    expect(rowsOf((await csv()).body).every((c) => c[2] !== 'opening balance')).toBe(true);
  });
});
