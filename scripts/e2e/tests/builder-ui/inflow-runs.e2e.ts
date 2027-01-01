import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { InflowSyncInputSchema, type InflowConnection, type InflowRun, type InflowSync, type InflowSyncInput, type MemberDTO, type ModuleDTO, type Page as ApiPage, type TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';
import { emailFor } from '../../support/tenant';

const WS = WORKSPACE.slug;
type Api = Awaited<ReturnType<typeof platformAs>>;
// Track N's mock APIs (scripts/mocks, `npm run mocks`) with Track E's /inflow feed: 250 items {id, name, amount, updated_at}
// (updated_at rises a minute per id from 2026-09-01T00:00Z); `?since=<iso>` keeps the newer ones and `?bad=<n>` turns item n's
// amount into "oops". `SINCE` leaves four items (247..250), so a run is quick. The server under test must run with
// INTEGRATIONS_ALLOW_PRIVATE=true, or a fetch from this loopback address is refused (the cases that need it skip, saying so).
const MOCKS = envUrl('MOCKS_URL');
const SINCE = '2026-09-01T04:05:00Z';
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const label = (p: string) => `${p} ${uniqueKey('n').slice(-7)}`;
const VENDORS_CSV = path.resolve(__dirname, '../../fixtures/vendors.csv');

type Endpoint = [string, string];
/** Every case calls these: the tab's reads, and the setup and cleanup. */
const BASE: Endpoint[] = [
  ['/v1/inflow/connector-types', 'get'],
  ['/v1/workspaces/{ws}/inflow/connections', 'get'],
  ['/v1/workspaces/{ws}/inflow/connections', 'post'],
  ['/v1/inflow/connections/{id}', 'delete'],
  ['/v1/tables/{id}/inflow/syncs', 'get'],
  ['/v1/tables/{id}/inflow/syncs', 'post'],
  ['/v1/inflow/syncs/{id}', 'delete'],
  ['/v1/inflow/syncs/{id}/runs', 'get'],
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}/archive', 'post'],
  ['/v1/tables/{id}/purge', 'post'],
  ['/v1/modules/{id}', 'delete'],
];
const ROWS: Endpoint[] = [['/v1/tables/{id}/rows', 'get']];
const PREVIEW: Endpoint[] = [['/v1/inflow/syncs/{id}/preview', 'post']];
const RUN: Endpoint[] = [['/v1/inflow/syncs/{id}/run', 'post']];
const RUN_DETAIL: Endpoint[] = [['/v1/inflow/runs/{id}', 'get']];
const WEBHOOK: Endpoint[] = [['/v1/inflow/syncs/{id}/webhook-secret', 'post']];
const CSV: Endpoint[] = [['/v1/inflow/csv/upload-url', 'post'], ['/v1/inflow/syncs/{id}/csv', 'post']];
const CAROL: Endpoint[] = [
  ['/v1/workspaces/{ws}/roles/{key}', 'put'],
  ['/v1/workspaces/{ws}/roles/{key}', 'delete'],
  ['/v1/workspaces/{ws}/members', 'get'],
  ['/v1/workspaces/{ws}/members/{userId}', 'patch'],
  ['/v1/tables/{id}/access/{roleKey}', 'put'],
];

type Made = { mod?: ModuleDTO; table?: TableDTO; connections: InflowConnection[] };
type Cols = { external_id: string; name: string; amount: string };

