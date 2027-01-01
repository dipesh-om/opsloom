import { expect, test, type Page } from '@playwright/test';
import type { ConnectorDTO, FunctionDefinition, FunctionVersion, IntegrationOperation, ModuleDTO, TableDTO, TableWorkflowDTO, TransitionDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { addPostAction } from '../../support/after-menu';
import { signIn } from '../../support/auth';
import { addChange } from '../../support/changes-menu';
import { addCheck } from '../../support/checks-menu';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;
// Track N's mock APIs (scripts/mocks, `npm run mocks`): GET /pincode?pin=… The server under test must run with
// INTEGRATIONS_ALLOW_PRIVATE=true, or the connector's loopback base URL is refused (`invalid_url`).
const MOCKS = envUrl('MOCKS_URL');

/** A fresh table (amount: number, region: text, total: number), a bound workflow and one draft transition `submit`. */
async function makeBound(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E pipe ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'total', label: 'Total', type: 'number' });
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
  return { api, table, workflow, draftId, submit };
}

/** A connector with a read-only GET operation over the mock PIN-code API, removed by the caller. */
async function makeConnector(api: Awaited<ReturnType<typeof platformAs>>) {
  const connector = await api.post<ConnectorDTO>(`/v1/workspaces/${WS}/connectors`, {
    key: uniqueKey('e2e_mock', 40),
    name: 'E2E mock',
    description: null,
    baseUrl: MOCKS,
    authType: 'none',
    authConfig: {},
    defaultHeaders: {},
    timeoutMs: 10000,
  });
  const operation = await api.post<IntegrationOperation>(`/v1/connectors/${connector.id}/operations`, {
    key: 'pincode',
    name: 'PIN lookup',
    description: null,
    method: 'GET',
    path: '/pincode',
    query: { pin: '{{inputs.pin}}' },
    headers: {},
    body: null,
    inputs: [{ key: 'pin', label: 'PIN', type: 'string', required: true }],
    outputMapping: { city: '$.city' },
    outputSchema: null,
    successCondition: null,
    errorMessage: null,
    readOnly: true,
    idempotent: true,
  });
  return { connector, operation };
}

async function openTransition(page: Page, workflowId: string, key: string) {
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
  // the canvas is still fitting the graph when a fast build lets the click through to the page behind the edge: click the element itself (as the other transition specs do)
  const edge = page.getByTestId(`transition-edge-${key}`);
  await expect(edge).toBeVisible();
  await edge.dispatchEvent('click');
  await expect(page.getByTestId('transition-inspector')).toBeVisible();
}

async function pick(page: Page, label: string, option: string | RegExp) {
  await page.getByLabel(label, { exact: true }).click();
  await page.getByRole('option', { name: option }).click();
}

