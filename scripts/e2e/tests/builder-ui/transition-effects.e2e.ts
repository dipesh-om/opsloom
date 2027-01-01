import { expect, test, type Page } from '@playwright/test';
import { PlatformHttpError, type ListRowsResult, type ModuleDTO, type TableDTO, type TableWorkflowDTO, type TransitionDTO, type WorkflowDTO, type WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { addChange } from '../../support/changes-menu';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;

type Api = Awaited<ReturnType<typeof platformAs>>;

/** A table with a bound workflow (initial → final) and one draft transition `key` between its two states. */
async function bind(api: Api, moduleId: string, name: string, transitionKey: string, startPolicy: 'manual' | 'on_create' = 'manual') {
  const table = await api.post<TableDTO>(`/v1/modules/${moduleId}/tables`, { key: uniqueKey('e2e_t'), name });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
    workflowKey: uniqueKey('e2e_wf'),
    workflowName: `${name} flow`,
    statusColumn: { key: uniqueKey('e2e_st'), label: `${name} status` },
    startPolicy,
    restartPolicy: 'never',
  });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const draftId = workflow.versions.find((v) => v.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  const transition = await api.post<TransitionDTO>(`/v1/workflow-versions/${draftId}/transitions`, { key: transitionKey, name: transitionKey, fromStateKey: initial.key, toStateKey: final.key });
  return { table, workflow, draftId, transition };
}

