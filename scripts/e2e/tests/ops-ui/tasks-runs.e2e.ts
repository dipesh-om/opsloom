import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { pickOption } from '../../support/select';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';
import { createWorkflow, publish } from '../../support/factory';

// track-g Task 15: My tasks, Recent runs and the standalone run view. Engine-gated like status-actions.e2e.ts: the
// fixture `makeEveryTypeTable({withWorkflow: true})` binds workflow `approval` (Draft → Review → Approved) to column
// `status`; erin can act on it in the workspace. Runs are started through the API (POST /v1/tables/:id/rows/:rowId/runs/:col,
// POST /v1/workflows/:id/runs).
const ws = WORKSPACE.slug;

test.beforeEach(async () => {
  await requires('engine');
});
test.afterEach(archiveFixtures);

async function startBound(fx: EveryTypeTable, rowName: string, as: 'alice' | 'bob' = 'alice'): Promise<string> {
  const api = await apiAs(as);
  const run = await api.post<{ id: string }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows[rowName]}/runs/${fx.columns.status!.id}`, { input: {} });
  return run.id;
}

const taskFor = (page: Page, runId: string) => page.locator(`[data-testid="task-item"][data-run-id="${runId}"]`);

test.describe('[ops-ui] my tasks and recent runs @full', () => {
  test('a running run actionable by erin appears in her tasks; acting removes it', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    const runId = await startBound(fx, 'apple');
    await signIn(page, 'erin', 'ops');
    await page.goto(`/${ws}/tasks`);
    const task = taskFor(page, runId);
    await expect(task).toBeVisible();
    await task.getByRole('button', { name: 'Submit' }).click();
    await page.getByRole('dialog').getByLabel('Note').fill('ready');
    await page.getByTestId('action-submit').click();
    await expect(task).toHaveCount(0);
  });

  test('a filter change is a history step: Back undoes it', async ({ page }) => {
    await signIn(page, 'erin', 'ops');
    await page.goto(`/${ws}/runs`);
    const status = page.getByRole('combobox', { name: 'Status', exact: true });
    await pickOption(page, 'Status', 'failed');
    await expect(page).toHaveURL(/status=failed/);
    await page.goBack();
    await expect(page).not.toHaveURL(/status=/);
    await expect(status).toHaveText('All statuses');
  });

  test('filter tasks by table and workflow', async ({ page }) => {
    test.setTimeout(180_000);
    const a = await makeEveryTypeTable({ withWorkflow: true });
    const b = await makeEveryTypeTable({ withWorkflow: true });
    const runA = await startBound(a, 'apple');
    const runB = await startBound(b, 'apple');
    await signIn(page, 'erin', 'ops');
    await page.goto(`/${ws}/tasks`);
    await expect(taskFor(page, runA)).toBeVisible();
    await expect(taskFor(page, runB)).toBeVisible();

    await pickOption(page, 'Table', `${a.moduleKey} / items`);
    await expect(page).toHaveURL(new RegExp(`table=${a.itemsId}`));
    await expect(taskFor(page, runA)).toBeVisible();
    await expect(taskFor(page, runB)).toHaveCount(0);

    // the filter survives a reload (it is in the URL); the workflow filter narrows further
    await page.reload();
    await expect(taskFor(page, runB)).toHaveCount(0);
    await pickOption(page, 'Workflow', 'approval');
    await expect(page).toHaveURL(/workflow=/);
    await expect(taskFor(page, runA)).toBeVisible();
  });

  test('recent runs: bound opens the row, standalone opens the run view with its timeline', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    const bound = await startBound(fx, 'apple');
    const alice = await apiAs('alice');
    const flow = await createWorkflow(alice, { ws, states: ['draft', 'done'], transitions: [{ key: 'finish', from: 'draft', to: 'done', roles: [] }] });
    await publish(alice, flow);
    const standalone = await alice.post<{ id: string }>(`/v1/workflows/${flow.id}/runs`, { input: {} });
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${ws}/runs`);
    await page.locator(`[data-testid="run-item"][data-run-id="${bound}"] a`).click();
    await expect(page).toHaveURL(new RegExp(`/t/${fx.itemsId}/r/${fx.rows.apple}`));

    await page.goto(`/${ws}/runs`);
    await page.locator(`[data-testid="run-item"][data-run-id="${standalone.id}"] a`).click();
    await expect(page).toHaveURL(new RegExp(`/runs/${standalone.id}$`));
    await expect(page.getByRole('region', { name: 'Timeline' }).getByText('Start', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Context' })).toBeVisible();
  });

  test('a transition elsewhere updates My tasks without reload', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    const runId = await startBound(fx, 'apple');
    await signIn(page, 'erin', 'ops');
    await page.goto(`/${ws}/tasks`);
    await expect(taskFor(page, runId)).toBeVisible();
    // bob moves the run out of erin's reach through the API
    await (await apiAs('bob')).post(`/v1/runs/${runId}/transitions/submit`, { input: { note: 'ready' } });
    await (await apiAs('bob')).post(`/v1/runs/${runId}/transitions/approve`, { input: {}, confirmWarnings: true });
    await expect(taskFor(page, runId)).toHaveCount(0, { timeout: 5_000 });
  });
});
