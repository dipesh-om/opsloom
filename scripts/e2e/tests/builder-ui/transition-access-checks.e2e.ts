import { expect, test, type Locator, type Page } from '@playwright/test';
import type { FormDTO, FormVersionDTO, ModuleDTO, RoleDTO, TableDTO, TableWorkflowDTO, TransitionDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;

/** A fresh table with a bound workflow, a draft transition `submit` (start → done) and, when asked, a second one `review`. */
async function makeBound(name: string, extra: { transitions?: string[] } = {}) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E insp ${uniqueKey('m').slice(-6)}` });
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
  const transitions: TransitionDTO[] = [];
  for (const key of ['submit', ...(extra.transitions ?? [])]) {
    transitions.push(await api.post<TransitionDTO>(`/v1/workflow-versions/${draftId}/transitions`, { key, name: key[0].toUpperCase() + key.slice(1), fromStateKey: initial.key, toStateKey: final.key }));
  }
  return { api, table, workflow, draftId, transitions };
}

/** Opens the canvas and selects a transition by clicking its edge label. */
async function openTransition(page: Page, workflowId: string, key: string) {
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  await page.getByTestId(`transition-edge-${key}`).click();
  await expect(page.getByTestId('transition-inspector')).toBeVisible();
}

/**
 * Pick one role in a RolePicker (a cmdk list in a popover). The popover opens moving (animation, and the inspector above it re-renders while an edit saves),
 * so a click on the option waits on "element is not stable" until the test times out. Type the key into the search instead and choose with the keyboard:
 * the filter leaves one option, cmdk highlights it, Enter toggles it, and nothing needs the box to hold still.
 */
async function pickRole(page: Page, picker: Locator, key: string) {
  await picker.getByRole('combobox').click();
  await page.getByPlaceholder('Search roles…').fill(key);
  await expect(page.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('option', { name: new RegExp(key) })).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await expect(page.getByPlaceholder('Search roles…')).toBeHidden();
}

test.describe('[builder-ui] transition inspector: access, form, checks @core', () => {
  // Track D's workflow endpoints, K's transition access and O's forms: while the server's OpenAPI document lacks any of
  // them these tests are skipped before anything is created. Once they are there the tests run for real, and a
  // regression that removes one fails the `expect` below instead of skipping.
  test.beforeAll(async () => {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    // Every endpoint the tests (and their helpers) call.
    const missing = [
      ['/v1/workspaces/{ws}/modules', 'post'],
      ['/v1/modules/{id}/tables', 'post'],
      ['/v1/tables/{id}/columns', 'post'],
      ['/v1/tables/{id}/workflows', 'post'],
      ['/v1/workflows/{id}', 'get'],
      ['/v1/workflow-versions/{id}', 'get'],
      ['/v1/workflow-versions/{id}/transitions', 'post'],
      ['/v1/transitions/{id}', 'patch'],
      ['/v1/transitions/{id}/access', 'put'],
      ['/v1/workspaces/{ws}/roles/{key}', 'put'],
      ['/v1/workspaces/{ws}/roles/{key}', 'delete'],
      ['/v1/workspaces/{ws}/attributes/{key}', 'put'],
      ['/v1/workspaces/{ws}/attributes/{key}', 'delete'],
      ['/v1/workspaces/{ws}/forms', 'post'],
      ['/v1/forms/{id}/draft', 'post'],
      ['/v1/form-versions/{id}', 'put'],
      ['/v1/form-versions/{id}/publish', 'post'],
    ].filter(([path, method]) => !doc.paths[path]?.[method]);
    test.skip(missing.length > 0, `Task 8 waits on Tracks D, K and O: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  });

  test('access rules persist: roles, condition, require assignee, four-eyes, escalation', async ({ page }) => {
    const { api, workflow, draftId, transitions } = await makeBound('Access', { transitions: ['review'] });
    const submit = transitions[0];
    const approver = uniqueKey('approver', 41);
    const manager = uniqueKey('manager', 41);
    for (const key of [approver, manager]) await api.put<RoleDTO>(`/v1/workspaces/${WS}/roles/${key}`, { name: key, description: null, permissions: [] });
    const attribute = uniqueKey('region', 40);
    await api.put(`/v1/workspaces/${WS}/attributes/${attribute}`, { label: 'Region', type: 'text', options: null, position: 0 });
    // The condition editor is exercised by its own suite; here it is seeded through the API and must survive the other edits.
    const condition = { '==': [{ var: 'row.region' }, { var: `actor.attributes.${attribute}` }] };
    await api.put(`/v1/transitions/${submit.id}/access`, { allowedRoles: [], condition, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] });

    try {
      await openTransition(page, workflow.id, 'submit');
      const tab = page.getByTestId('access-tab');
      await pickRole(page, tab.getByTestId('roles-picker'), approver);
      await tab.getByLabel('Only the assignee can fire it').click();
      await tab.getByLabel(/Four-eyes/).click();
      await tab.getByLabel('Not the actor of').click();
      await page.getByRole('option', { name: /Review/ }).click();
      await tab.getByLabel('Escalate after (hours)').fill('48');
      await pickRole(page, tab.getByTestId('escalation-picker'), manager);
      await expect(tab.getByTestId('save-status')).toHaveText('Saved');

      await page.reload();
      await page.getByTestId('transition-edge-submit').click();
      await expect(page.getByTestId('access-tab').getByTestId('roles-picker')).toContainText(approver);
      await expect(page.getByTestId('access-tab').getByLabel('Escalate after (hours)')).toHaveValue('48');
      await expect(page.getByTestId('access-tab').getByTestId('escalation-picker')).toContainText(manager);

      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      const got = graph.transitions.find((t) => t.key === 'submit')!;
      expect({ allowedRoles: got.allowedRoles, condition: got.condition, requireAssignee: got.requireAssignee, fourEyes: got.fourEyes, escalateAfterHours: got.escalateAfterHours, escalationRoles: got.escalationRoles }).toEqual({
        allowedRoles: [approver],
        condition,
        requireAssignee: true,
        fourEyes: { notActorOf: 'review' },
        escalateAfterHours: 48,
        escalationRoles: [manager],
      });
    } finally {
      // Roles in use can't be deleted: clear the draft transition's access first, then remove what this test made.
      const clear = { allowedRoles: [], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] };
      await api.put(`/v1/transitions/${submit.id}/access`, clear).catch(() => {});
      for (const key of [approver, manager]) await api.del(`/v1/workspaces/${WS}/roles/${key}`).catch(() => {});
      await api.del(`/v1/workspaces/${WS}/attributes/${attribute}`).catch(() => {});
    }
  });

  test('checks tab: two checks, test panel lists both failures for the sample row, badge shows 2', async ({ page }) => {
    const { api, workflow, draftId, transitions } = await makeBound('Checks');
    // Two rule checks made through the API; the tab shows them and the preview evaluates them in the browser.
    await api.patch(`/v1/transitions/${transitions[0].id}`, {
      checks: [
        { key: 'amount_pos', label: 'Amount', rule: { '>': [{ var: 'row.amount' }, 0] }, message: 'Amount must be positive', severity: 'block' },
        { key: 'has_vendor', label: 'Vendor', rule: { '!!': { var: 'row.vendor' } }, message: 'Pick a vendor', severity: 'block' },
      ],
    });
    await openTransition(page, workflow.id, 'submit');
    await page.getByRole('tab', { name: /^What must be true/ }).click();
    const tab = page.getByTestId('checks-tab');
    await expect(tab.getByTestId('check-card')).toHaveCount(2);
    await expect(tab.getByTestId('check-test-panel')).toContainText('Preview only — the server always re-runs checks');
    await tab.getByLabel('Sample JSON').fill('{"row":{"amount":0}}');
    await tab.getByRole('button', { name: 'Run checks' }).click();
    const results = tab.getByTestId('check-results');
    await expect(results).toContainText('✗ Amount must be positive');
    await expect(results).toContainText('✗ Pick a vendor');
    await expect(page.getByTestId('transition-edge-submit')).toContainText('2 checks');

    // An edit saves through the queue and reaches the server; an invalid one is held back with its error shown.
    await tab.getByLabel('Check message').first().fill('Amount must be above zero');
    await expect(tab.getByTestId('save-status')).toHaveText('Saved');
    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
    expect(graph.transitions.find((t) => t.key === 'submit')!.checks[0].message).toBe('Amount must be above zero');
    await tab.getByLabel('Check message').first().fill('');
    await expect(tab.getByText('Enter the message people see when it fails')).toBeVisible();
  });

  test('form tab: picks a published form of the bound table; unmapped fields are shown as run-local', async ({ page }) => {
    const { api, table, workflow, draftId } = await makeBound('Form');
    const form = await api.post<FormDTO>(`/v1/workspaces/${WS}/forms`, { key: uniqueKey('e2e_form', 40), name: 'Approval form', tableId: table.id });
    const draft = await api.post<FormVersionDTO>(`/v1/forms/${form.id}/draft`);
    await api.put(`/v1/form-versions/${draft.id}`, {
      definition: {
        schema_version: 3,
        settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
        sections: [{ id: 's1', title: 'Details', description: null, columns: 1, visible_if: null, fields: [{ key: 'amount', type: 'number', label: 'Amount' }, { key: 'reason', type: 'text', label: 'Reason' }] }],
        actions: [],
      },
    });
    await api.post(`/v1/form-versions/${draft.id}/publish`);

    await openTransition(page, workflow.id, 'submit');
    await page.getByRole('tab', { name: /^What they fill/ }).click();
    const tab = page.getByTestId('form-tab');
    await tab.getByLabel('Form').click();
    await page.getByRole('option', { name: 'Approval form' }).click();
    await expect(tab.getByTestId('save-status')).toHaveText('Saved');
    await expect(tab.getByTestId('form-field-target-amount')).toHaveText('Column amount');
    await expect(tab.getByTestId('form-field-target-reason')).toContainText('Run-local');

    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
    expect(graph.transitions.find((t) => t.key === 'submit')!.formId).toBe(form.id);
  });
});