/** Two tables: vehicles (transition `assign`) and orders (transition `dispatch`, link column `vehicle` to vehicles). */
async function makeLinked() {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E fx ${uniqueKey('m').slice(-6)}` });
  const vehicles = await bind(api, mod.id, `Vehicles ${uniqueKey('v').slice(-5)}`, 'assign');
  const orders = await bind(api, mod.id, `Orders ${uniqueKey('o').slice(-5)}`, 'dispatch');
  await api.post(`/v1/tables/${orders.table.id}/columns`, { key: 'vehicle', label: 'Vehicle', type: 'link', linkTableId: vehicles.table.id });
  return { api, vehicles, orders };
}

async function openTransition(page: Page, workflowId: string, key: string) {
  // one session per test: a signed-in /login redirects away, so a second signIn would wait for a form that never shows
  if (page.url() === 'about:blank') await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  await page.getByTestId(`transition-edge-${key}`).click();
  await expect(page.getByTestId('transition-inspector')).toBeVisible();
}

async function pick(page: Page, label: string, option: string | RegExp) {
  await page.getByLabel(label, { exact: true }).click();
  await page.getByRole('option', { name: option }).click();
}

test.describe('[builder-ui] in-commit effects and start checks @core', () => {
  // Track D's rev 5 endpoints (Task 12b): in-commit effects, system-only transitions and start checks. While the
  // server's OpenAPI document lacks any endpoint the tests (and the screens under test) call, these tests are skipped
  // before anything is created; `PATCH /v1/workflow-versions/{id}` is Task 12b's own marker (UpdateWorkflowVersionRequest).
  test.beforeAll(async () => {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    // Every endpoint the tests (and their helpers, and the screens under test) call.
    const missing = [
      ['/v1/workspaces/{ws}/modules', 'post'],
      ['/v1/workspaces/{ws}/modules', 'get'],
      ['/v1/modules/{id}/tables', 'post'],
      ['/v1/tables/{id}', 'get'],
      ['/v1/tables/{id}/columns', 'post'],
      ['/v1/tables/{id}/workflows', 'post'],
      ['/v1/tables/{id}/rows', 'post'],
      ['/v1/tables/{id}/rows', 'get'],
      ['/v1/table-workflows/{id}', 'patch'],
      ['/v1/workflows/{id}', 'get'],
      ['/v1/workspaces/{ws}/workflows', 'get'],
      ['/v1/workflow-versions/{id}', 'get'],
      ['/v1/workflow-versions/{id}', 'patch'],
      ['/v1/workflow-versions/{id}/transitions', 'post'],
      ['/v1/workflow-versions/{id}/validate', 'post'],
      ['/v1/workflow-versions/{id}/publish', 'post'],
      ['/v1/transitions/{id}', 'patch'],
      ['/v1/workspaces/{ws}/roles', 'get'],
      ['/v1/workspaces/{ws}/attributes', 'get'],
      ['/v1/workspaces/{ws}/forms', 'get'],
      ['/v1/workspaces/{ws}/functions', 'get'],
      ['/v1/workspaces/{ws}/connectors', 'get'],
      ['/v1/workspaces/{ws}/me', 'get'],
    ].filter(([path, method]) => !doc.paths[path]?.[method]);
    test.skip(missing.length > 0, `Task 9b waits on Track D (Task 12b) and B: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  });

  test('adds a fire_transition effect to a system-only target and publishes', async ({ page }) => {
    const { api, vehicles, orders } = await makeLinked();

    // 1. Mark the target transition system-only: its Form, API checks and Transforms tabs turn off.
    await openTransition(page, vehicles.workflow.id, 'assign');
    const toggle = page.getByRole('switch', { name: 'System-only' });
    await toggle.click();
    await expect(page.getByTestId('system-only-status')).toHaveText('Saved');
    await expect(page.getByRole('tab', { name: /^What they fill/ })).toBeDisabled();
    await expect(page.getByTestId('panel-API checks')).toBeHidden();
    await expect(page.getByTestId('panel-Transforms')).toBeHidden();
    await expect(page.getByTestId('system-only-note')).toHaveText('System-only transitions run without a form, API checks or transforms');
    expect((await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${vehicles.draftId}`)).transitions.find((t) => t.key === 'assign')!.systemOnly).toBe(true);
    await api.post(`/v1/workflow-versions/${vehicles.draftId}/publish`);

    // 2. On the orders transition: In-commit effects → Fire transition through the link column.
    await openTransition(page, orders.workflow.id, 'dispatch');
    await page.getByRole('tab', { name: /^What changes/ }).click();
    const tab = page.getByTestId('effects-tab');
    await expect(page.getByTestId('what-changes-note')).toContainText('same transaction; any failure cancels the whole transition');
    await addChange(page, 'effect');
    await pick(page, 'Effect kind', 'Fire transition');
    await pick(page, 'Effect table', vehicles.table.name);
    await pick(page, 'Effect target', /Linked row via Vehicle/);
    await pick(page, 'Effect transition', /assign/);
    await expect(tab.getByTestId('save-status')).toHaveText('Saved');

    const saved = (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${orders.draftId}`)).transitions.find((t) => t.key === 'dispatch')!;
    expect(saved.commitEffects).toHaveLength(1);
    expect(saved.commitEffects[0]).toMatchObject({ kind: 'fire_transition', table: vehicles.table.id, target: { linkColumn: 'vehicle' }, transitionKey: 'assign' });
    await expect(page.getByTestId('transition-edge-dispatch').getByTestId('badge-effects')).toHaveText('FX 1');

    // 3. Validate is clean and Publish succeeds; the target's edge carries the system badge.
    await page.getByRole('button', { name: 'Validate' }).click();
    await expect(page.getByTestId('validation-panel')).toContainText('No errors');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByTestId('version-status')).toContainText('published');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${vehicles.workflow.id}`);
    await expect(page.getByTestId('transition-edge-assign').getByTestId('badge-system')).toHaveText('system');
  });

  test('a non-system target is refused inline', async ({ page }) => {
    const { api, vehicles, orders } = await makeLinked();
    // `assign` stays a normal transition and is published; the effect is saved through the API (the picker itself
    // never offers it) so the definition check has something to refuse.
    await api.post(`/v1/workflow-versions/${vehicles.draftId}/publish`);
    await api.patch(`/v1/transitions/${orders.transition.id}`, {
      commitEffects: [{ key: 'fire_assign', kind: 'fire_transition', table: vehicles.table.id, target: { linkColumn: 'vehicle' }, transitionKey: 'assign' }],
    });

    await openTransition(page, orders.workflow.id, 'dispatch');
    await page.getByRole('tab', { name: /^What changes/ }).click();
    const tab = page.getByTestId('effects-tab');
    await expect(tab.getByTestId('effect-card')).toHaveCount(1);
    // The picker lists it, disabled, and says why.
    await tab.getByLabel('Effect transition', { exact: true }).click();
    const option = page.getByRole('option', { name: /assign/ });
    await expect(option).toHaveAttribute('aria-disabled', 'true');
    await expect(option).toContainText('Mark it system-only first');
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Validate' }).click();
    const problem = tab.getByTestId('effect-card').getByTestId('effect-problem');
    await expect(problem).toHaveAttribute('data-code', 'effect_not_system_only');
    await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
  });

  test('binding start check refuses a row create', async ({ page }) => {
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E start ${uniqueKey('m').slice(-6)}` });
    const { table, draftId } = await bind(api, mod.id, `Requests ${uniqueKey('r').slice(-5)}`, 'approve', 'on_create');
    await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
    // D's start path refuses with `cannot_start` while the workflow has no published version, before any start check
    // runs, so the draft is validated and published first.
    const report = await api.post<{ ok: boolean; problems: unknown[] }>(`/v1/workflow-versions/${draftId}/validate`);
    expect(report.ok, JSON.stringify(report.problems)).toBe(true);
    await api.post(`/v1/workflow-versions/${draftId}/publish`);

    // The start check is built on the Workflows tab: amount <= 1000, blocking.
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=workflows`);
    const panel = page.getByTestId('binding-row').first().getByTestId('start-checks-panel');
    await panel.getByRole('button', { name: 'Add check' }).click();
    await panel.getByLabel('Check label').fill('Amount limit');
    await panel.getByLabel('Check message').fill('Amount is above 1000');
    const rule = panel.getByTestId('check-rule');
    await rule.getByRole('button', { name: 'Condition' }).click();
    await rule.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Amount' }).click();
    await rule.getByRole('combobox').nth(1).click();
    await page.getByRole('option', { name: '≤' }).click();
    await rule.getByPlaceholder('value').fill('1000');
    await rule.getByPlaceholder('value').blur();
    const patched = page.waitForResponse((r) => r.url().includes('/table-workflows/') && r.request().method() === 'PATCH');
    await page.getByTestId('binding-row').first().getByRole('button', { name: 'Save' }).click();
    expect((await patched).ok()).toBe(true);
    const bound = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).workflows[0];
    expect(bound.startChecks).toHaveLength(1);
    expect(bound.startChecks![0]).toMatchObject({ label: 'Amount limit', message: 'Amount is above 1000', severity: 'block', rule: { '<=': [{ var: 'row.amount' }, 1000] } });

    // The Data tab (Task 5) is not built yet, so the row is created through the API, which is the same server path
    // the grid uses: 5000 is refused with the check's message and no row appears; 500 is accepted.
    const refused = await api.post(`/v1/tables/${table.id}/rows`, { values: { amount: 5000 } }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PlatformHttpError);
    const err = refused as PlatformHttpError;
    expect(err.code).toBe('checks_failed');
    expect(JSON.stringify(err.details)).toContain('Amount is above 1000');
    expect((await api.get<ListRowsResult>(`/v1/tables/${table.id}/rows`)).rows).toHaveLength(0);
    await api.post(`/v1/tables/${table.id}/rows`, { values: { amount: 500 } });
    expect((await api.get<ListRowsResult>(`/v1/tables/${table.id}/rows`)).rows).toHaveLength(1);
  });
});
