import { expect, test, type Page, type Route } from '@playwright/test';
import { InflowSyncInputSchema, type InflowConnection, type InflowConnectorManifest, type InflowSync, type InflowSyncInput, type MemberDTO, type ModuleDTO, type TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';
import { emailFor } from '../../support/tenant';

const WS = WORKSPACE.slug;
type Api = Awaited<ReturnType<typeof platformAs>>;
// Track E's mock upstream (scripts/mocks, `npm run mocks`): /inflow/ answers 200 to `Authorization: Bearer inflow-secret-1234` (a public
// mock constant) and 401 otherwise. The server under test must run with INTEGRATIONS_ALLOW_PRIVATE=true or the loopback call is refused.
const MOCKS = envUrl('MOCKS_URL');
const MOCK_SECRET = 'inflow-secret-1234';
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');
const label = (p: string) => `${p} ${uniqueKey('n').slice(-7)}`;

type Endpoint = [string, string];
const READ: Endpoint[] = [
  ['/v1/inflow/connector-types', 'get'],
  ['/v1/workspaces/{ws}/inflow/connections', 'get'],
];
const CREATE: Endpoint[] = [
  ['/v1/workspaces/{ws}/inflow/connections', 'post'],
  ['/v1/inflow/connections/{id}', 'delete'],
];
const SECRET_TEST: Endpoint[] = [
  ['/v1/inflow/connections/{id}/secret', 'put'],
  ['/v1/inflow/connections/{id}/test', 'post'],
];
const SYNC_SETUP: Endpoint[] = [
  ['/v1/tables/{id}/inflow/syncs', 'get'],
  ['/v1/tables/{id}/inflow/syncs', 'post'],
  ['/v1/inflow/syncs/{id}', 'delete'],
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}/archive', 'post'],
  ['/v1/tables/{id}/purge', 'post'],
  ['/v1/modules/{id}', 'delete'],
];
const CAROL: Endpoint[] = [
  ['/v1/workspaces/{ws}/roles/{key}', 'put'],
  ['/v1/workspaces/{ws}/roles/{key}', 'delete'],
  ['/v1/workspaces/{ws}/members', 'get'],
  ['/v1/workspaces/{ws}/members/{userId}', 'patch'],
];

/** Skips (before anything is created) when the server's OpenAPI document lacks an endpoint THIS test calls, or the mock upstream it needs is down. */
async function requireStack(endpoints: Endpoint[], opts: { mock?: boolean } = {}) {
  const res = await fetch(`${PLATFORM}/v1/openapi.json`);
  expect(res.ok, 'GET /v1/openapi.json').toBe(true);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
  const missing = endpoints.filter(([p, method]) => !have.get(norm(p))?.[method]);
  test.skip(missing.length > 0, `Task 15 waits on Track E: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  if (opts.mock) {
    const up = await fetch(`${MOCKS}/inflow/items?size=1`).catch(() => null);
    test.skip(!up?.ok, `the Inflow mock upstream (${MOCKS}/inflow, Track E's scripts/mocks) is not running`);
  }
}

/** Removes the connections a test made (by id, and by the unique name for one the UI created); failures are logged, never thrown. */
async function cleanup(api: Api, made: { ids: string[]; names: string[]; table?: TableDTO; mod?: ModuleDTO }) {
  const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
  if (made.table) {
    const table = made.table;
    const syncs = await api.get<InflowSync[]>(`/v1/tables/${table.id}/inflow/syncs`).catch(() => [] as InflowSync[]);
    for (const s of syncs) await step(`sync ${s.id}`, () => api.del(`/v1/inflow/syncs/${s.id}`));
  }
  const all = await api.get<InflowConnection[]>(`/v1/workspaces/${WS}/inflow/connections`).catch(() => [] as InflowConnection[]);
  const byName = all.filter((c) => made.names.includes(c.name)).map((c) => c.id);
  for (const id of new Set([...made.ids, ...byName])) await step(`connection ${id}`, () => api.del(`/v1/inflow/connections/${id}`));
  if (made.table) {
    const table = made.table;
    await step('archive table', () => api.post(`/v1/tables/${table.id}/archive`));
    await step('purge table', () => api.post(`/v1/tables/${table.id}/purge`));
  }
  if (made.mod) {
    const mod = made.mod;
    await step('module', () => api.del(`/v1/modules/${mod.id}`));
  }
}

const openPage = async (page: Page, user: 'alice' | 'carol', query = '') => {
  await signIn(page, user, 'builder');
  await page.goto(`${BUILDER()}/w/${WS}/connections${query}`);
};

const rowOf = (page: Page, name: string) => page.getByTestId('connection-row').filter({ has: page.getByText(name, { exact: true }) });

/** A JSON answer for a cross-origin fetch (the platform is another origin than the builder), including the preflight. */
const fulfilJson = (route: Route, body: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': BUILDER(), 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' },
    body: JSON.stringify(body),
  });

