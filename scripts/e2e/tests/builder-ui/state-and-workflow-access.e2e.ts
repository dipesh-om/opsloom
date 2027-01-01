import { expect, test, type Page } from '@playwright/test';
import type { InvokerDTO, ModuleDTO, RoleDTO, StateTimer, TableDTO, TableWorkflowDTO, TransitionDTO, WorkflowAccessDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;

/** A fresh table (columns `amount`, `region`) with a bound workflow whose draft has one transition `submit` (initial to final). */
async function makeBound(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E state ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'region', label: 'Region', type: 'text' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
    workflowKey: uniqueKey('e2e_wf'),
    workflowName: `Flow ${name}`,
    statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' },
    startPolicy: 'manual',
    restartPolicy: 'never',
  });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const draftId = workflow.versions.find((v) => v.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  const submit = await api.post<TransitionDTO>(`/v1/workflow-versions/${draftId}/transitions`, { key: 'submit', name: 'Submit', fromStateKey: initial.key, toStateKey: final.key });
  return { api, table, workflow, draftId, initial, final, submit };
}

const makeRole = (api: Awaited<ReturnType<typeof platformAs>>, prefix: string) => {
  const key = uniqueKey(prefix, 41);
  return api.put<RoleDTO>(`/v1/workspaces/${WS}/roles/${key}`, { name: key, description: null, permissions: [] }).then(() => key);
};

const openWorkflow = async (page: Page, workflowId: string) => {
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
};

/** What `makeBound` and the workflow page itself call. */
const BASE: [string, string][] = [
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/tables/{id}/workflows', 'post'],
  ['/v1/workflows/{id}', 'get'],
  ['/v1/workflow-versions/{id}', 'get'],
  ['/v1/workflow-versions/{id}/transitions', 'post'],
  ['/v1/workspaces/{ws}/roles', 'get'],
];
const ROLES: [string, string][] = [['/v1/workspaces/{ws}/roles/{key}', 'put'], ['/v1/workspaces/{ws}/roles/{key}', 'delete']];
const ACCESS: [string, string][] = [['/v1/workflows/{id}/access', 'get'], ['/v1/workspaces/{ws}/attributes', 'get']];

