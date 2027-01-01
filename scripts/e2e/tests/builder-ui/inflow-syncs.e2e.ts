import { expect, test, type Page } from '@playwright/test';
import { PlatformHttpError, type InflowConnection, type InflowSync, type ModuleDTO, type TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;
type Api = Awaited<ReturnType<typeof platformAs>>;
// Track N's mock APIs (scripts/mocks, `npm run mocks`), with Track E's /inflow feed: GET /inflow/items → {data: [{id, name,
// amount, updated_at}], total}. The server under test must run with INTEGRATIONS_ALLOW_PRIVATE=true, or a fetch from this
// loopback address (the schema inference here) is refused.
const MOCKS = envUrl('MOCKS_URL');
const label = (p: string) => `${p} ${uniqueKey('n').slice(-7)}`;

/** What both cases call: the screens' data, the setup and the cleanup. */
const BASE: [string, string][] = [
  ['/v1/inflow/connector-types', 'get'],
  ['/v1/workspaces/{ws}/inflow/connections', 'get'],
  ['/v1/workspaces/{ws}/inflow/connections', 'post'],
  ['/v1/inflow/connections/{id}', 'delete'],
  ['/v1/tables/{id}/inflow/syncs', 'get'],
  ['/v1/inflow/infer-schema', 'post'],
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}/archive', 'post'],
  ['/v1/tables/{id}/purge', 'post'],
  ['/v1/modules/{id}', 'delete'],
];
/** Case 1 creates a sync, so it also calls these (the list shows each sync's last run, and cleanup deletes the sync). */
const CREATES: [string, string][] = [
  ['/v1/tables/{id}/inflow/syncs', 'post'],
  ['/v1/inflow/syncs/{id}/runs', 'get'],
  ['/v1/inflow/syncs/{id}', 'delete'],
];
/** Case 2 only reads: it never creates a sync through the UI, and the server refusal it checks is a POST. */
const REFUSES: [string, string][] = [['/v1/tables/{id}/inflow/syncs', 'post']];

type Made = { mod?: ModuleDTO; table?: TableDTO; connection?: InflowConnection };

/** A fresh module and table with a unique `external_id` (index ready), `name` and `amount`; a REST connection to the mock feed. */
async function setup(api: Api, made: Made) {
  const mod = (made.mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E sync ${uniqueKey('m').slice(-6)}` }));
  const table = (made.table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: label('Vendors') }));
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'external_id', label: 'External id', type: 'text', unique: true });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  // The upsert key must be unique with a finished index (upsert_key_not_ready otherwise): wait for it.
  await expect
    .poll(async () => (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'external_id')?.indexStatus, { timeout: 30_000 })
    .toBe('ready');
  const connection = (made.connection = await api.post<InflowConnection>(`/v1/workspaces/${WS}/inflow/connections`, {
    connectorKey: 'rest',
    name: label('Mock feed'),
    config: { baseUrl: `${MOCKS}/inflow`, auth: 'none' },
  }));
  return { mod, table, connection };
}

/** Removes what `setup` made so far: syncs, connection, then table and module. Leftovers would leak, so failures are logged. */
async function cleanup(api: Api, m: Made) {
  const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
  if (m.table) {
    const table = m.table;
    const syncs = await api.get<InflowSync[]>(`/v1/tables/${table.id}/inflow/syncs`).catch(() => [] as InflowSync[]);
    for (const sync of syncs) await step(`sync ${sync.id}`, () => api.del(`/v1/inflow/syncs/${sync.id}`));
  }
  if (m.connection) {
    const connection = m.connection;
    await step('connection', () => api.del(`/v1/inflow/connections/${connection.id}`));
  }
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

async function openInflow(page: Page, tableId: string) {
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${tableId}?tab=inflow`);
}

