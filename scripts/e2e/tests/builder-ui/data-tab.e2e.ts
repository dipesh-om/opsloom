import { expect, test } from '@playwright/test';
import type { ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { addBuilderRow, cell, chip, header } from '../../support/grid';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');

// The Data tab is the shared grid of @wb/core/table-grid (Track G). While the server's OpenAPI document lacks an
// endpoint the grid calls, these tests skip before anything is created; once they are there they run for real.
const NEEDED: [string, string][] = [
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}/rows', 'post'],
  ['/v1/tables/{id}/rows', 'get'],
  ['/v1/tables/{id}/my-access', 'get'],
  ['/v1/tables/{id}/user-state', 'get'],
  ['/v1/tables/{id}/user-state', 'put'],
];

test.beforeAll(async () => {
  const res = await fetch(`${PLATFORM}/v1/openapi.json`);
  expect(res.ok, 'GET /v1/openapi.json').toBe(true);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
  const missing = NEEDED.filter(([p, m]) => !have.get(norm(p))?.[m]);
  test.skip(missing.length > 0, `Task 5 waits on ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')}: not on this server yet`);
});

/** A module with a table (`name` text, `qty` number), made through the API as alice; archived and purged afterwards. */
async function makeTable() {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E data ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `Data ${uniqueKey('t').slice(-6)}` });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'qty', label: 'Qty', type: 'number' });
  const cleanup = async () => {
    const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
    await step('archive', () => api.post(`/v1/tables/${table.id}/archive`, {}));
    await step('purge', () => api.post(`/v1/tables/${table.id}/purge`, {}));
    await step('module', () => api.del(`/v1/modules/${mod.id}`));
  };
  return { api, table, cleanup };
}

test.describe('[builder-ui] data tab @core', () => {
  test('shows the shared grid with the table columns and saves a new row', async ({ page }) => {
    const { api, table, cleanup } = await makeTable();
    try {
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/tables/${table.id}?tab=data`);
      await expect(header(page, 'Name')).toBeVisible();
      await expect(header(page, 'Qty')).toBeVisible();

      await page.getByRole('button', { name: 'New row', exact: true }).click();
      const draft = page.locator('[role=row][aria-label="New row"]');
      await draft.locator('[data-column="name"]').dblclick();
      await page.getByLabel('Edit cell').fill('Widget');
      await page.keyboard.press('Tab');
      await draft.locator('[data-column="qty"]').dblclick();
      await page.getByLabel('Edit cell').fill('3');
      await page.keyboard.press('Enter');
      await expect(cell(page, 'Widget', 'qty')).toHaveAttribute('data-value', '3');

      await page.reload();
      await expect(cell(page, 'Widget', 'qty')).toHaveAttribute('data-value', '3');
      const rows = await api.get<{ rows: { values: Record<string, unknown> }[] }>(`/v1/tables/${table.id}/rows`, {});
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]!.values).toMatchObject({ name: 'Widget', qty: 3 });
    } finally {
      await cleanup();
    }
  });

  test('filters set on the data tab survive a reload (shared persistence)', async ({ page }) => {
    const { api, table, cleanup } = await makeTable();
    try {
      await api.post(`/v1/tables/${table.id}/rows`, { values: { name: 'One', qty: 1 } });
      await api.post(`/v1/tables/${table.id}/rows`, { values: { name: 'Five', qty: 5 } });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/tables/${table.id}?tab=data`);
      await expect(cell(page, 'One', 'qty')).toBeVisible();
      await addBuilderRow(page, { column: 'Qty', op: 'is greater than', value: '1' });
      await expect(chip(page, 'Qty is greater than 1')).toBeVisible();
      await expect(cell(page, 'One', 'qty')).toHaveCount(0);
      await expect(cell(page, 'Five', 'qty')).toBeVisible();
      await page.waitForTimeout(1200); // the saved state follows 500 ms after the last change

      await page.reload();
      await expect(chip(page, 'Qty is greater than 1')).toBeVisible();
      await expect(cell(page, 'Five', 'qty')).toBeVisible();
      expect(new URL(page.url()).searchParams.get('tab')).toBe('data');
      // a fresh visit without the URL state gets the user's saved state back
      await page.goto(`${BUILDER()}/w/${WS}/tables/${table.id}?tab=data`);
      await expect(chip(page, 'Qty is greater than 1')).toBeVisible();
    } finally {
      await cleanup();
    }
  });

  test('a row opens in the ops record page in a new tab', async ({ page }) => {
    const { api, table, cleanup } = await makeTable();
    try {
      const row = await api.post<{ id: string }>(`/v1/tables/${table.id}/rows`, { values: { name: 'Opener', qty: 2 } });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/tables/${table.id}?tab=data`);
      await expect(cell(page, 'Opener', 'name')).toBeVisible();
      // The ops app need not run: the new tab's request is answered here, and its URL is what is checked.
      const opsPath = `/${WS}/t/${table.id}/r/${row.id}`;
      await page.context().route((u) => u.pathname === opsPath, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>ops</title>' }));
      const popup = page.waitForEvent('popup');
      await cell(page, 'Opener', 'name').click({ modifiers: ['Control'] }); // ctrl-click opens the row in a new tab
      const opened = await popup;
      await opened.waitForURL((u) => u.pathname === opsPath);
      expect(new URL(opened.url()).origin).toBe(new URL(envUrl('NEXT_PUBLIC_OPS_URL', 'OPS_URL')).origin);
      expect(page.url()).toContain('tab=data'); // the builder tab is left where it was
      await opened.close();
    } finally {
      await cleanup();
    }
  });
});