test.describe('[builder-ui] transition inspector: API checks, transforms, after @core', () => {
  // Track D's workflow endpoints, L's functions and O's connectors and executor: while the server's OpenAPI document
  // lacks any of them these tests are skipped before anything is created. Once they are all there the tests run for
  // real; a regression that removes one is only caught by the skip message, so watch it in the run output.
  test.beforeAll(async () => {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    // Every endpoint the tests (and their helpers, and the screens under test) call.
    const missing = [
      ['/v1/workspaces/{ws}/modules', 'post'],
      ['/v1/modules/{id}/tables', 'post'],
      ['/v1/tables/{id}/columns', 'post'],
      ['/v1/tables/{id}/workflows', 'post'],
      ['/v1/workflows/{id}', 'get'],
      ['/v1/workflow-versions/{id}', 'get'],
      ['/v1/workflow-versions/{id}/transitions', 'post'],
      ['/v1/transitions/{id}', 'patch'],
      ['/v1/workflow-versions/{id}/emitters', 'post'],
      ['/v1/emitters/{id}', 'patch'],
      ['/v1/emitters/{id}', 'delete'],
      ['/v1/workspaces/{ws}/connectors', 'get'],
      ['/v1/workspaces/{ws}/connectors', 'post'],
      ['/v1/connectors/{id}', 'delete'],
      ['/v1/connectors/{id}/operations', 'get'],
      ['/v1/connectors/{id}/operations', 'post'],
      ['/v1/integrations/execute', 'post'],
      ['/v1/workspaces/{ws}/roles', 'get'],
      ['/v1/workspaces/{ws}/attributes', 'get'],
      ['/v1/workspaces/{ws}/me', 'get'],
      ['/v1/tables/{id}', 'get'],
      ['/v1/columns/{id}', 'delete'],
      ['/v1/workspaces/{ws}/functions', 'get'],
      ['/v1/workspaces/{ws}/functions', 'post'],
      ['/v1/functions/{id}/draft', 'post'],
      ['/v1/function-versions/{id}', 'put'],
      ['/v1/function-versions/{id}/publish', 'post'],
    ].filter(([path, method]) => !doc.paths[path]?.[method]);
    test.skip(missing.length > 0, `Task 9 waits on Tracks D, L and O: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  });

  test('API check with a live response preview through the test console', async ({ page }) => {
    const { api, workflow, draftId } = await makeBound('API check');
    let connector: ConnectorDTO | undefined;
    try {
      const made = await makeConnector(api);
      connector = made.connector;
      const operation = made.operation;
      const opName = `${connector.key}.${operation.key}`;
      await openTransition(page, workflow.id, 'submit');
      await page.getByRole('tab', { name: /^What must be true/ }).click();
      const tab = page.getByTestId('api-checks-tab');
      await addCheck(page, 'api');
      await pick(page, 'API check Connector', connector.name);
      await pick(page, 'API check Operation', operation.name);
      await tab.getByLabel('Input pin').fill('560001');
      await tab.getByRole('button', { name: 'Add mapped value' }).click();
      await tab.getByLabel('Mapped value name').fill('city');
      await tab.getByLabel('Mapped value path').fill('$.city');
      await tab.getByLabel('API check message').fill('PIN code not found');
      // Pass when the mapped city is Bengaluru (the first check's key is call_1).
      const pass = tab.getByTestId('pass-condition');
      await pass.getByRole('button', { name: 'Condition' }).click();
      await pass.getByRole('combobox').first().click();
      await page.getByRole('option', { name: 'call_1: city' }).click();
      await pass.getByPlaceholder('value').fill('Bengaluru');
      await pass.getByPlaceholder('value').blur();

      // Preview: the operation is called once through the test console and the mapped city is shown.
      await tab.getByRole('button', { name: 'Preview' }).click();
      await expect(tab.getByTestId('api-check-result')).toContainText('Preview only');
      await expect(tab.getByTestId('api-check-mapped')).toContainText('Bengaluru');

      // The check reaches the server once it is complete, and the edge shows its badge.
      await expect(tab.getByTestId('save-status')).toHaveText('Saved');
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      const saved = graph.transitions.find((t) => t.key === 'submit')!.preCalls;
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ operation: opName, inputs: { pin: '560001' }, map: { city: '$.city' }, message: 'PIN code not found', pass: { '==': [{ var: 'calls.call_1.city' }, 'Bengaluru'] }, timeoutMs: 10000, maxAgeMinutes: 10 });
      await expect(page.getByTestId('transition-edge-submit').getByTestId('badge-api-checks')).toHaveText('1 API');

      // A timeout above the limit is refused inline and not saved.
      await tab.getByLabel('Timeout (ms)').fill('20000');
      await expect(tab.getByText('At most 10000 ms')).toBeVisible();
      await expect(tab.getByTestId('api-checks-unsaved')).toBeVisible();
    } finally {
      if (connector) await api.del(`/v1/connectors/${connector.id}`).catch(() => {});
    }
  });

  test('transform with a function maps outputs to a column', async ({ page }) => {
    const { api, workflow, draftId } = await makeBound('Transform');
    const fnKey = uniqueKey('e2e_total', 40);
    // A function published through the API (L). There is no delete endpoint for functions: it stays in the workspace.
    const fn = await api.post<FunctionDefinition>(`/v1/workspaces/${WS}/functions`, { key: fnKey, name: `E2E total ${fnKey.slice(-6)}` });
    const draft = await api.post<FunctionVersion>(`/v1/functions/${fn.id}/draft`);
    const numberSchema = { type: 'object', 'x-wb-type': 'object', properties: { total: { type: 'number', 'x-wb-type': 'number' } }, required: ['total'] };
    await api.put(`/v1/function-versions/${draft.id}`, {
      inputSchema: { type: 'object', 'x-wb-type': 'object', properties: {} },
      outputSchema: numberSchema,
      code: '(input, h) => ({ total: 42 })',
      tests: [{ name: 'gives 42', input: {}, expect: { total: 42 } }],
    });
    await api.post(`/v1/function-versions/${draft.id}/publish`);

    await openTransition(page, workflow.id, 'submit');
    await page.getByRole('tab', { name: /^What changes/ }).click();
    const tab = page.getByTestId('transforms-tab');
    await addChange(page, 'function-transform');
    await pick(page, 'Transform function', new RegExp(fn.name));
    await tab.getByRole('button', { name: 'Add mapping' }).click();
    await tab.getByLabel('Transform output name').fill('total');
    await pick(page, 'Transform output target', /Total \(number\)/);
    await expect(tab.getByTestId('save-status')).toHaveText('Saved');

    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
    const t = graph.transitions.find((x) => x.key === 'submit')!.transforms;
    expect(t).toHaveLength(1);
    expect(t[0].function).toMatchObject({ functionId: fn.id, versionId: null });
    expect(t[0].map).toEqual({ total: { column: 'total' } });
    await expect(page.getByTestId('transition-edge-submit').getByTestId('badge-transforms')).toHaveText('1 transform');
  });

  test('connector post-action with write-back; a write-back to a column that is not writable is refused inline', async ({ page }) => {
    const { api, table, workflow, draftId } = await makeBound('Post-action');
    let connector: ConnectorDTO | undefined;
    try {
      const made = await makeConnector(api);
      connector = made.connector;
      const operation = made.operation;
      await openTransition(page, workflow.id, 'submit');
      await page.getByRole('tab', { name: /^After/ }).click();
      const tab = page.getByTestId('after-tab');
      await addPostAction(page, 'connector');
      await pick(page, 'Post-action Connector', connector.name);
      await pick(page, 'Post-action Operation', operation.name);
      await tab.getByLabel('Input pin').fill('560001');
      await tab.getByRole('button', { name: 'Add mapping' }).click();
      await tab.getByLabel('Write-back name').fill('city');

      // The designer still offers Region from its loaded table, but the column is gone: D refuses the write-back
      // (`invalid_definition`, problem path writeBack.city) and the message shows on that mapping row.
      const region = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'region')!;
      await api.del(`/v1/columns/${region.id}`);
      await pick(page, 'Write-back target', /Region \(text\)/);
      await expect(tab.getByTestId('mapping-issue').first()).toContainText(/region/i);
      let graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      // The action itself saved once its connector, operation and inputs were set; the refused write-back was not stored with it.
      expect(graph.emitters.filter((e) => e.transitionKey === 'submit').every((e) => !e.writeBack?.city)).toBe(true);

      // A writable column saves. (D checks that the column exists and is writable, not that the value's type fits it.)
      await pick(page, 'Write-back target', /Amount \(number\)/);
      await expect(tab.getByTestId('save-status')).toHaveText('Saved');
      await expect(tab.getByTestId('mapping-issue')).toHaveCount(0);
      graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      const made1 = graph.emitters.filter((e) => e.transitionKey === 'submit');
      expect(made1).toHaveLength(1);
      expect(made1[0]).toMatchObject({
        emitOn: 'transition',
        target: 'connector',
        enabled: true,
        config: { operation: `${connector.key}.${operation.key}`, inputs: { pin: '560001' } },
        writeBack: { city: { column: 'amount' } },
      });
      await expect(page.getByTestId('transition-edge-submit').getByTestId('badge-post-actions')).toHaveText('1 after');

      // A function that reshapes a successful response: picked, stored on the post-action, then cleared.
      const fnKey = uniqueKey('e2e_reshape', 40);
      const fn = await api.post<FunctionDefinition>(`/v1/workspaces/${WS}/functions`, { key: fnKey, name: `E2E reshape ${fnKey.slice(-6)}` });
      const fdraft = await api.post<FunctionVersion>(`/v1/functions/${fn.id}/draft`);
      const objectSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
      await api.put(`/v1/function-versions/${fdraft.id}`, { inputSchema: objectSchema, outputSchema: objectSchema, code: '(input, h) => ({})', tests: [{ name: 'empty', input: {}, expect: {} }] });
      await api.post(`/v1/function-versions/${fdraft.id}/publish`);
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflow.id}`);
      await page.getByTestId('transition-edge-submit').click();
      await page.getByRole('tab', { name: /^After/ }).click();
      await pick(page, 'Response transform function', new RegExp(fn.name));
      await expect(tab.getByTestId('save-status')).toHaveText('Saved');
      graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.emitters.find((e) => e.transitionKey === 'submit')!.transform).toMatchObject({ functionId: fn.id, versionId: null });
      await tab.getByTestId('after-transform').getByRole('button', { name: 'Clear' }).click();
      await expect(tab.getByTestId('save-status')).toHaveText('Saved');
      graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.emitters.find((e) => e.transitionKey === 'submit')!.transform).toBeNull();

      // A custom retry policy (not the UI default of 3), then removing the action.
      await tab.getByLabel('Custom retry policy').click();
      await tab.getByLabel('Retry max').fill('7');
      await expect(tab.getByTestId('save-status')).toHaveText('Saved');
      graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.emitters.find((e) => e.transitionKey === 'submit')!.retry).toMatchObject({ max: 7 });
      await tab.getByRole('button', { name: 'Remove', exact: true }).click();
      await expect(tab.getByTestId('post-action-card')).toHaveCount(0);
      graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.emitters.filter((e) => e.transitionKey === 'submit')).toHaveLength(0);
    } finally {
      if (connector) await api.del(`/v1/connectors/${connector.id}`).catch(() => {});
    }
  });
});