/** Fills the source (connection, request path, records path), infers the fields from the mock feed and confirms them. */
async function pickSourceAndInfer(page: Page, connectionName: string) {
  await page.getByRole('button', { name: 'Add sync', exact: true }).click();
  const editor = page.getByTestId('sync-editor');
  await page.getByRole('combobox', { name: 'Connection', exact: true }).click();
  await page.getByRole('option', { name: `${connectionName} (rest)`, exact: true }).click();
  await editor.getByLabel('Request path', { exact: true }).fill('/items');
  await editor.getByLabel('Records path', { exact: true }).fill('$.data');
  await editor.getByRole('button', { name: 'Infer from sample', exact: true }).click();
  const confirm = editor.getByRole('button', { name: 'Confirm inferred types', exact: true });
  const failed = editor.getByTestId('infer-error');
  await expect(confirm.or(failed)).toBeVisible();
  // The server fetches the sample from the loopback mock: without INTEGRATIONS_ALLOW_PRIVATE=true it refuses. That is a setup
  // gap, not a regression, so say so instead of failing.
  if (await failed.isVisible()) {
    const reason = await failed.innerText();
    test.skip(/private|loopback|blocked|not allowed|ssrf/i.test(reason), `schema inference failed (${reason}): is the server running with INTEGRATIONS_ALLOW_PRIVATE=true and the mock feed at ${MOCKS}?`);
    throw new Error(`schema inference failed: ${reason}`);
  }
  await confirm.click();
  await expect(editor.getByText('Types confirmed.')).toBeVisible();
  return editor;
}

