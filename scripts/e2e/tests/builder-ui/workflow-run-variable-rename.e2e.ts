import { expect, test, type Page } from '@playwright/test';
import type { TransitionDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R2c: renaming a run variable in the workflow inspector (Workflow tab) renames the declaration and rewrites the
// run.context.<key> references of the draft (POST /v1/workflow-versions/:id/run-variables/:name/rename), with a check first.
const WS = tenantFor(currentTier()).slug;

async function make() {
  const api = await platformAs('alice');
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_rr'), name: `Rename var ${uniqueKey('n').slice(-5)}` });
  const v = wf.versions.find((x) => x.status === 'draft')!.id;
  await api.patch(`/v1/workflow-versions/${v}`, { runVariablesSchema: { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' }, amount_due: { type: 'number', 'x-wb-type': 'number' } } } });
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  const from = graph.states.find((s) => s.kind === 'initial')!;
  const to = graph.states.find((s) => s.kind === 'final')!;
  const t = await api.post<TransitionDTO>(`/v1/workflow-versions/${v}/transitions`, {
    key: 'settle', name: 'Settle', fromStateKey: from.key, toStateKey: to.key,
    inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' } } },
    checks: [{ key: 'positive', label: 'Positive', severity: 'block', message: 'Needs an amount', rule: { and: [{ '>': [{ var: 'run.context.amount' }, 0] }, { '>': [{ var: 'run.context.amount_due' }, 0] }] } }],
  });
  const stored = async () => {
    const g = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
    return { names: Object.keys(g.version.runVariablesSchema?.properties ?? {}).sort(), condition: JSON.stringify(g.transitions.find((x) => x.id === t.id)!.checks) };
  };
  return { workflow: wf, stored };
}

async function open(page: Page, workflowId: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  if (width < 1280) await page.getByTestId('inspector-open').click();
  await expect(page.getByTestId('workflow-inspector')).toBeVisible();
}

test.describe('[builder-ui] workflow run variable rename @core', () => {
  for (const width of [1440, 1024]) {
    test(`check, then rename a run variable: the declaration and the check follow, amount_due stays @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await make();
      await open(page, m.workflow.id, width);
      const box = page.getByTestId('rename-run-variable');
      await box.getByText('Advanced: rename a run variable').click();
      await box.getByRole('combobox', { name: 'Run variable to rename' }).click();
      await page.getByRole('option', { name: 'amount', exact: true }).click();
      await box.getByLabel('New key').fill('total');
      await box.getByRole('button', { name: 'Check' }).click();
      const plan = box.getByTestId('rename-run-variable-plan');
      await expect(plan).toContainText('1 reference will change');
      await expect(plan).toContainText('1 transition');
      await expect(plan.getByTestId('rename-run-variable-kept')).toContainText('1 input field that fills it by name');
      expect((await m.stored()).names, 'a check writes nothing').toEqual(['amount', 'amount_due']);
      await axeAndShot(page, 'workflow-run-variable-rename', width, [['[data-testid="rename-run-variable"]']]);
      await plan.getByRole('button', { name: 'Rename to total' }).click();
      await expect.poll(async () => (await m.stored()).names).toEqual(['amount_due', 'total']);
      const { condition } = await m.stored();
      expect(condition).toContain('run.context.total');
      expect(condition).toContain('run.context.amount_due');
      expect(condition).not.toContain('run.context.amount"');
    });
  }

  test('the designer is too narrow at 375, and the page passes axe', async ({ page }) => {
    const m = await make();
    await page.setViewportSize({ width: 375, height: 800 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${m.workflow.id}`);
    await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
    await axeAndShot(page, 'workflow-run-variable-rename', 375, [['main']]);
  });
});