/** A fresh module and table with a unique `external_id` (index ready), `name` and `amount`. */
async function setupTable(api: Api, made: Made): Promise<{ table: TableDTO; cols: Cols }> {
  const mod = (made.mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E inflow runs ${uniqueKey('m').slice(-6)}` }));
  const table = (made.table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: label('Vendors') }));
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'external_id', label: 'External id', type: 'text', unique: true });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  // The upsert key must be unique with a finished index (upsert_key_not_ready otherwise): wait for it.
  await expect
    .poll(async () => (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'external_id')?.indexStatus, { timeout: 30_000 })
    .toBe('ready');
  const columns = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns;
  const id = (k: string) => columns.find((c) => c.key === k)!.id;
  return { table: made.table, cols: { external_id: id('external_id'), name: id('name'), amount: id('amount') } };
}

const connect = async (api: Api, made: Made, connectorKey: 'rest' | 'webhook' | 'csv', config: Record<string, unknown>) => {
  const c = await api.post<InflowConnection>(`/v1/workspaces/${WS}/inflow/connections`, { connectorKey, name: label(`${connectorKey} source`), config });
  made.connections.push(c);
  return c;
};

/** Creates a sync through the API, after checking the body against the frozen schema. */
async function makeSync(api: Api, tableId: string, body: InflowSyncInput): Promise<InflowSync> {
  const parsed = InflowSyncInputSchema.safeParse(body);
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  return api.post<InflowSync>(`/v1/tables/${tableId}/inflow/syncs`, body);
}

const restBody = (connection: InflowConnection, cols: Cols, name: string, query: Record<string, string> = {}): InflowSyncInput => ({
  connectionId: connection.id,
  name,
  stream: 'endpoint',
  params: { path: '/items', recordPath: '$.data', query: { since: SINCE, ...query } },
  filters: null,
  trigger: 'manual',
  scheduleCron: null,
  mapping: [
    { source: '$.id', columnId: cols.external_id },
    { source: '$.name', columnId: cols.name },
    { source: '$.amount', columnId: cols.amount },
  ],
  upsertKeyColumnId: cols.external_id,
  mode: 'full',
  cursorField: null,
  onDelete: 'keep',
  enabled: true,
});

const runsOf = async (api: Api, syncId: string) => (await api.get<ApiPage<InflowRun>>(`/v1/inflow/syncs/${syncId}/runs`)).items;
const rowTotal = async (api: Api, tableId: string) => (await api.get<{ total: number }>(`/v1/tables/${tableId}/rows`, { limit: 1 })).total;
const ACTIVE = ['queued', 'running', 'paused'];

/** Removes what a test made: waits out active runs (a sync with one cannot be deleted), then syncs, connections, table, module. Failures are logged. */
async function cleanup(api: Api, m: Made) {
  const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
  if (m.table) {
    const table = m.table;
    const syncs = await api.get<InflowSync[]>(`/v1/tables/${table.id}/inflow/syncs`).catch(() => [] as InflowSync[]);
    for (const sync of syncs) {
      await step(`cancel runs of ${sync.id}`, async () => {
        for (let i = 0; i < 30; i++) {
          const active = (await runsOf(api, sync.id)).filter((r) => ACTIVE.includes(r.status));
          if (active.length === 0) return;
          if (i === 0) for (const r of active) await api.post(`/v1/inflow/runs/${r.id}/cancel`).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 1000));
        }
      });
      await step(`sync ${sync.id}`, () => api.del(`/v1/inflow/syncs/${sync.id}`));
    }
  }
  for (const c of m.connections) await step(`connection ${c.id}`, () => api.del(`/v1/inflow/connections/${c.id}`));
  if (m.table) {
    const table = m.table;
    await step('archive table', () => api.post(`/v1/tables/${table.id}/archive`));
    await step('purge table', () => api.post(`/v1/tables/${table.id}/purge`));
  }
  if (m.mod) {
    const mod = m.mod;
    await step('module', () => api.del(`/v1/modules/${mod.id}`));
  }
}

/** Opens the table's Inflow tab and the sync's panel. */
async function openSync(page: Page, user: 'alice' | 'carol', tableId: string, name: string): Promise<Locator> {
  await signIn(page, user, 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${tableId}?tab=inflow`);
  await page.getByRole('button', { name: `Open sync ${name}`, exact: true }).click();
  const ops = page.getByTestId('sync-ops');
  await expect(ops).toBeVisible();
  return ops;
}

/** A run that failed because the server refuses the loopback mock (INTEGRATIONS_ALLOW_PRIVATE is not true): a setup gap, not a regression. */
function skipIfMockBlocked(reason: string | null | undefined) {
  test.skip(!!reason && /private|loopback|blocked|not allowed|ssrf/i.test(reason), `the server refused the mock feed (${reason}): run it with INTEGRATIONS_ALLOW_PRIVATE=true and the mock feed at ${MOCKS}`);
}