test.describe('[builder-ui] inflow syncs @core', () => {
  // Each test skips (before creating anything) only when the server's OpenAPI document lacks an endpoint IT calls, or the
  // mock feed is not running. Once they are there the test runs for real. Path parameter names are ignored.
  async function requireStack(extra: [string, string][]) {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
    const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
    const missing = [...BASE, ...extra].filter(([path, method]) => !have.get(norm(path))?.[method]);
    test.skip(missing.length > 0, `Task 13 waits on Track E: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
    const mock = await fetch(`${MOCKS}/inflow/items?size=1`).catch(() => null);
    test.skip(!mock?.ok, `the Inflow mock feed (${MOCKS}/inflow/items, Track E's scripts/mocks) is not running`);
  }

  test('creates a scheduled REST sync with mapping, upsert key, incremental cursor and a preset schedule', async ({ page }) => {
    await requireStack(CREATES);
    const api = await platformAs('alice');
    const made: Made = {};
    try {
      const s = await setup(api, made);
      await openInflow(page, s.table.id);
      const editor = await pickSourceAndInfer(page, s.connection.name);
      await editor.getByRole('textbox', { name: 'Sync name', exact: true }).fill('Vendors feed');

      // Auto-map matches the snake-cased fields of the sample to columns (name, amount); the key comes from a row of its own.
      await editor.getByRole('button', { name: 'Auto-map', exact: true }).click();
      await expect(editor.getByTestId('mapping-row')).toHaveCount(2);
      await editor.getByRole('button', { name: 'Add row', exact: true }).click();
      await editor.getByLabel('Source path, row 3', { exact: true }).fill('$.id');
      await editor.getByRole('combobox', { name: 'Column, row 3', exact: true }).click();
      await page.getByRole('option', { name: 'External id', exact: true }).click();
      await expect(editor.getByTestId('mapping-issue')).toHaveCount(0); // a numeric id into a text column is fine

      await editor.getByRole('combobox', { name: 'Upsert key', exact: true }).click();
      await page.getByRole('option', { name: 'External id', exact: true }).click();
      await editor.getByRole('combobox', { name: 'Mode', exact: true }).click();
      await page.getByRole('option', { name: /^Incremental/ }).click();
      await editor.getByLabel('Cursor field', { exact: true }).fill('updated_at');
      await editor.getByRole('combobox', { name: 'Trigger', exact: true }).click();
      await page.getByRole('option', { name: 'Schedule', exact: true }).click();
      await editor.getByRole('combobox', { name: 'Schedule', exact: true }).click();
      await page.getByRole('option', { name: 'Every 15 minutes', exact: true }).click();

      await editor.getByRole('button', { name: 'Create sync', exact: true }).click();
      const row = page.getByTestId('sync-row').filter({ hasText: 'Vendors feed' });
      await expect(row).toBeVisible();
      await expect(row.getByTestId('sync-schedule')).toHaveText('Every 15 minutes');
      await expect(page.getByTestId('sync-unsaved')).toHaveCount(0);

      const syncs = await api.get<InflowSync[]>(`/v1/tables/${s.table.id}/inflow/syncs`);
      expect(syncs).toHaveLength(1);
      const sync = syncs[0]!;
      const externalId = (await api.get<TableDTO>(`/v1/tables/${s.table.id}`)).columns.find((c) => c.key === 'external_id')!;
      expect(sync.scheduleCron).toBe('*/15 * * * *');
      expect(sync.mapping.length).toBeGreaterThanOrEqual(2);
      expect(sync.upsertKeyColumnId).toBe(externalId.id);
      expect(sync.mode).toBe('incremental');
      expect(sync.cursorField).toBe('updated_at');
      expect(sync.trigger).toBe('schedule');
      expect(sync.params).toMatchObject({ path: '/items', recordPath: '$.data' });
    } finally {
      await cleanup(api, made);
    }
  });

  test('a mistyped mapping row shows the type problem inline, and the server refuses a bad mapping target', async ({ page }) => {
    await requireStack(REFUSES);
    const api = await platformAs('alice');
    const made: Made = {};
    try {
      const s = await setup(api, made);
      await openInflow(page, s.table.id);
      const posts: string[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().includes('/inflow/syncs')) posts.push(r.url());
      });
      const editor = await pickSourceAndInfer(page, s.connection.name);

      // The sample says `name` is text; the Amount column is a number: the row shows the problem before anything is sent. The
      // types are inferred (the builder's guess: the server checks only connector-described types), so it warns, not blocks.
      await editor.getByRole('button', { name: 'Add row', exact: true }).click();
      await editor.getByLabel('Source path, row 1', { exact: true }).fill('$.name');
      await editor.getByRole('combobox', { name: 'Column, row 1', exact: true }).click();
      await page.getByRole('option', { name: 'Amount', exact: true }).click();
      const warning = editor.getByTestId('mapping-row').first().getByTestId('mapping-warning');
      await expect(warning).toBeVisible();
      await expect(warning).toContainText(/number/i);
      expect(posts).toHaveLength(0);
      await expect(page.getByTestId('sync-unsaved')).toBeVisible(); // the draft is unsaved and says so

      // The server refuses a bad mapping target: a system column is never a target (type_mismatch, issue path mapping[0]).
      const system = (await api.get<TableDTO>(`/v1/tables/${s.table.id}`)).columns.find((c) => c.isSystem)!;
      const err = await api
        .post(`/v1/tables/${s.table.id}/inflow/syncs`, {
          connectionId: s.connection.id,
          name: 'Refused',
          stream: 'endpoint',
          params: { path: '/items', recordPath: '$.data' },
          filters: null,
          trigger: 'manual',
          scheduleCron: null,
          mapping: [{ source: '$.id', columnId: system.id }],
          upsertKeyColumnId: null,
          mode: 'full',
          cursorField: null,
          onDelete: 'keep',
          enabled: true,
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(PlatformHttpError);
      const refused = err as PlatformHttpError;
      expect(refused.code).toBe('type_mismatch');
      expect(refused.details).toMatchObject({ boundary: 'inflow.mapping', issues: [{ path: 'mapping[0]' }] });
      expect(await api.get<InflowSync[]>(`/v1/tables/${s.table.id}/inflow/syncs`)).toHaveLength(0);
    } finally {
      await cleanup(api, made);
    }
  });
});
