import { expect, test } from '@playwright/test';
import type { ModuleDTO, TableDTO, WorkflowSummaryDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] workflows list @core', () => {
  test('shows the status column label without fetching each bound table', async ({ page }) => {
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E list ${uniqueKey('m').slice(-6)}` });
    const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Listed' });
    const label = `Stage ${uniqueKey('l').slice(-5)}`;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=workflows`);
    await page.getByRole('button', { name: 'Add workflow' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Workflow name').fill('Listed flow');
    await dialog.getByLabel('Workflow key').fill(uniqueKey('e2e_wf'));
    await dialog.getByLabel('Status column label').fill(label);
    await dialog.getByLabel('Status column key').fill(uniqueKey('e2e_st'));
    await dialog.getByRole('button', { name: 'Add workflow' }).click();
    await expect(page.getByTestId('binding-row').filter({ hasText: label })).toBeVisible();

    // the API carries the label
    const list = await api.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${WS}/workflows`);
    expect(list.some((w) => w.statusColumnLabel === label)).toBe(true);

    // and the page shows it with no per-table request
    const tableGets: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'GET' && /\/v1\/tables\/[^/]+$/.test(new URL(r.url()).pathname)) tableGets.push(r.url());
    });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows`);
    const row = page.getByTestId('workflow-row').filter({ hasText: `› ${label}` });
    // the list pages at 50 rows: the new workflow may be on a later page
    await expect(page.getByTestId('workflow-row').first()).toBeVisible();
    while ((await row.count()) === 0 && (await page.getByTestId('workflows-more').isEnabled().catch(() => false))) {
      const n = await page.getByTestId('workflow-row').count();
      await page.getByTestId('workflows-more').click();
      await expect.poll(() => page.getByTestId('workflow-row').count()).toBeGreaterThan(n);
    }
    await expect(row).toBeVisible();
    expect(tableGets).toEqual([]);
  });
});
