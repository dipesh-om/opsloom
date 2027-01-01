import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultDeps, main, type CliDeps } from '@wb/migrate-kit';
import { uuidv7 } from '@wb/types';
import { countLegacy, createLegacyShop, dropLegacyShop, editLegacyShop, touchLegacy, type LegacyShop } from '../../../../examples/legacy-shop/generate';
import { buildSteps } from '../../../../examples/legacy-shop/steps';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { relOf } from '../support/physical';
import { addStatusColumnForTest } from '../support/query-fixture';

// MIG1-T16: the migration kit end to end. The real CLI and runner run against a real (test) app that says it is staging, a real
// control schema and a generated legacy-shop database read through a read-only account. A full load, then day-two edits and a
// delta; a dry run. Nothing may fire (no events, outbox, jobs, notifications). Fictional data only; the legacy and control databases
// are throwaway databases on this stack's Postgres. Tag `[platform]`.

jest.setTimeout(240_000);

const STATES = ['draft', 'review', 'done'];
const SECRET_KEY_MARK = 'wb_';

let t: TestApp;
let ws: string;
let wf: WorkflowFixture;
let tables: Record<string, string>;
let apiKey: string;
let shop: LegacyShop;
let control: { db: string; url: string };
let dir: string;
let cfg: string;
const readerPassword = `ro-${randomBytes(9).toString('hex')}`;
const hashKey = randomBytes(32).toString('hex'); // MIG_HASH_KEY for this test run: exactly 64 hex characters (32 random bytes as hex)
const suffix = uuidv7().slice(-10).replace(/[^a-z0-9]/g, 'x').toLowerCase();
const adminUrl = (): string => process.env.DATABASE_URL_DIRECT ?? '';

function dbUrl(name: string): string {
  const u = new URL(adminUrl());
  u.pathname = `/${name}`;
  return u.toString();
}

