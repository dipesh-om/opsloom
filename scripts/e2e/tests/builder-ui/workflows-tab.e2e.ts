import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;

/** A fresh module and table, made through the API as alice. */
async function makeTable(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E wf ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  return { api, table };
}

/** Adds a workflow named `name` with a status column labelled `label`; keys are unique per run (workflow keys are workspace-wide). */
async function addWorkflow(page: Page, name: string, label: string) {
  await page.getByRole('button', { name: 'Add workflow' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Workflow name').fill(name);
  await dialog.getByLabel('Workflow key').fill(uniqueKey('e2e_wf'));
  await dialog.getByLabel('Status column label').fill(label);
  await dialog.getByLabel('Status column key').fill(uniqueKey('e2e_st'));
  await dialog.getByRole('button', { name: 'Add workflow' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByTestId('binding-row').filter({ hasText: label })).toBeVisible();
}

test.describe('[builder-ui] workflows tab @core', () => {
  // Track D's binding endpoint: while the server's OpenAPI document lacks it these tests are skipped (nothing is created).
  // Once it is there they run for real, and a regression that removes it fails the `expect` below instead of skipping.
  test.beforeAll(async () => {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    test.skip(!doc.paths['/v1/tables/{id}/workflows']?.post, 'Task 6 waits on Track D: POST /v1/tables/:id/workflows is not on this server yet');
  });

  test('adds two workflows to one table, each with its own status column', async ({ page }) => {
    const { api, table } = await makeTable('Bindings');
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=workflows`);
    await addWorkflow(page, 'Onboarding flow', 'Onboarding');
    await addWorkflow(page, 'Compliance flow', 'Compliance');

    const got = await api.get<TableDTO>(`/v1/tables/${table.id}`);
    expect(got.workflows).toHaveLength(2);
    expect(new Set(got.workflows.map((w) => w.statusColumnId)).size).toBe(2);
    expect(got.columns.filter((c) => c.type === 'status')).toHaveLength(2);

    const row = page.getByTestId('binding-row').filter({ hasText: 'Compliance' });
    await row.getByLabel('Start policy', { exact: true }).click();
    await page.getByRole('option', { name: 'When a record is created' }).click();
    const patched = page.waitForResponse((r) => r.url().includes('/table-workflows/') && r.request().method() === 'PATCH');
    await row.getByRole('button', { name: 'Save' }).click();
    expect((await patched).ok()).toBe(true);
    await page.reload();
    await expect(page.getByTestId('binding-row').filter({ hasText: 'Compliance' }).getByLabel('Start policy', { exact: true })).toHaveText('When a record is created');
    const after = await api.get<TableDTO>(`/v1/tables/${table.id}`);
    const compliance = after.workflows.find((w) => w.statusColumnId === got.columns.find((c) => c.label === 'Compliance')!.id)!;
    expect(compliance.startPolicy).toBe('on_create');
    await expect(page.getByTestId('binding-row').filter({ hasText: 'Compliance' }).getByRole('link', { name: 'Open canvas' })).toHaveAttribute(
      'href',
      new RegExp(`/w/${WS}/workflows/${compliance.workflowId}$`),
    );
  });

  test('status columns show as managed by their workflow in the columns tab', async ({ page }) => {
    const { table } = await makeTable('Managed');
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=workflows`);
    await addWorkflow(page, 'Onboarding flow', 'Onboarding');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=columns`);
    const row = page.getByTestId('column-row').filter({ hasText: 'Onboarding' });
    await expect(row.getByText('Managed by workflow Onboarding flow')).toBeVisible();
    await row.getByRole('button', { name: 'Actions for' }).click();
    await expect(page.getByRole('menuitem', { name: 'Change type' })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: 'Constraints' })).toHaveCount(0);
  });
});