test.describe('[builder-ui] state inspector and workflow access @core', () => {
  // Each test skips (before creating anything) only when the server's OpenAPI document lacks an endpoint IT calls, or
  // its helpers or the screens under test do. Once they are there the test runs for real, and a regression that
  // removes one fails the `expect` in `requireEndpoints` instead of skipping. Path parameter names are ignored.
  async function requireEndpoints(extra: [string, string][]) {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
    const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
    const missing = [...BASE, ...extra].filter(([path, method]) => !have.get(norm(path))?.[method]);
    test.skip(missing.length > 0, `Task 10 waits on Tracks D and K: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  }

  test('a timer with escalate action and business hours shows a timer badge', async ({ page }) => {
    await requireEndpoints([['/v1/workflow-versions/{id}/timers', 'post'], ['/v1/timers/{id}', 'patch'], ['/v1/timers/{id}', 'delete'], ...ROLES]);
    const { api, workflow, draftId, initial } = await makeBound('Timers');
    const role = await makeRole(api, 'manager');
    try {
      await openWorkflow(page, workflow.id);
      await page.getByTestId(`state-node-${initial.key}`).click();
      const inspector = page.getByTestId('state-inspector');
      await expect(inspector).toBeVisible();
      const form = inspector.getByTestId('timer-form-new');
      // the disabled button's reason is visible text it is described by, not a title (UI-B20)
      await expect(form.getByText('Fix the highlighted fields first.')).toBeVisible();
      await expect(form.getByRole('button', { name: 'Add timer', exact: true })).toHaveAccessibleDescription('Fix the highlighted fields first.');
      await form.getByLabel('After', { exact: true }).fill('48');
      await form.getByLabel('Unit', { exact: true }).click();
      await page.getByRole('option', { name: 'Hours', exact: true }).click();
      await form.getByLabel('Business hours only', { exact: true }).click();
      await form.getByLabel('Action', { exact: true }).click();
      await page.getByRole('option', { name: /Escalate/ }).click();
      await form.getByTestId('timer-roles').getByRole('combobox').click();
      await page.getByRole('option', { name: new RegExp(role) }).click();
      await page.keyboard.press('Escape');
      await form.getByRole('button', { name: 'Add timer', exact: true }).click();

      // 48 h x 60 = 2880 minutes stored; the canvas node shows the timer badge.
      await expect(page.getByTestId(`state-node-${initial.key}`).getByTestId('badge-timers')).toContainText('1 timer');
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.timers).toHaveLength(1);
      expect(graph.timers[0]).toMatchObject({ stateId: initial.id, afterMinutes: 2880, businessHours: true, action: 'escalate', roles: [role] });

      await page.reload();
      await page.getByTestId(`state-node-${initial.key}`).click();
      await expect(page.getByTestId('timer-card').first().getByLabel('After', { exact: true })).toHaveValue('48');
    } finally {
      // A role in use can't be deleted: remove the timers this test made first.
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`).catch(() => null);
      for (const t of (graph?.timers ?? []) as StateTimer[]) await api.del(`/v1/timers/${t.id}`).catch(() => {});
      await api.del(`/v1/workspaces/${WS}/roles/${role}`).catch(() => {});
    }
  });

  test('waits for signal shows the signal URL of the signal initiator, or a prompt to add one', async ({ page }) => {
    await requireEndpoints([['/v1/states/{id}', 'patch'], ['/v1/workflows/{id}/invokers', 'get'], ['/v1/workflows/{id}/invokers', 'post'], ['/v1/invokers/{id}', 'delete']]);
    const { api, workflow, draftId, initial } = await makeBound('Waits');
    let invoker: InvokerDTO | null = null;
    try {
      await openWorkflow(page, workflow.id);
      await page.getByTestId(`state-node-${initial.key}`).click();
      const inspector = page.getByTestId('state-inspector');
      await inspector.getByLabel('Waits for a signal', { exact: true }).click();
      await expect(page.getByTestId(`state-node-${initial.key}`).getByTestId('badge-waits')).toBeVisible();
      await expect(inspector.getByTestId('signal-prompt')).toBeVisible();
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.states.find((s) => s.id === initial.id)!.waitsForSignal).toBe(true);

      invoker = await api.post<InvokerDTO>(`/v1/workflows/${workflow.id}/invokers`, { kind: 'webhook', mode: 'signal', config: { correlationPath: '$.order_id' }, signalTransitionKey: 'submit' });
      await page.reload();
      await page.getByTestId(`state-node-${initial.key}`).click();
      await expect(page.getByTestId('signal-prompt')).toHaveCount(0);
      await expect(page.getByTestId('signal-invokers')).toContainText(invoker.webhookUrl ?? 'Webhook');
    } finally {
      if (invoker) await api.del(`/v1/invokers/${invoker.id}`).catch(() => {});
    }
  });

  test('start rules and design/publish/view-runs rights persist', async ({ page }) => {
    await requireEndpoints([['/v1/workflows/{id}/access/{roleKey}', 'put'], ...ACCESS, ...ROLES]);
    const { api, workflow } = await makeBound('Access');
    const approver = await makeRole(api, 'approver');
    const clerk = await makeRole(api, 'clerk');
    // The condition editor has its own suite: the start condition is seeded through the API and must survive the toggles.
    const condition = { '==': [{ var: 'row.region' }, 'south'] };
    await api.put(`/v1/workflows/${workflow.id}/access/${clerk}`, { canStart: false, startCondition: condition, canViewRuns: false, canDesign: false, canPublish: false });
    try {
      await openWorkflow(page, workflow.id);
      await page.getByRole('tab', { name: 'Access' }).click();
      const panel = page.getByTestId('workflow-access');
      // approver: can_start off (the default), can_view_runs on; clerk: can_start on, the seeded condition kept.
      await panel.getByLabel(`${approver}: can view runs`, { exact: true }).click();
      await panel.getByLabel(`${clerk}: can start`, { exact: true }).click();
      await panel.getByLabel(`${clerk}: can design`, { exact: true }).click();
      await panel.getByLabel(`${clerk}: can publish`, { exact: true }).click();
      // Every card's save has landed before the reload: the hint can read 'Saved' for an earlier toggle while a later one is still queued, so the stored grants are the signal.
      for (const key of [approver, clerk]) await expect(panel.getByTestId(`grant-card-${key}`).getByTestId('grant-status')).toHaveText('Saved');
      await expect
        .poll(async () => {
          const { grants } = await api.get<WorkflowAccessDTO>(`/v1/workflows/${workflow.id}/access`);
          const c = grants.find((g) => g.roleKey === clerk);
          return [grants.find((g) => g.roleKey === approver)?.canViewRuns, c?.canStart, c?.canDesign, c?.canPublish];
        })
        .toEqual([true, true, true, true]);

      await page.reload();
      await page.getByRole('tab', { name: 'Access' }).click();
      const again = page.getByTestId('workflow-access');
      await expect(again.getByLabel(`${approver}: can start`, { exact: true })).not.toBeChecked();
      await expect(again.getByLabel(`${approver}: can view runs`, { exact: true })).toBeChecked();
      await expect(again.getByLabel(`${clerk}: can start`, { exact: true })).toBeChecked();
      await expect(again.getByLabel(`${clerk}: can design`, { exact: true })).toBeChecked();
      await expect(again.getByLabel(`${clerk}: can publish`, { exact: true })).toBeChecked();

      const access = await api.get<WorkflowAccessDTO>(`/v1/workflows/${workflow.id}/access`);
      expect(access.grants.find((g) => g.roleKey === approver)).toMatchObject({ canStart: false, canViewRuns: true });
      expect(access.grants.find((g) => g.roleKey === clerk)).toMatchObject({ canStart: true, startCondition: condition, canDesign: true, canPublish: true });
    } finally {
      const none = { canStart: false, startCondition: null, canViewRuns: false, canDesign: false, canPublish: false };
      for (const key of [approver, clerk]) await api.put(`/v1/workflows/${workflow.id}/access/${key}`, none).catch(() => {});
      for (const key of [approver, clerk]) await api.del(`/v1/workspaces/${WS}/roles/${key}`).catch(() => {});
    }
  });

  test('transitions reading as workflow are listed with a warning', async ({ page }) => {
    await requireEndpoints([['/v1/transitions/{id}', 'patch'], ...ACCESS]);
    const { api, workflow, submit } = await makeBound('ReadAs');
    await api.patch(`/v1/transitions/${submit.id}`, { readAs: 'workflow' });
    await openWorkflow(page, workflow.id);
    await page.getByRole('tab', { name: 'Access' }).click();
    const list = page.getByTestId('reads-as-workflow');
    await expect(list).toContainText('Submit');
    await expect(list).toContainText("workflow's own access");
    // The per-transition summary links to that transition's Access tab.
    await page.getByTestId('workflow-access').getByRole('button', { name: /Submit/ }).first().click();
    await expect(page.getByTestId('transition-inspector')).toBeVisible();
    await expect(page.getByTestId('access-tab')).toBeVisible();
  });
});
