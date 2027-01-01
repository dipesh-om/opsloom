import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { addChange } from '../../support/changes-menu';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R1c: "What changes" lists transforms and in-commit effects together with one Add menu.
const WS = tenantFor(currentTier()).slug;
const PANEL = '[data-testid="transition-inspector"]';
const ACTIVE = `${PANEL} [role="tabpanel"][data-state="active"]`;

/** A table with a bound workflow and a draft transition `submit`. */
async function makeBound(name: string, opts: { systemOnly?: boolean } = {}) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E chg ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: `Flow ${name}`, statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const v = workflow.versions.find((x) => x.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  const t = await api.post<{ id: string }>(`/v1/workflow-versions/${v}/transitions`, { key: 'submit', name: 'Submit', fromStateKey: initial.key, toStateKey: final.key });
  if (opts.systemOnly) await api.patch(`/v1/transitions/${t.id}`, { systemOnly: true });
  return { api, workflow, t, v };
}

async function openStep(page: Page, workflowId: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  await page.getByTestId('transition-edge-submit').dispatchEvent('click');
  await expect(page.getByTestId('transition-inspector')).toBeVisible();
  await page.locator(PANEL).getByRole('tab', { name: /^What changes/ }).click();
}

test.describe('[builder-ui] transition changes list @core', () => {
  for (const width of [1440, 1024]) {
    test(`one list for transforms and in-commit effects, one Add menu @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await makeBound('List');
      await openStep(page, m.workflow.id, width);
      const step = page.getByTestId('what-changes');
      await expect(step.getByTestId('what-changes-note')).toContainText('only how the list is laid out');
      await expect(step.getByTestId('what-changes-empty')).toBeVisible();

      // an effect first, then a transform: the list shows transforms first, then effects
      await addChange(page, 'effect');
      await addChange(page, 'function-transform');
      await expect(step.getByTestId('what-changes-empty')).toBeHidden();
      await expect(step.getByTestId('change-kind')).toHaveText(['Transform', 'In-commit effect · ']);
      await expect(step.getByRole('button', { name: 'Add effect' })).toHaveCount(0);
      await expect(step.getByRole('button', { name: 'Add transform' })).toHaveCount(0);
      await axeAndShot(page, 'transition-changes', width, [[ACTIVE]]);
    });
  }

  test('two quick adds keep both cards with distinct keys', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Quick');
    await openStep(page, m.workflow.id, 1440);
    const step = page.getByTestId('what-changes');
    await addChange(page, 'function-transform');
    await addChange(page, 'rule-transform');
    await expect(step.getByTestId('transform-card')).toHaveCount(2);
    const keys = await step.getByLabel('Transform key').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
    expect(new Set(keys).size).toBe(2);
    // deleting both brings the empty text back
    await step.getByRole('button', { name: 'Remove' }).first().click();
    await step.getByRole('button', { name: 'Remove' }).first().click();
    await expect(step.getByTestId('what-changes-empty')).toBeVisible();
  });

  test('a system-only transition cannot add a transform but can add an effect', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('SysOnly', { systemOnly: true });
    await openStep(page, m.workflow.id, 1440);
    await page.getByRole('button', { name: 'Add a change' }).click();
    await expect(page.getByRole('menuitem', { name: /^Transform \(a function\)/ })).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('menuitem', { name: /^Transform \(a rule\)/ })).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('menuitem', { name: /^In-commit effect/ })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('panel-Transforms')).toBeHidden();
  });

  test('the designer is too narrow at 375: the changes list is not offered, and the page passes axe', async ({ page }) => {
    const m = await makeBound('Narrow');
    await page.setViewportSize({ width: 375, height: 800 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${m.workflow.id}`);
    await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
    await axeAndShot(page, 'transition-changes', 375, [['main']]);
  });
});
