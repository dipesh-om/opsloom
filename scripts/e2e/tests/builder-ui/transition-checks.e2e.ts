import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { addCheck } from '../../support/checks-menu';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R1b: "What must be true" lists rule, function and API checks together with one Add menu.
const WS = tenantFor(currentTier()).slug;
const PANEL = '[data-testid="transition-inspector"]';
const ACTIVE = `${PANEL} [role="tabpanel"][data-state="active"]`;

/** A table with a bound workflow and a draft transition `submit`; `checks` seeds named checks through the API. */
async function makeBound(name: string, opts: { systemOnly?: boolean; rule?: boolean } = {}) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E chk ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: `Flow ${name}`, statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const v = workflow.versions.find((x) => x.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  const t = await api.post<{ id: string }>(`/v1/workflow-versions/${v}/transitions`, { key: 'submit', name: 'Submit', fromStateKey: initial.key, toStateKey: final.key });
  if (opts.rule) await api.patch(`/v1/transitions/${t.id}`, { checks: [{ key: 'limit', label: 'Amount limit', rule: { '<=': [{ var: 'row.amount' }, 1000] }, message: 'Too much', severity: 'block' }] });
  if (opts.systemOnly) await api.patch(`/v1/transitions/${t.id}`, { systemOnly: true });
  const stored = async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).transitions.find((x) => x.id === t.id)!;
  return { api, workflow, t, v, stored };
}

async function openStep(page: Page, workflowId: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  // a second transition's label can sit over this one on the canvas, so click through it
  await page.getByTestId('transition-edge-submit').dispatchEvent('click');
  await expect(page.getByTestId('transition-inspector')).toBeVisible();
  await page.locator(PANEL).getByRole('tab', { name: /^What must be true/ }).click();
}