beforeAll(async () => {
  t = await createTestApp({ env: { WB_DEPLOYMENT_ROLE: 'staging' } });
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  const flag = colReq('checkbox', { key: 'legacy_deleted', label: 'Legacy deleted' });
  const mk = async (key: string, cols: ReturnType<typeof colReq>[]) => (await makeTable(ws, 'alice', `${key}_${suffix}`.slice(0, 40), [...cols, flag])).id;
  const customers = await mk('cu', [colReq('text', { key: 'name' }), colReq('text', { key: 'email' })]);
  const orders = await mk('or', [colReq('text', { key: 'ref' }), colReq('number', { key: 'total' }), colReq('text', { key: 'customer_ref' })]);
  const history = await mk('hi', [colReq('text', { key: 'order_ref' }), colReq('text', { key: 'status' })]);
  await addStatusColumnForTest(orders, 'stage', STATES);
  tables = { customers, orders, order_status_history: history };
  wf = await makeWorkflowFixture(ws, {
    status: 'draft',
    states: STATES,
    transitions: [
      { key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'review' },
      { key: 'finish', allowedRoles: ['member'], from: 'review', to: 'done' },
    ],
    bindTo: { tableId: orders, statusColumnKey: 'stage' },
  });
  await adminSql(`update public.states set kind = 'final' where workspace_id = $1 and id = $2`, [ws, wf.states.done]);
  await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, wf.versionId]);
  await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
  expect((await as('alice').post(`/v1/workspaces/${ws}/migration/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  apiKey = (k.body as { key: string }).key;

  shop = await createLegacyShop(adminUrl(), `shop_${suffix}`, readerPassword);
  const ctlDb = `migctl_${suffix}`;
  await adminSql(`create database "${ctlDb}"`);
  control = { db: ctlDb, url: dbUrl(ctlDb) };

  dir = mkdtempSync(join(tmpdir(), 'migkit-e2e-'));
  cfg = join(dir, 'migrate.json');
  const port = (t.app.getHttpServer().address() as AddressInfo).port;
  writeFileSync(
    cfg,
    JSON.stringify({
      target: { url: `http://127.0.0.1:${port}`, apiKeyEnv: 'MIG_KEY', workspaceId: ws, tables },
      sources: { legacy: { kind: 'postgres', urlEnv: 'MIG_LEGACY_URL' } },
      control: { urlEnv: 'MIG_CONTROL_URL' },
      steps: './unused.ts',
      concurrency: 2,
    }),
  );
});
afterAll(async () => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (shop) await dropLegacyShop(adminUrl(), shop).catch(() => undefined);
  if (control) await adminSql(`drop database if exists "${control.db}" with (force)`).catch(() => undefined);
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const count = async (q: string, p: unknown[] = [ws]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0]!.n;
const fired = async () => ({
  events: await count(`select count(*)::int n from public.events where workspace_id = $1`),
  outbox: await count(`select count(*)::int n from public.queue_outbox where workspace_id = $1`),
  jobs: await count(`select count(*)::int n from public.jobs where workspace_id = $1`),
  notifications: await count(`select count(*)::int n from public.notifications where workspace_id = $1`),
});

/** Every row of a target table, values by column key. */
async function rowsOf(name: string): Promise<Record<string, unknown>[]> {
  const id = tables[name]!;
  const cols = await adminSql<{ key: string; phys: string }>(`select key, physical_name phys from public.data_columns where table_id = $1`, [id]);
  const rows = await adminSql<Record<string, unknown>>(`select * from ${await relOf(adminSql, id)}`);
  return rows.map((r) => Object.fromEntries(cols.map((c) => [c.key, r[c.phys]])));
}
const live = async (name: string): Promise<number> => (await rowsOf(name)).filter((r) => r.legacy_deleted !== true).length;

/** The CLI with the real parts; only the steps come from the example and the output is kept. */
async function migrate(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    ...defaultDeps(),
    env: { MIG_KEY: apiKey, MIG_LEGACY_URL: shop.readerUrl, MIG_CONTROL_URL: control.url, MIG_HASH_KEY: hashKey },
    loadSteps: async () =>
      buildSteps({
        workflowId: wf.id,
        counts: { legacy: (table) => countLegacy(shop, table as 'customers'), target: (table) => live(table) },
      }),
  };
  const code = await main([...argv, '--config', cfg], { out: (l) => out.push(l), err: (l) => err.push(l) }, deps);
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const noSecrets = (text: string): void => {
  for (const s of [apiKey, readerPassword, shop.readerUrl, control.url, SECRET_KEY_MARK + apiKey, hashKey]) expect(text).not.toContain(s);
  expect(text).not.toMatch(/Customer \d+ Test|example\.test/);
};

describe('[platform] migrate-kit end to end', () => {
  test('full_load_then_delta', async () => {
    const before = await fired();
    const init = await migrate('init');
    expect(init.code).toBe(0);

    const full = await migrate('run', '--mode', 'full');
    expect(full.code).toBe(0);
    expect(await live('customers')).toBe(12);
    expect(await live('orders')).toBe(20);
    expect(await live('order_status_history')).toBe(20);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(20);
    noSecrets(full.out + full.err);

    await editLegacyShop(shop);
    const delta = await migrate('run', '--mode', 'delta');
    expect(delta.code).toBe(0);

    const customers = await rowsOf('customers');
    expect(customers).toHaveLength(12);
    const gone = customers.filter((r) => r.legacy_deleted === true);
    expect(gone.map((r) => r.name).sort()).toEqual(['Customer 11 Test', 'Customer 12 Test']);
    expect(customers.filter((r) => String(r.name).endsWith(' Edited'))).toHaveLength(10);
    const stages = await adminSql<{ key: string; n: number }>(
      `select s.key, count(*)::int n from public.workflow_runs r join public.states s on s.id = r.current_state_id where r.workspace_id = $1 group by 1 order by 1`,
      [ws],
    );
    expect(stages).toEqual([
      { key: 'draft', n: 17 },
      { key: 'review', n: 3 },
    ]);
    expect(await live('order_status_history')).toBe(23);
    expect(await live('customers')).toBe(10);

    const recon = await migrate('recon');
    expect(recon.code).toBe(0);
    const status = await migrate('status');
    expect(status.code).toBe(0);
    noSecrets(delta.out + delta.err + recon.out + recon.err + status.out + status.err);

    // nothing fired: a migration is not user activity
    expect(await fired()).toEqual(before);
  });

  test('dry_run_sends_nothing', async () => {
    await touchLegacy(shop); // one more legacy change, so the dry run has something it would send
    const rowsBefore = await Promise.all(Object.keys(tables).map(async (n) => (await rowsOf(n)).length));
    const stateBefore = await adminSql(`select id, lock_version, current_state_id from public.workflow_runs where workspace_id = $1 order by id`, [ws]);
    const versionsBefore = await adminSql(`select id, version from ${await relOf(adminSql, tables.customers!)} order by id`);
    const before = await fired();
    const batchesBefore = await count(`select count(*)::int n from public.migration_batches where workspace_id = $1`);

    const dry = await migrate('run', '--mode', 'delta', '--dry-run');
    expect(dry.code).toBe(0);
    noSecrets(dry.out + dry.err);

    expect(await Promise.all(Object.keys(tables).map(async (n) => (await rowsOf(n)).length))).toEqual(rowsBefore);
    expect(await adminSql(`select id, lock_version, current_state_id from public.workflow_runs where workspace_id = $1 order by id`, [ws])).toEqual(stateBefore);
    expect(await adminSql(`select id, version from ${await relOf(adminSql, tables.customers!)} order by id`)).toEqual(versionsBefore);
    expect(await count(`select count(*)::int n from public.migration_batches where workspace_id = $1`)).toBe(batchesBefore);
    expect(await fired()).toEqual(before);
  });
});
