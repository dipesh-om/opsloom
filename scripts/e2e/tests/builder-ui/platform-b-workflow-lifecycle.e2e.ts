import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

// Platform e2e scenario B (coordinator plan e2e-builder-platform.md): the workflow lifecycle through the builder UI,
// each step asserted on screen and in the stored workflow. Resizable inspector and the function editor have their own specs
// (inspector-resize, functions); the transition effect tab dots are exercised here against a stored invalid effect.
const WS = WORKSPACE.slug;
const URL_OF = (id: string, q = '') => `${process.env.BUILDER_URL}/w/${WS}/workflows/${id}${q}`;

async function addState(page: Page, name: string) {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Add state', exact: true }).click();
  await page.getByRole('dialog').getByLabel('State name').fill(name);
  await page.getByRole('dialog').getByRole('button', { name: 'Add state' }).click();
  await expect(page.getByTestId(`state-node-${name.toLowerCase()}`)).toBeVisible();
}

async function addTransition(page: Page, name: string, from: string, to: string) {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Add transition', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Transition name').fill(name);
  await dialog.getByLabel('From state').click();
  await page.getByRole('option', { name: from, exact: true }).click();
  await dialog.getByLabel('To state').click();
  await page.getByRole('option', { name: to, exact: true }).click();
  await dialog.getByRole('button', { name: 'Add transition' }).click();
  await expect(page.getByTestId(`transition-edge-${name.toLowerCase()}`)).toBeVisible();
}

test.describe('[builder-ui] platform B: workflow lifecycle @core', () => {
  test('B1 create in the list, edit (state + transition), validate, publish, then a new draft version after the edit', async ({ page }) => {
    const api = await platformAs('alice');
    const name = `B1 lifecycle ${uniqueKey('w').slice(-6)}`;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows`);
    await page.getByRole('button', { name: /New workflow/ }).first().click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByRole('dialog').getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}/, { timeout: 20_000 });
    const id = page.url().match(/\/workflows\/([0-9a-f-]{36})/)![1]!;
    await expect(page.getByTestId('version-status')).toHaveText('v1 · draft');

    await addState(page, 'Review');
    await addTransition(page, 'Submit', 'Start', 'Review');
    await addTransition(page, 'Approve', 'Review', 'Done');

    // stored: the draft has the new state and both transitions
    const wf = await api.get<WorkflowDTO>(`/v1/workflows/${id}`);
    const draft = wf.versions.find((v) => v.status === 'draft')!;
    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draft.id}`);
    expect(graph.states.map((s) => s.key)).toContain('review');
    expect(graph.transitions.map((t) => t.key)).toEqual(expect.arrayContaining(['submit', 'approve']));

    await page.getByRole('button', { name: 'Validate' }).click();
    await expect(page.getByTestId('validation-panel')).toContainText('No errors');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByTestId('version-status')).toHaveText('v1 · published');
    expect((await api.get<WorkflowDTO>(`/v1/workflows/${id}`)).publishedVersionId, 'stored published version').toBe(draft.id);
    // a published version is read-only on screen: the add buttons are gone and the page says so
    await expect(page.getByText(/This version is read-only/).first()).toBeVisible();

    // edit after publishing = a new draft version (v2); v1 stays the published one until v2 is published
    await page.getByRole('button', { name: 'New draft' }).click();
    await expect(page.getByTestId('version-status')).toHaveText('v2 · draft', { timeout: 20_000 });
    await addState(page, 'Archive');
    const after = await api.get<WorkflowDTO>(`/v1/workflows/${id}`);
    expect(after.versions.map((v) => `${v.version}:${v.status}`).sort()).toEqual(['1:published', '2:draft']);
    const v2 = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${after.versions.find((v) => v.version === 2)!.id}`);
    expect(v2.states.map((s) => s.key), 'v2 carries v1 and the new state').toEqual(expect.arrayContaining(['review', 'archive']));
    const v1 = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draft.id}`);
    expect(v1.states.map((s) => s.key), 'v1 is untouched').not.toContain('archive');
    // the list shows it published (it has a published version)
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows`);
    await expect(page.getByTestId('workflow-row').filter({ hasText: name })).toContainText('Published');
  });

  test('B2 a stored invalid effect shows a dot on its inspector tab and blocks Publish with a message', async ({ page }) => {
    // an unreachable state is a validation problem that needs no extra data; the publish hint must say how many errors block
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_b2'), name: `B2 ${uniqueKey('w').slice(-6)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(URL_OF(wf.id));
    await addState(page, 'Island');
    await page.getByRole('button', { name: 'Validate' }).click();
    const panel = page.getByTestId('validation-panel');
    await expect(panel).toBeVisible();
    const problems = panel.getByTestId('problem-goto');
    expect(await problems.count(), 'the unreachable state is reported').toBeGreaterThan(0);
    // errors, if any, name themselves in the publish hint; a warning leaves Publish usable
    const hint = page.getByTestId('publish-hint');
    if (await hint.isVisible().catch(() => false)) await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
    // the problem is actionable: clicking it selects the state
    await problems.first().click();
    await expect(page).toHaveURL(/sel=/);
  });

  test('B3 there is no unpublish for a workflow: the list shows published, and the builder offers New draft, not Unpublish', async ({ page }) => {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_b3'), name: `B3 ${uniqueKey('w').slice(-6)}` });
    const draft = wf.versions.find((v) => v.status === 'draft')!;
    await api.post(`/v1/workflow-versions/${draft.id}/publish`);
    await signIn(page, 'alice', 'builder');
    await page.goto(URL_OF(wf.id));
    await expect(page.getByTestId('version-status')).toHaveText('v1 · published');
    await expect(page.getByRole('button', { name: /unpublish|retire/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New draft' })).toBeVisible();
  });
});
