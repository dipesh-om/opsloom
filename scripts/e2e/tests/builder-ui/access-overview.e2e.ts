import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO, WorkflowDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { emailFor } from '../../support/tenant';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

// SP1-08: Settings > Access overview. alice owns a throwaway workspace ('E2E access ' prefix; workspaces cannot be deleted
// through the API) with roles viewer and editor, one module, one table and one workflow; the matrix must match the grants API.
const BUILDER = () => envUrl('BUILDER_URL');

interface Fx { slug: string; moduleId: string; tableId: string; workflowId: string }

async function makeWorkspace(): Promise<Fx> {
  const alice = await platformAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `E2E access ${uniqueKey('w', 24)}` });
  await alice.put(`/v1/workspaces/${ws.slug}/roles/viewer`, { name: 'Viewer', description: null, permissions: [] });
  await alice.put(`/v1/workspaces/${ws.slug}/roles/editor`, { name: 'Editor', description: null, permissions: [] });
  const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${ws.slug}/modules`, { key: 'ops', name: 'Ops' });
  const table = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: 'items', name: 'Items' });
  await alice.put(`/v1/modules/${mod.id}/access/viewer`, { actions: ['view'], scopes: {} });
  await alice.put(`/v1/tables/${table.id}/access/editor`, { actions: ['view', 'edit'], scopes: {} });
  const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.slug}/workflows`, { key: uniqueKey('e2e_ao'), name: 'Intake' });
  await alice.put(`/v1/workflows/${wf.id}/access/viewer`, { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false });
  return { slug: ws.slug, moduleId: mod.id, tableId: table.id, workflowId: wf.id };
}

async function axeClean(page: Page, width: number): Promise<void> {
  await page.waitForTimeout(500);
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { target: string[] }[] }[] }> } }).axe;
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
  });
  expect(violations, `@${width}`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `@${width} scrolls sideways`).toBeLessThanOrEqual(0);
}

test.describe('[builder-ui] access overview @full', () => {
  test('the matrix matches the grants; each link opens the right screen', async ({ page }) => {
    test.setTimeout(180_000);
    const fx = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${fx.slug}/settings/access`);
    await expect(page.getByTestId('access-overview-status')).toContainText(`${await rolesCount(fx)} roles`);
    const table = page.getByTestId('access-overview-table');
    const header = table.getByRole('columnheader');
    const col = async (name: string) => (await header.allInnerTexts()).findIndex((t) => t.trim() === name);
    const viewer = await col('Viewer');
    const editor = await col('Editor');
    expect(viewer).toBeGreaterThan(0);
    expect(editor).toBeGreaterThan(0);

    const tableRow = page.getByTestId('access-table-items');
    for (const full of ['Owner', 'Admin']) await expect(tableRow.getByRole('cell').nth(await col(full))).toHaveText('all');
    await expect(tableRow.getByRole('cell').nth(editor)).toHaveText('view, edit');
    await expect(tableRow.getByRole('cell').nth(viewer)).toHaveText('view (module default)');
    await expect(page.getByTestId('access-module-ops').getByRole('cell').nth(viewer)).toHaveText('view');
    await expect(page.getByTestId('access-module-ops').getByRole('cell').nth(editor)).toHaveText('none');
    const flowRow = page.locator('[data-testid^="access-workflow-"]').first();
    await expect(flowRow.getByRole('cell').nth(viewer)).toHaveText('start, view runs');
    await expect(flowRow.getByRole('cell').nth(editor)).toHaveText('none');

    // not platform staff: no console link
    await expect(page.getByRole('link', { name: 'Open in platform console' })).toHaveCount(0);

    // links
    await page.getByRole('link', { name: 'Items: open table access' }).click();
    await expect(page).toHaveURL(new RegExp(`/tables/${fx.tableId}\\?tab=access`));
    await page.goBack();
    await page.getByRole('link', { name: 'View Items as Editor' }).click();
    await expect(page).toHaveURL(/as=role%3Aeditor/);
    await page.goto(`${BUILDER()}/w/${fx.slug}/settings/access`);
    await page.getByRole('link', { name: 'Ops: open module access' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.goto(`${BUILDER()}/w/${fx.slug}/settings/access`);
    await page.getByRole('link', { name: 'Intake: open workflow access' }).click();
    await expect(page).toHaveURL(new RegExp(`/workflows/${fx.workflowId}\\?tab=access`));
    await expect(page.getByRole('tab', { name: 'Access' })).toHaveAttribute('aria-selected', 'true');
  });

  test('a cold load is one grants request (not one per object); a failed load can be retried', async ({ page }) => {
    const fx = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await page.goto(`${BUILDER()}/w/${fx.slug}/settings/access`);
    await expect(page.getByTestId('access-overview-status')).toContainText('roles');
    expect(urls.filter((u) => /\/v1\/workspaces\/[^/]+\/access-overview/.test(u))).toHaveLength(1);
    expect(urls.filter((u) => /\/v1\/(modules|tables|workflows)\/[^/]+\/access(\?|$)/.test(u))).toHaveLength(0);

    let fail = true;
    await page.route(/\/access-overview/, (route) => (fail ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'boom' }) }) : route.continue()));
    await page.reload();
    await expect(page.getByText("Couldn't load the access overview")).toBeVisible();
    fail = false;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('access-overview-status')).toContainText('roles');
  });

  test('a member without Manage access is told so', async ({ page }) => {
    const fx = await makeWorkspace();
    const alice = await platformAs('alice');
    // dave joins as a member whose role opens the builder (manage_forms) but not access management
    await alice.put(`/v1/workspaces/${fx.slug}/roles/viewer`, { name: 'Viewer', description: null, permissions: ['manage_forms'] });
    const [r] = await alice.post<{ link: string }[]>(`/v1/workspaces/${fx.slug}/invitations`, { emails: [emailFor('dave')], role: 'member', roleKeys: ['viewer'], attributes: {} });
    await (await platformAs('dave')).post(`/v1/invitations/${r!.link.split('/').pop()!}/accept`);
    await signIn(page, 'dave', 'builder');
    await page.goto(`${BUILDER()}/w/${fx.slug}/settings/access`);
    await expect(page.getByText("You can't open the access overview")).toBeVisible();
    await expect(page.getByText('This needs the Manage access permission')).toBeVisible();
  });

  test('375 / 1024 / 1440: axe clean, no sideways page scroll, 44px targets, screenshots', async ({ page }) => {
    test.setTimeout(180_000);
    const fx = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    const dir = process.env.WB_SHOTS_DIR;
    if (dir) fs.mkdirSync(dir, { recursive: true });
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${BUILDER()}/w/${fx.slug}/settings/access`);
      await expect(page.getByTestId('access-table-items')).toBeVisible();
      await expect(page.getByTestId('access-overview-status')).not.toContainText('Loading');
      await axeClean(page, width);
      if (width < 600) {
        const h = await page.getByRole('link', { name: 'Items: open table access' }).evaluate((a) => a.getBoundingClientRect().height);
        expect(h, 'row link touch target').toBeGreaterThanOrEqual(44);
      }
      if (dir) await page.screenshot({ path: path.join(dir, `access-overview-${width}.png`) });
    }
  });
});

async function rolesCount(fx: Fx): Promise<string> {
  const alice = await platformAs('alice');
  return String((await alice.get<unknown[]>(`/v1/workspaces/${fx.slug}/roles`)).length);
}
