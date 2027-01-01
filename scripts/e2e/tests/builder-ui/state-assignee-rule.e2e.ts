import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, StateDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R9-3: the state panel's "Assign to" section writes the state's assigneeRule.
const WS = tenantFor(currentTier()).slug;
const PANEL = '[data-testid="state-inspector"]';

async function makeBound(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E ar ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'owner', label: 'Owner', type: 'member' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'region', label: 'Region', type: 'text' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: `Flow ${name}`, statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const v = workflow.versions.find((x) => x.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  const review = await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal' });
  return { api, workflow, v, review, final: graph.states.find((s) => s.kind === 'final')! };
}

const open = async (page: Page, workflowId: string, width: number) => {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
};

test.describe('[builder-ui] state assignee rule @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`a role rule, a column rule and clearing it are saved from the state panel @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const { api, workflow, v, review, final } = await makeBound('Assign');
      const role = uniqueKey('e2e_role');
      await api.put(`/v1/workspaces/${WS}/roles/${role}`, { name: `Reviewers ${role.slice(-5)}`, description: null, permissions: [] });
      const ruleOf = async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).states.find((s) => s.id === review.id)!.assigneeRule;
      try {
        await open(page, workflow.id, width);
        if (width < 768) {
          await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
          await axeAndShot(page, 'state-assignee-rule', width, [['main']]);
          return;
        }
        await page.getByTestId(`state-node-${review.key}`).click();
        const panel = page.getByTestId('state-inspector');
        await expect(panel.getByRole('heading', { name: 'Review', exact: true })).toBeVisible();

        // a role rule with no role yet saves nothing and says what is missing
        await panel.getByRole('combobox', { name: 'Assign to', exact: true }).click();
        await page.getByRole('option', { name: 'Everyone with a role' }).click();
        await expect(panel.getByTestId('assignee-rule-missing')).toContainText('Pick a role.');
        expect(await ruleOf()).toBeNull();
        await panel.getByRole('combobox', { name: 'Role to assign to' }).click();
        await page.getByRole('option', { name: new RegExp(`Reviewers ${role.slice(-5)}`) }).click();
        await expect.poll(ruleOf).toEqual({ kind: 'role', roleKey: role, onEmpty: { kind: 'unassigned' } });

        // a fallback role
        await panel.getByRole('combobox', { name: 'If nobody is found' }).click();
        await page.getByRole('option', { name: 'Give it to a role' }).click();
        await expect(panel.getByTestId('assignee-rule-missing')).toContainText('Pick the role');
        await panel.getByRole('combobox', { name: 'Fallback role' }).click();
        await page.getByRole('option', { name: 'Admin', exact: true }).click();
        await expect.poll(ruleOf).toEqual({ kind: 'role', roleKey: role, onEmpty: { kind: 'role', roleKey: 'admin' } });

        // switching to a column rule drops the role key; only member columns are offered
        await panel.getByRole('combobox', { name: 'Assign to', exact: true }).click();
        await page.getByRole('option', { name: 'The person in a column' }).click();
        await panel.getByRole('combobox', { name: 'Column that names the person' }).click();
        await expect(page.getByRole('option', { name: 'Region' })).toHaveCount(0);
        await page.getByRole('option', { name: 'Owner', exact: true }).click();
        await expect.poll(ruleOf).toEqual({ kind: 'column', columnKey: 'owner', onEmpty: { kind: 'role', roleKey: 'admin' } });
        await axeAndShot(page, 'state-assignee-rule', width, [[PANEL]]);

        // clearing removes the rule
        await panel.getByRole('combobox', { name: 'Assign to', exact: true }).click();
        await page.getByRole('option', { name: 'Nobody (assign by hand)' }).click();
        await expect.poll(ruleOf).toBeNull();

        // a Done state has nobody working on it: no section
        await page.getByTestId(`state-node-${final.key}`).click();
        await expect(panel.getByRole('heading', { name: final.name, exact: true })).toBeVisible();
        await expect(panel.getByTestId('assignee-rule')).toHaveCount(0);
      } finally {
        await api.del(`/v1/workspaces/${WS}/roles/${role}`).catch(() => {});
      }
    });
  }
});