test.describe('[builder-ui] transition checks list @core', () => {
  for (const width of [1440, 1024]) {
    test(`one list for rule, function and API checks, one Add menu @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await makeBound('List', { rule: true });
      await openStep(page, m.workflow.id, width);
      const step = page.getByTestId('must-be-true');
      await expect(step.getByTestId('must-be-true-note')).toContainText('only how the list is laid out');
      await expect(step.getByTestId('must-be-true-empty')).toBeHidden();
      await expect(step.getByTestId('check-kind')).toHaveText(['Rule check']);
      await expect(page.locator(PANEL).getByTestId('count-What must be true')).toContainText('1');

      // API check first, then a function check: the list shows rule and function checks, then API checks
      await addCheck(page, 'api');
      await addCheck(page, 'function');
      await expect(step.getByTestId('check-kind')).toHaveText(['Rule check', 'Function check', 'API check']);
      await expect(step.getByRole('button', { name: 'Add API check' })).toHaveCount(0);
      await axeAndShot(page, 'transition-checks', width, [[ACTIVE]]);
    });
  }

  test('a transition without checks says so; two quick adds keep both cards', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Quick');
    await openStep(page, m.workflow.id, 1440);
    const step = page.getByTestId('must-be-true');
    await expect(step.getByTestId('must-be-true-empty')).toBeVisible();
    await page.getByRole('button', { name: 'Add a check' }).click();
    await page.getByRole('menuitem', { name: /^Rule check/ }).click();
    await page.getByRole('button', { name: 'Add a check' }).click();
    await page.getByRole('menuitem', { name: /^Rule check/ }).click();
    await expect(step.getByTestId('check-kind')).toHaveText(['Rule check', 'Rule check']);
    await expect(step.getByTestId('must-be-true-empty')).toBeHidden();
    // distinct keys
    const keys = await step.getByLabel('Check key').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
    expect(new Set(keys).size).toBe(2);
  });

  test('a system-only transition keeps rule checks but cannot add an API check', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('SysOnly', { systemOnly: true });
    await openStep(page, m.workflow.id, 1440);
    await page.getByRole('button', { name: 'Add a check' }).click();
    await expect(page.getByRole('menuitem', { name: /^API check/ })).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('menuitem', { name: /^Rule check/ })).toBeEnabled();
    await expect(page.getByTestId('panel-API checks')).toBeHidden();
  });

  test('how the checks run: read-as and the check-failure policy save on their own and survive a reload', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Policy');
    const graph0 = await m.api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${m.v}`);
    const from = graph0.states.find((s) => s.kind === 'initial')!;
    const to = graph0.states.find((s) => s.kind === 'final')!;
    await m.api.post(`/v1/workflow-versions/${m.v}/transitions`, { key: 'retry', name: 'Retry submit', fromStateKey: from.key, toStateKey: to.key });
    // starts from another state, so the run could not take it after the failure: it must not be offered
    await m.api.post(`/v1/workflow-versions/${m.v}/transitions`, { key: 'elsewhere', name: 'Starts elsewhere', fromStateKey: to.key, toStateKey: from.key });
    await openStep(page, m.workflow.id, 1440);
    const policy = page.getByTestId('check-policy');
    const stored = m.stored;
    expect(await stored()).toMatchObject({ readAs: 'actor', onPrecheckFailure: null });

    await policy.getByRole('combobox', { name: 'Read data as' }).click();
    await page.getByRole('option', { name: /^The workflow/ }).click();
    await expect.poll(async () => (await stored()).readAs, { timeout: 20_000 }).toBe('workflow');
    // the failure policy was not touched by the read-as save
    expect((await stored()).onPrecheckFailure).toBeNull();

    await policy.getByRole('combobox', { name: 'Then fire' }).click();
    await expect(page.getByRole('option', { name: 'Retry submit' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Starts elsewhere' })).toHaveCount(0);
    await page.getByRole('option', { name: 'Retry submit' }).click();
    await expect.poll(async () => (await stored()).onPrecheckFailure, { timeout: 20_000 }).toEqual({ fireTransition: 'retry' });
    await policy.getByRole('combobox', { name: 'Tell these roles' }).click();
    await page.getByRole('option').first().click();
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await stored()).onPrecheckFailure?.notify?.length, { timeout: 20_000 }).toBe(1);
    expect((await stored()).onPrecheckFailure?.fireTransition).toBe('retry');
    expect((await stored()).readAs).toBe('workflow');

    await page.reload();
    // the extra transition's label sits over this one on the canvas, so click through it
    await page.getByTestId('transition-edge-submit').dispatchEvent('click');
    await page.locator(PANEL).getByRole('tab', { name: /^What must be true/ }).click();
    await expect(policy.getByRole('combobox', { name: 'Read data as' })).toContainText('The workflow');
    await expect(policy.getByRole('combobox', { name: 'Then fire' })).toContainText('Retry submit');

    // clearing both parts stores null
    await policy.getByRole('combobox', { name: 'Then fire' }).click();
    await page.getByRole('option', { name: 'Fire nothing' }).click();
    await policy.getByRole('combobox', { name: 'Tell these roles' }).click();
    await page.getByRole('option').first().click();
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await stored()).onPrecheckFailure, { timeout: 20_000 }).toBeNull();
  });

  test('a refused policy save puts the shown value back to the stored one', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Refuse');
    await openStep(page, m.workflow.id, 1440);
    await page.route('**/v1/transitions/*', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      const cors = { 'access-control-allow-origin': route.request().headers().origin ?? '*', 'access-control-allow-credentials': 'true' };
      return route.fulfill({ status: 403, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { code: 'forbidden', message: 'No' } }) });
    });
    const readAs = page.getByTestId('check-policy').getByRole('combobox', { name: 'Read data as' });
    await readAs.click();
    await page.getByRole('option', { name: /^The workflow/ }).click();
    await expect(readAs).toContainText('The person acting', { timeout: 20_000 });
    expect((await m.stored()).readAs).toBe('actor');
  });

  test('an invalid check draft is not dropped by the classic switch, and deleting every check brings the empty text back', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Draft');
    await openStep(page, m.workflow.id, 1440);
    const step = page.getByTestId('must-be-true');
    await addCheck(page, 'rule');
    // a new check has no label or message yet, so it is held back and the switch is locked
    await expect(step.getByTestId('checks-unsaved')).toBeVisible();
    await expect(page.locator(PANEL).getByRole('switch', { name: /^Classic tabs/ })).toBeDisabled();
    await step.getByRole('button', { name: /^Remove/ }).first().click();
    await expect(step.getByTestId('must-be-true-empty')).toBeVisible();
    await expect(page.locator(PANEL).getByRole('switch', { name: /^Classic tabs/ })).toBeEnabled();
  });

  test('the designer is too narrow at 375: the checks list is not offered, and the page passes axe', async ({ page }) => {
    const m = await makeBound('Narrow');
    await page.setViewportSize({ width: 375, height: 800 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${m.workflow.id}`);
    await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
    await axeAndShot(page, 'transition-checks', 375, [['main']]);
  });
});