// A hubspot-shaped OAuth connector, served to the browser only (Track H's manifests are not on every server): the UI must offer
// "Connect with OAuth" for a manifest whose auth includes oauth2_authorization_code.
const OAUTH_MANIFEST: InflowConnectorManifest = {
  key: 'hubspot',
  name: 'HubSpot',
  version: 1,
  auth: ['oauth2_authorization_code'],
  configSchema: { type: 'object', 'x-wb-type': 'object', properties: {}, additionalProperties: false },
  streams: [],
};
const oauthConnection = (name: string, oauth: InflowConnection['oauth']): InflowConnection => ({
  id: 'c0a80000-0000-4000-8000-00000000e2e1',
  workspaceId: 'w-e2e',
  connectorKey: 'hubspot',
  name,
  config: {},
  hasSecret: false,
  oauth,
  status: 'untested',
  lastTestedAt: null,
});

async function mockOauthWorld(page: Page, connection: InflowConnection) {
  await page.route('**/v1/inflow/connector-types', (r) => (r.request().method() === 'GET' ? fulfilJson(r, [OAUTH_MANIFEST]) : r.fallback()));
  await page.route('**/v1/workspaces/*/inflow/connections', (r) => (r.request().method() === 'GET' ? fulfilJson(r, [connection]) : r.fallback()));
}