test.describe('[builder-ui] inflow runs @full', () => {
  // Each test skips (before creating anything) only when the server's OpenAPI document lacks an endpoint IT calls, or the
  // mock feed it needs is not running. Once they are there the test runs for real. Path parameter names are ignored.
  async function requireStack(extra: Endpoint[], opts: { mock: boolean }) {
    const res = await fetch(`${PLATFORM}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
    const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
    const missing = [...BASE, ...extra].filter(([p, method]) => !have.get(norm(p))?.[method]);
    test.skip(missing.length > 0, `Task 14 waits on Track E: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
    if (opts.mock) {
      const mock = await fetch(`${MOCKS}/inflow/items?size=1`).catch(() => null);
      test.skip(!mock?.ok, `the Inflow mock feed (${MOCKS}/inflow/items, Track E's scripts/mocks) is not running`);
    }
  }

  test('dry-run preview shows mapped rows and writes nothing', async ({ page }) => {
    await requireStack([...PREVIEW, ...ROWS], { mock: true });
    const api = await platformAs('alice');
    const made: Made = { connections: [] };
    try {
      const { table, cols } = await setupTable(api, made);
      const connection = await connect(api, made, 'rest', { baseUrl: `${MOCKS}/inflow`, auth: 'none' });
      const sync = await makeSync(api, table.id, restBody(connection, cols, 'Preview feed'));
      const before = await rowTotal(api, table.id);
      const ops = await openSync(page, 'alice', table.id, sync.name);

      await ops.getByRole('button', { name: 'Preview (dry run)', exact: true }).click();
      const result = ops.getByTestId('preview-result');
      const failed = ops.getByTestId('preview-error');
      await expect(result.or(failed)).toBeVisible();
      if (await failed.isVisible()) skipIfMockBlocked(await failed.innerText());
      await expect(failed).toHaveCount(0);
      // The four newer items, mapped by the sync's mapping, and the note that this was a dry run.
      await expect(ops.getByTestId('preview-row')).toHaveCount(4);
      await expect(ops.getByTestId('preview-table')).toContainText('item 247');
      await expect(ops.getByTestId('preview-note')).toContainText('Nothing was written');

      // Writes nothing: no rows, no run.
      expect(await rowTotal(api, table.id)).toBe(before);
      expect(await runsOf(api, sync.id)).toHaveLength(0);
    } finally {
      await cleanup(api, made);
    }
  });

  test('Run now creates a run that goes live to succeeded with counts', async ({ page }) => {
    await requireStack([...RUN, ...ROWS], { mock: true });
    const api = await platformAs('alice');
    const made: Made = { connections: [] };
    try {
      const { table, cols } = await setupTable(api, made);
      const connection = await connect(api, made, 'rest', { baseUrl: `${MOCKS}/inflow`, auth: 'none' });
      const sync = await makeSync(api, table.id, restBody(connection, cols, 'Run now feed'));
      const ops = await openSync(page, 'alice', table.id, sync.name);
      await expect(ops.getByText('No runs yet', { exact: true })).toBeVisible();

      await ops.getByRole('button', { name: 'Run now', exact: true }).click();
      const item = ops.getByTestId('run-item').first();
      await expect(item).toBeVisible();
      // Queued or Running at first, then Succeeded without a reload (realtime inflow_run_changed, or the refetch).
      await expect(item.getByTestId('run-status')).toHaveText('Succeeded', { timeout: 60_000 }).catch(async (e: unknown) => {
        const status = await item.getByTestId('run-status').innerText();
        if (status === 'Failed') skipIfMockBlocked(await item.innerText());
        throw e;
      });
      await expect(item.getByTestId('run-counts')).toHaveText('inserted 4 · updated 0 · unchanged 0 · failed 0');

      const runs = await runsOf(api, sync.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: 'succeeded', rowsInserted: 4, trigger: 'manual' });
      expect(await rowTotal(api, table.id)).toBe(4);
      // A second click while nothing runs is fine; the list shows both runs, newest first.
      await ops.getByRole('button', { name: 'Run now', exact: true }).click();
      await expect(ops.getByTestId('run-item')).toHaveCount(2);
      await expect(ops.getByTestId('run-item').first().getByTestId('run-status')).toHaveText('Succeeded', { timeout: 60_000 });
      await expect(ops.getByTestId('run-item').first().getByTestId('run-counts')).toHaveText('inserted 0 · updated 0 · unchanged 4 · failed 0');
    } finally {
      await cleanup(api, made);
    }
  });

  test('a run with bad records is partial and lists its errors', async ({ page }) => {
    await requireStack([...RUN, ...RUN_DETAIL], { mock: true });
    const api = await platformAs('alice');
    const made: Made = { connections: [] };
    try {
      const { table, cols } = await setupTable(api, made);
      const connection = await connect(api, made, 'rest', { baseUrl: `${MOCKS}/inflow`, auth: 'none' });
      // Item 248's amount is "oops": it violates the number column, so that row fails and the other three land.
      const sync = await makeSync(api, table.id, restBody(connection, cols, 'Bad amount feed', { bad: '248' }));
      const ops = await openSync(page, 'alice', table.id, sync.name);

      await ops.getByRole('button', { name: 'Run now', exact: true }).click();
      const item = ops.getByTestId('run-item').first();
      await expect(item.getByTestId('run-status')).toHaveText(/Partial|Failed/, { timeout: 60_000 });
      if ((await item.getByTestId('run-status').innerText()) === 'Failed') skipIfMockBlocked(await item.innerText());
      await expect(item.getByTestId('run-status')).toHaveText('Partial');
      await expect(item.getByTestId('run-counts')).toHaveText('inserted 3 · updated 0 · unchanged 0 · failed 1');

      await item.getByRole('button', { name: 'Show errors', exact: true }).click();
      const errors = item.getByTestId('run-errors');
      await expect(errors).toBeVisible();
      await expect(errors.getByTestId('run-error')).toHaveCount(1);
      await expect(errors.getByTestId('run-error-reason')).toContainText('amount');
      // The sample is the source record as text: its values are visible, escaped, and read-only.
      await expect(errors.getByTestId('run-error-sample')).toContainText('oops');
      await expect(errors.locator('input, textarea:not([disabled]), [contenteditable="true"]')).toHaveCount(0);
    } finally {
      await cleanup(api, made);
    }
  });

  test('webhook sync shows its URL and a secret once', async ({ page }) => {
    await requireStack(WEBHOOK, { mock: false });
    const api = await platformAs('alice');
    const made: Made = { connections: [] };
    try {
      const { table, cols } = await setupTable(api, made);
      const connection = await connect(api, made, 'webhook', {});
      const sync = await makeSync(api, table.id, {
        connectionId: connection.id,
        name: 'Pushed vendors',
        stream: 'payload',
        params: {},
        filters: null,
        trigger: 'webhook',
        scheduleCron: null,
        mapping: [
          { source: '$.id', columnId: cols.external_id },
          { source: '$.name', columnId: cols.name },
        ],
        upsertKeyColumnId: cols.external_id,
        mode: 'incremental',
        cursorField: null,
        onDelete: 'keep',
        enabled: true,
      });
      const ops = await openSync(page, 'alice', table.id, sync.name);
      const panel = ops.getByTestId('webhook-panel');

      // The URL is built from the API base and the sync id.
      const url = new URL(await panel.getByTestId('webhook-url').innerText().then((t) => t.replace(/^POST\s+/, '').trim()));
      // The address is built from the builder's NEXT_PUBLIC_PLATFORM_URL; only the path is compared, which is what the API defines.
      expect(url.pathname).toBe(`/v1/inflow/webhooks/${sync.id}`);
      await expect(panel.getByTestId('webhook-secret')).toHaveCount(0);

      // Generate asks first (the API does not say whether a secret already exists); the secret is then shown once, with a copy button.
      await panel.getByRole('button', { name: 'Generate secret', exact: true }).click();
      await expect(panel.getByTestId('webhook-secret')).toHaveCount(0); // nothing generated yet
      await panel.getByRole('button', { name: 'Confirm generate', exact: true }).click();
      const secret = panel.getByTestId('webhook-secret-value');
      await expect(secret).toBeVisible();
      const value = (await secret.innerText()).trim();
      expect(value.length).toBeGreaterThan(8);
      await expect(panel.getByRole('button', { name: 'Copy secret', exact: true })).toBeVisible();
      expect(page.url()).not.toContain(value); // never in the address bar

      // Hide clears it; it cannot be looked up again.
      await panel.getByRole('button', { name: 'Hide secret', exact: true }).click();
      await expect(panel.getByTestId('webhook-secret')).toHaveCount(0);
      await expect(panel.getByTestId('secret-state')).toContainText('hidden');

      // Rotating asks first, and the new secret differs; a reload forgets it.
      await panel.getByRole('button', { name: 'Rotate secret', exact: true }).click();
      await expect(panel.getByTestId('webhook-secret')).toHaveCount(0); // nothing changed yet
      await panel.getByRole('button', { name: 'Confirm rotate', exact: true }).click();
      await expect(secret).toBeVisible();
      expect((await secret.innerText()).trim()).not.toBe(value);
      await page.reload();
      await page.getByRole('button', { name: `Open sync ${sync.name}`, exact: true }).click();
      await expect(page.getByTestId('webhook-panel')).toBeVisible();
      await expect(page.getByTestId('webhook-secret')).toHaveCount(0);
      await expect(page.locator('body')).not.toContainText(value);
    } finally {
      await cleanup(api, made);
    }
  });

  test('CSV import uploads, previews the first rows and imports', async ({ page }) => {
    await requireStack([...CSV, ...PREVIEW, ...ROWS], { mock: false });
    const api = await platformAs('alice');
    const made: Made = { connections: [] };
    try {
      const { table, cols } = await setupTable(api, made);
      const connection = await connect(api, made, 'csv', {});
      const sync = await makeSync(api, table.id, {
        connectionId: connection.id,
        name: 'Vendors CSV',
        stream: 'file',
        params: {},
        filters: null,
        trigger: 'manual',
        scheduleCron: null,
        mapping: [
          { source: '$.external_id', columnId: cols.external_id },
          { source: '$.name', columnId: cols.name },
          { source: '$.amount', columnId: cols.amount },
        ],
        upsertKeyColumnId: cols.external_id,
        mode: 'full',
        cursorField: null,
        onDelete: 'keep',
        enabled: true,
      });
      const ops = await openSync(page, 'alice', table.id, sync.name);
      const csv = ops.getByTestId('csv-import');

      // Picking the file shows its first rows straight away (read in the browser, BOM and CRLF handled): nothing is uploaded yet.
      const posts: string[] = [];
      page.on('request', (r) => {
        if (r.method() !== 'GET') posts.push(new URL(r.url()).pathname);
      });
      await csv.getByLabel('CSV file', { exact: true }).setInputFiles(VENDORS_CSV);
      const head = csv.getByTestId('csv-head');
      await expect(head).toBeVisible();
      await expect(head.getByRole('columnheader')).toHaveText(['external_id', 'name', 'amount']);
      await expect(head.getByTestId('csv-head-row')).toHaveCount(3);
      await expect(head).toContainText('Globex, Ltd.');
      expect(posts.filter((p) => p.includes('/csv'))).toEqual([]);

      // Upload, then the server's mapped preview of the uploaded file, then import.
      await csv.getByRole('button', { name: 'Upload file', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Uploaded');
      await csv.getByRole('button', { name: 'Check file', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Checked', { timeout: 60_000 });
      await expect(csv.getByTestId('preview-row')).toHaveCount(3);
      await expect(csv.getByTestId('preview-note')).toContainText('Nothing was written');
      expect(await rowTotal(api, table.id)).toBe(0);
      await csv.getByRole('button', { name: 'Import', exact: true }).click();
      // the import's run, not the check's: Check file leaves a dry run in the history (same trigger, would-be counts, nothing written)
      const item = ops.locator('[data-testid="run-item"]:not([data-dry-run])').first();
      await expect(item.getByTestId('run-status')).toHaveText('Succeeded', { timeout: 60_000 });
      await expect(item.getByTestId('run-counts')).toHaveText('inserted 3 · updated 0 · unchanged 0 · failed 0');
      expect(await rowTotal(api, table.id)).toBe(3);
      // The signed upload address and token are never shown on the page.
      await expect(page.locator('body')).not.toContainText(/token=|signedUrl|\/object\/upload\/sign/);
    } finally {
      await cleanup(api, made);
    }
  });

  // carol's role changes are fixtures: set up in beforeEach, restored in afterEach (before the temporary role is deleted); a restore
  // that fails fails the test loudly. She starts as an active plain member, and gets one role with view_inflow_runs only.
  test.describe('a member with view_inflow_runs only', () => {
    let restore: (() => Promise<void>) | null = null;
    let table: { made: Made; api: Api; tableId: string; syncName: string } | null = null;

    test.beforeEach(async () => {
      // Only what this case calls: it asserts that the controls are absent, so the preview, webhook and CSV endpoints are not needed.
      await requireStack([...CAROL, ...RUN], { mock: true });
      const api = await platformAs('alice');
      const made: Made = { connections: [] };
      try {
        const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
        const carol = members.find((m) => m.email === emailFor('carol'));
        expect(carol, 'carol exists in the seed').toBeTruthy();
        expect(carol!.role, 'carol starts as a plain member').toBe('member');
        expect(carol!.status, 'carol starts active').toBe('active');
        const { table: t, cols } = await setupTable(api, made);
        const connection = await connect(api, made, 'rest', { baseUrl: `${MOCKS}/inflow`, auth: 'none' });
        const sync = await makeSync(api, t.id, restBody(connection, cols, 'History only feed'));
        // A finished run for her to see (started by alice).
        await api.post<InflowRun>(`/v1/inflow/syncs/${sync.id}/run`);
        await expect.poll(async () => (await runsOf(api, sync.id))[0]?.status, { timeout: 60_000 }).not.toMatch(/^(queued|running|paused)$/);
        const first = (await runsOf(api, sync.id))[0]!;
        if (first.status === 'failed') skipIfMockBlocked(first.error);
        const role = uniqueKey('e2e_inflowv', 41);
        let roleMade = false;
        let assigned = false;
        // Whatever fails from here on, the role and carol's roles are put back before the error goes on.
        const undo = async () => {
          if (assigned) await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: carol!.roleKeys });
          if (roleMade) await api.del(`/v1/workspaces/${WS}/roles/${role}`);
        };
        try {
          await api.put(`/v1/workspaces/${WS}/roles/${role}`, { name: role, description: null, permissions: ['view_inflow_runs'] });
          roleMade = true;
          await api.put(`/v1/tables/${t.id}/access/${role}`, { actions: ['view'], scopes: {} });
          assigned = true; // set first: a patch that fails half way is still undone
          await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: [role] });
        } catch (e) {
          await undo();
          throw e;
        }
        // Back to her own roles first: a role that is still assigned cannot be deleted.
        restore = undo;
        table = { made, api, tableId: t.id, syncName: sync.name };
      } catch (e) {
        await cleanup(api, made);
        throw e;
      }
    });

    test.afterEach(async () => {
      const r = restore;
      restore = null;
      const t = table;
      table = null;
      try {
        await r?.();
      } finally {
        if (t) await cleanup(t.api, t.made);
      }
    });

    test('carol sees the history but no Run now, preview, webhook secret or CSV import', async ({ page }) => {
      const requests: string[] = [];
      page.on('request', (r) => {
        if (r.method() !== 'GET') requests.push(`${r.method()} ${new URL(r.url()).pathname}`);
      });
      const ops = await openSync(page, 'carol', table!.tableId, table!.syncName);
      await expect(ops.getByTestId('run-item')).toHaveCount(1);
      await expect(ops.getByTestId('run-status').first()).not.toHaveText('');
      await expect(ops.getByTestId('run-counts').first()).toContainText('inserted');
      for (const name of ['Run now', 'Preview (dry run)', 'Cancel run', 'Generate secret', 'Rotate secret', 'Upload file', 'Import']) {
        await expect(ops.getByRole('button', { name, exact: true }), name).toHaveCount(0);
      }
      await expect(ops.getByTestId('webhook-panel')).toHaveCount(0);
      await expect(ops.getByTestId('csv-import')).toHaveCount(0);
      await expect(ops.getByText('Running a sync, previewing it and importing files need the manage_inflow permission.', { exact: true })).toBeVisible();
      // The list row has no Run now either.
      await expect(page.getByRole('button', { name: /^Run .* now$/ })).toHaveCount(0);
      expect(requests.filter((r) => /\/inflow\//.test(r))).toEqual([]);
    });

    test('carol gets the Inflow tab alone: the other tabs stay behind the modules gate', async ({ page }) => {
      await signIn(page, 'carol', 'builder');
      const tableUrl = `${process.env.BUILDER_URL}/w/${WS}/tables/${table!.tableId}`;
      await page.goto(`${tableUrl}?tab=inflow`);
      await expect(page.getByRole('button', { name: `Open sync ${table!.syncName}`, exact: true })).toBeVisible();
      const tabs = page.getByRole('navigation', { name: 'Table' });
      await expect(tabs.getByRole('link')).toHaveText(['Inflow']);
      for (const tab of ['columns', 'data', 'checks', 'workflows', 'access']) {
        await page.goto(`${tableUrl}?tab=${tab}`);
        await expect(page.getByText("You don't have access to Modules"), tab).toBeVisible();
      }
    });
  });
});
