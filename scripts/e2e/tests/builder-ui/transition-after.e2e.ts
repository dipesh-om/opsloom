import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { addPostAction } from '../../support/after-menu';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R1d: "After" lists connector calls and the other post-actions together with one Add menu.
const WS = tenantFor(currentTier()).slug;
const PANEL = '[data-testid="transition-inspector"]';
const ACTIVE = `${PANEL} [role="tabpanel"][data-state="active"]`;

/** A table with a bound workflow and a draft transition `submit`. */
async function makeBound(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E aft ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: `Flow ${name}`, statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const v = workflow.versions.find((x) => x.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'submit', name: 'Submit', fromStateKey: initial.key, toStateKey: final.key });
  return { api, workflow, v };
}

async function openStep(page: Page, workflowId: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  await page.getByTestId('transition-edge-submit').dispatchEvent('click');
  await expect(page.getByTestId('transition-inspector')).toBeVisible();
  await page.locator(PANEL).getByRole('tab', { name: /^After/ }).click();
}

test.describe('[builder-ui] transition after list @core', () => {
  for (const width of [1440, 1024]) {
    test(`one list for connector calls and other post-actions, one Add menu @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await makeBound('List');
      await openStep(page, m.workflow.id, width);
      const step = page.getByTestId('after-step');
      await expect(step.getByTestId('after-step-note')).toContainText('they run in that order');
      await expect(step.getByTestId('after-step-empty')).toBeVisible();

      // an event first, then a connector call: the connector call is listed (and runs) first
      await addPostAction(page, 'event');
      await addPostAction(page, 'connector');
      await expect(step.getByTestId('after-step-empty')).toBeHidden();
      const order = await step.locator('[data-testid="post-action-card"], [data-testid="emitter-card"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
      expect(order).toEqual(['post-action-card', 'emitter-card']);
      await expect(step.getByTestId('emitter-card')).toHaveAttribute('data-target', 'event');
      await expect(step.getByRole('button', { name: 'Add post-action' })).toHaveCount(0);
      await expect(step.getByRole('button', { name: 'Add emitter' })).toHaveCount(0);
      await axeAndShot(page, 'transition-after', width, [[ACTIVE]]);
    });
  }

  test('a new post-action starts as the kind chosen in the menu; deleting every one brings the empty text back', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Kinds');
    await openStep(page, m.workflow.id, 1440);
    const step = page.getByTestId('after-step');
    await addPostAction(page, 'webhook');
    await addPostAction(page, 'notify');
    await expect(step.getByTestId('emitter-card')).toHaveCount(2);
    await expect(step.getByTestId('emitter-card').nth(0)).toHaveAttribute('data-target', 'webhook');
    await expect(step.getByTestId('emitter-card').nth(1)).toHaveAttribute('data-target', 'notify');
    await step.getByRole('button', { name: 'Remove' }).first().click();
    await step.getByRole('button', { name: 'Remove' }).first().click();
    await expect(step.getByTestId('after-step-empty')).toBeVisible();
  });

  test('the designer is too narrow at 375: the post-actions list is not offered, and the page passes axe', async ({ page }) => {
    const m = await makeBound('Narrow');
    await page.setViewportSize({ width: 375, height: 800 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${m.workflow.id}`);
    await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
    await axeAndShot(page, 'transition-after', 375, [['main']]);
  });
});