test.describe('[builder-ui] connections @full', () => {
  test('creates a REST connection, sets a masked secret and tests it', async ({ page }) => {
    await requireStack([...READ, ...CREATE, ...SECRET_TEST], { mock: true });
    const api = await platformAs('alice');
    const made = { ids: [] as string[], names: [] as string[] };
    const name = label('REST feed');
    made.names.push(name);
    try {
      await openPage(page, 'alice');
      await page.getByRole('button', { name: 'New connection', exact: true }).first().click(); // no connections yet: the header and the empty state each offer one
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('combobox', { name: 'Connector', exact: true }).click();
      await page.getByRole('option', { name: 'REST API', exact: true }).click();
      await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
      await dialog.getByRole('textbox', { name: 'Base URL', exact: true }).fill(`${MOCKS}/inflow`);
      await dialog.getByRole('combobox', { name: 'Authentication', exact: true }).click();
      await page.getByRole('option', { name: 'bearer', exact: true }).click();
      await dialog.getByRole('button', { name: 'Create connection', exact: true }).click();
      // Created: the dialog stays open on the saved connection, with no secret yet.
      await expect(dialog.getByRole('heading', { name: 'Edit connection', exact: true })).toBeVisible();
      await expect(dialog.getByTestId('secret-state')).toHaveText('No secret set');
      const created = (await api.get<InflowConnection[]>(`/v1/workspaces/${WS}/inflow/connections`)).find((c) => c.name === name);
      expect(created, 'the connection exists on the server').toBeTruthy();
      made.ids.push(created!.id);
      expect(created!.config).toMatchObject({ baseUrl: `${MOCKS}/inflow`, auth: 'bearer' });

      // The secret is typed into a password field, never shown back: only "Secret set" remains, and the field is empty again.
      const secret = dialog.getByLabel('Secret', { exact: true });
      await expect(secret).toHaveAttribute('type', 'password');
      await expect(secret).toHaveAttribute('autocomplete', 'new-password');
      await secret.fill(MOCK_SECRET);
      await dialog.getByRole('button', { name: 'Save secret', exact: true }).click();
      await expect(dialog.getByTestId('secret-state')).toHaveText('Secret set');
      await expect(secret).toHaveValue('');
      expect((await api.get<InflowConnection[]>(`/v1/workspaces/${WS}/inflow/connections`)).find((c) => c.id === created!.id)?.hasSecret).toBe(true);
      await expect(page.locator('body')).not.toContainText(MOCK_SECRET);
      expect(page.url()).not.toContain(MOCK_SECRET);

      await dialog.getByRole('button', { name: 'Test connection', exact: true }).click();
      const result = dialog.getByTestId('test-result');
      await expect(result).toBeVisible();
      if (!/works/.test(await result.innerText()) && /private|loopback|blocked|not allowed|ssrf/i.test(await result.innerText())) {
        test.skip(true, `the server refused the mock upstream: run it with INTEGRATIONS_ALLOW_PRIVATE=true and the mock at ${MOCKS}`);
      }
      await expect(result.getByTestId('test-badge')).toHaveText('Connection works');
      await expect(page.locator('body')).not.toContainText(MOCK_SECRET);

      // The list shows the state after closing: secret set, tested ok.
      await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
      const row = rowOf(page, name);
      await expect(row.getByTestId('row-secret')).toHaveText('Secret set');
      await expect(row.getByTestId('row-status')).toHaveText('OK');
    } finally {
      await cleanup(api, made);
    }
  });

  test('Connect with OAuth navigates to the provider URL returned by the service', async ({ page }) => {
    await requireStack(READ);
    const name = label('HubSpot');
    const conn = oauthConnection(name, { connected: false, expiresAt: null });
    await mockOauthWorld(page, conn);
    // The service answers with a URL back on the builder (the callback's redirect), standing in for the provider round trip.
    let asked = '';
    await page.route('**/v1/inflow/oauth/hubspot/start*', (r) => {
      asked = r.request().url();
      return fulfilJson(r, { url: `${BUILDER()}/w/${WS}/connections?connection=${conn.id}&oauth=connected&keep=1` });
    });
    await openPage(page, 'alice');
    await rowOf(page, name).getByRole('button', { name: `Edit ${name}`, exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Connect with OAuth', exact: true }).click();
    // Landed back: a toast, and the OAuth params are gone from the address while the other one stays.
    await expect(page.locator('[data-sonner-toast]').filter({ hasText: /^Connected/ })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/w/${WS}/connections\\?keep=1$`));
    expect(new URL(asked).searchParams.get('connectionId')).toBe(conn.id);
  });

  test('an unsafe provider URL is refused with a visible error, and an error landing is shown as text', async ({ page }) => {
    await requireStack(READ);
    const name = label('HubSpot');
    const conn = oauthConnection(name, null);
    await mockOauthWorld(page, conn);
    await page.route('**/v1/inflow/oauth/hubspot/start*', (r) => fulfilJson(r, { url: 'javascript:alert(document.cookie)' }));
    await openPage(page, 'alice');
    await rowOf(page, name).getByRole('button', { name: `Edit ${name}`, exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Connect with OAuth', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('unsafe');
    expect(page.url()).toContain('/connections');
    expect(page.url()).not.toContain('javascript');

    // A failed authorisation lands with a reason: shown escaped and capped, never followed; the params are stripped.
    const hostile = encodeURIComponent('<img src=x onerror=alert(1)>');
    await page.goto(`${BUILDER()}/w/${WS}/connections?oauth=error&reason=${hostile}&keep=1`);
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'The provider reported' });
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('<img src=x onerror=alert(1)>');
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/connections\\?keep=1$`));
  });

  test('deleting a connection used by a sync is refused', async ({ page }) => {
    await requireStack([...READ, ...CREATE, ...SYNC_SETUP]);
    const api = await platformAs('alice');
    const made: { ids: string[]; names: string[]; table?: TableDTO; mod?: ModuleDTO } = { ids: [], names: [] };
    try {
      const mod = (made.mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E connections ${uniqueKey('m').slice(-6)}` }));
      const table = (made.table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: label('Vendors') }));
      await api.post(`/v1/tables/${table.id}/columns`, { key: 'external_id', label: 'External id', type: 'text', unique: true });
      await expect
        .poll(async () => (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'external_id')?.indexStatus, { timeout: 30_000 })
        .toBe('ready');
      const columnId = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'external_id')!.id;
      const name = label('In use');
      const connection = await api.post<InflowConnection>(`/v1/workspaces/${WS}/inflow/connections`, { connectorKey: 'rest', name, config: { baseUrl: `${MOCKS}/inflow`, auth: 'none' } });
      made.ids.push(connection.id);
      const body: InflowSyncInput = {
        connectionId: connection.id,
        name: label('Uses it'),
        stream: 'endpoint',
        params: { path: '/items', recordPath: '$.data' },
        filters: null,
        trigger: 'manual',
        scheduleCron: null,
        mapping: [{ source: '$.id', columnId }],
        upsertKeyColumnId: columnId,
        mode: 'full',
        cursorField: null,
        onDelete: 'keep',
        enabled: true,
      };
      const parsed = InflowSyncInputSchema.safeParse(body);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      await api.post<InflowSync>(`/v1/tables/${table.id}/inflow/syncs`, body);

      await openPage(page, 'alice');
      await rowOf(page, name).getByRole('button', { name: `Delete ${name}`, exact: true }).click();
      const confirm = page.getByRole('alertdialog');
      await expect(confirm).toContainText(name);
      await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
      // Refused: the reason is on the page (with the count of syncs), the row stays and so does the connection.
      await expect(page.getByRole('alert').filter({ hasText: 'still used by 1 sync' })).toBeVisible();
      await expect(rowOf(page, name)).toBeVisible();
      expect((await api.get<InflowConnection[]>(`/v1/workspaces/${WS}/inflow/connections`)).some((c) => c.id === connection.id)).toBe(true);
    } finally {
      await cleanup(api, made);
    }
  });

  // carol's role change is a fixture: set up before, restored after (whatever happens in between, and loudly when the restore fails).
  test('a member with view_inflow_runs only sees the list without write controls and fires no write request', async ({ page }) => {
    await requireStack([...READ, ...CREATE, ...CAROL]);
    const api = await platformAs('alice');
    const made = { ids: [] as string[], names: [] as string[] };
    const members = await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`);
    const carol = members.find((m) => m.email === emailFor('carol'));
    expect(carol, 'carol exists in the seed').toBeTruthy();
    expect(carol!.role, 'carol starts as a plain member').toBe('member');
    expect(carol!.status, 'carol starts active').toBe('active');
    const role = uniqueKey('e2e_connv', 41);
    let roleMade = false;
    let assigned = false;
    const undo = async () => {
      if (assigned) await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: carol!.roleKeys });
      if (roleMade) await api.del(`/v1/workspaces/${WS}/roles/${role}`);
    };
    try {
      const name = label('Read only');
      const c = await api.post<InflowConnection>(`/v1/workspaces/${WS}/inflow/connections`, { connectorKey: 'rest', name, config: { baseUrl: `${MOCKS}/inflow`, auth: 'none' } });
      made.ids.push(c.id);
      await api.put(`/v1/workspaces/${WS}/roles/${role}`, { name: role, description: null, permissions: ['view_inflow_runs'] });
      roleMade = true;
      assigned = true; // set first: a patch that fails half way is still undone
      await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: [role] });

      const writes: string[] = [];
      page.on('request', (r) => {
        if (r.method() !== 'GET' && /\/inflow\//.test(r.url())) writes.push(`${r.method()} ${new URL(r.url()).pathname}`);
      });
      await openPage(page, 'carol');
      await expect(rowOf(page, name)).toBeVisible();
      await expect(rowOf(page, name).getByTestId('row-status')).not.toHaveText('');
      for (const b of ['New connection', `Edit ${name}`, `Delete ${name}`]) await expect(page.getByRole('button', { name: b, exact: true }), b).toHaveCount(0);
      await expect(page.getByText('Creating, editing, testing and connecting need the manage_inflow permission.', { exact: true })).toBeVisible();
      // Let anything late settle before asserting that nothing was written.
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(500);
      expect(writes).toEqual([]);
    } finally {
      try {
        await undo();
      } finally {
        await cleanup(api, made);
      }
    }
  });
});
