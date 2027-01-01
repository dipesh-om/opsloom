import { expect, test, type Page } from '@playwright/test';
import type { EmitterDTO, EventTypeDTO, InvokerDTO, ModuleDTO, TableDTO, TableWorkflowDTO, TypeSchema, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

const WS = WORKSPACE.slug;

/**
 * A fresh table (amount: number, region: text) with a bound workflow, and a second table `lines` (sku: text, qty: number)
 * for row emitters. Nothing here depends on the seed.
 */
async function makeBound(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E init ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `${name} ${uniqueKey('t').slice(-6)}` });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'region', label: 'Region', type: 'text' });
  const lines = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_l'), name: uniqueKey('Lines') });
  await api.post(`/v1/tables/${lines.id}/columns`, { key: 'sku', label: 'SKU', type: 'text' });
  await api.post(`/v1/tables/${lines.id}/columns`, { key: 'qty', label: 'Quantity', type: 'number' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
    workflowKey: uniqueKey('e2e_wf'),
    workflowName: `Flow ${name}`,
    statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' },
    startPolicy: 'manual',
    restartPolicy: 'never',
  });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const draftId = workflow.versions.find((v) => v.status === 'draft')!.id;
  return { api, mod, table, lines, workflow, draftId };
}

const openWorkflow = async (page: Page, workflowId: string) => {
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
};

/** What `makeBound` and the workflow page itself call. */
const BASE: [string, string][] = [
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/workspaces/{ws}/modules', 'get'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/tables/{id}/workflows', 'post'],
  ['/v1/workflows/{id}', 'get'],
  ['/v1/workflow-versions/{id}', 'get'],
  ['/v1/workspaces/{ws}/roles', 'get'],
];
const INVOKERS: [string, string][] = [['/v1/workflows/{id}/invokers', 'get'], ['/v1/workflows/{id}/invokers', 'post'], ['/v1/invokers/{id}', 'delete']];
const EMITTERS: [string, string][] = [['/v1/workflow-versions/{id}/emitters', 'post'], ['/v1/emitters/{id}', 'patch'], ['/v1/emitters/{id}', 'delete']];

test.describe('[builder-ui] initiators and emitters @core', () => {
  // Each test skips (before creating anything) only when the server's OpenAPI document lacks an endpoint IT calls, or its
  // helpers or the screens under test do. Once they are there the test runs for real, and a regression that removes one
  // fails the `expect` in `requireEndpoints` instead of skipping. Path parameter names are ignored.
  async function requireEndpoints(extra: [string, string][]) {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
    const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
    const missing = [...BASE, ...extra].filter(([path, method]) => !have.get(norm(path))?.[method]);
    test.skip(missing.length > 0, `Task 11 waits on Track D: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  }

  test('row_updated initiator limited to a column change persists', async ({ page }) => {
    await requireEndpoints([...INVOKERS, ['/v1/invokers/{id}', 'patch']]);
    const { api, table, workflow } = await makeBound('RowUpd');
    try {
      await openWorkflow(page, workflow.id);
      await page.getByRole('tab', { name: 'Initiators', exact: true }).click();
      const panel = page.getByTestId('invokers-panel');
      await panel.getByRole('button', { name: 'Add initiator', exact: true }).click();
      const form = panel.getByTestId('new-invoker');
      await form.getByLabel('Initiator kind', { exact: true }).click();
      await page.getByRole('option', { name: 'Row updated', exact: true }).click();
      // The workflow's own table is preselected; the column filter lists its columns.
      await expect(form.getByLabel('new initiator table', { exact: true })).toContainText(table.name);
      await form.getByRole('checkbox', { name: 'Column Amount', exact: true }).click();
      await form.getByRole('button', { name: 'Add', exact: true }).click();

      const card = panel.locator('[data-testid="invoker-card"][data-kind="row_updated"]');
      await expect(card).toHaveCount(1);
      await expect(card.getByRole('checkbox', { name: 'Column Amount', exact: true })).toBeChecked();
      await expect(card.getByRole('checkbox', { name: 'Column Region', exact: true })).not.toBeChecked();
      const [saved] = await api.get<InvokerDTO[]>(`/v1/workflows/${workflow.id}/invokers`);
      expect(saved).toMatchObject({ kind: 'row_updated', mode: 'start', tableId: table.id, config: { columns: ['amount'] } });

      // Editing a saved initiator autosaves.
      await card.getByRole('checkbox', { name: 'Column Region', exact: true }).click();
      await expect(card.getByTestId('save-status')).toHaveText('Saved');
      const [again] = await api.get<InvokerDTO[]>(`/v1/workflows/${workflow.id}/invokers`);
      expect(again!.config.columns).toEqual(['amount', 'region']);

      await page.reload();
      await page.getByRole('tab', { name: 'Initiators', exact: true }).click();
      const reloaded = page.locator('[data-testid="invoker-card"][data-kind="row_updated"]');
      await expect(reloaded.getByRole('checkbox', { name: 'Column Amount', exact: true })).toBeChecked();
      await expect(reloaded.getByRole('checkbox', { name: 'Column Region', exact: true })).toBeChecked();
    } finally {
      for (const i of await api.get<InvokerDTO[]>(`/v1/workflows/${workflow.id}/invokers`).catch(() => [] as InvokerDTO[])) await api.del(`/v1/invokers/${i.id}`).catch(() => {});
    }
  });

  test('webhook initiator shows its secret once and the POST URL', async ({ page }) => {
    await requireEndpoints([...INVOKERS, ['/v1/invokers/{id}/secret', 'post']]);
    const { api, workflow } = await makeBound('Hook');
    const invoker = await api.post<InvokerDTO>(`/v1/workflows/${workflow.id}/invokers`, { kind: 'webhook', mode: 'start', config: {} });
    try {
      await openWorkflow(page, workflow.id);
      await page.getByRole('tab', { name: 'Initiators', exact: true }).click();
      const card = page.locator('[data-testid="invoker-card"][data-kind="webhook"]');
      await expect(card.getByTestId('webhook-url')).toContainText(`/v1/invokers/${invoker.id}/webhook`);
      await expect(card.getByTestId('webhook-url')).toContainText('POST');
      await expect(card.getByTestId('webhook-secret')).toHaveCount(0);
      await expect(card.getByTestId('secret-state')).toContainText('No secret yet');

      await card.getByRole('button', { name: 'Generate secret', exact: true }).click();
      const shown = card.getByTestId('webhook-secret-value');
      await expect(shown).toBeVisible();
      const secret = (await shown.textContent())!.trim();
      expect(secret.length).toBeGreaterThanOrEqual(16);
      await expect(card.getByRole('button', { name: 'Copy secret', exact: true })).toBeVisible();
      expect(page.url()).not.toContain(secret);
      // The server keeps only a hash: the initiator list never carries the secret.
      const listed = await api.get<InvokerDTO[]>(`/v1/workflows/${workflow.id}/invokers`);
      expect(JSON.stringify(listed)).not.toContain(secret);
      expect(listed[0]).toMatchObject({ hasSecret: true });
      expect(listed[0]!.webhookUrl ?? `/v1/invokers/${invoker.id}/webhook`).toMatch(new RegExp(`/v1/invokers/${invoker.id}/webhook$`));

      // Rotating asks first and produces a different secret.
      await card.getByRole('button', { name: 'Hide secret', exact: true }).click();
      await expect(card.getByTestId('webhook-secret')).toHaveCount(0);
      await card.getByRole('button', { name: 'Rotate secret', exact: true }).click();
      await card.getByRole('button', { name: 'Confirm rotate', exact: true }).click();
      await expect(shown).toBeVisible();
      expect((await shown.textContent())!.trim()).not.toBe(secret);

      // After a reload the secret is gone for good.
      await page.reload();
      await page.getByRole('tab', { name: 'Initiators', exact: true }).click();
      const after = page.locator('[data-testid="invoker-card"][data-kind="webhook"]');
      await expect(after.getByTestId('secret-state')).toContainText('A secret is set');
      await expect(after.getByTestId('webhook-secret')).toHaveCount(0);
      await expect(after.getByTestId('webhook-url')).toContainText(`/v1/invokers/${invoker.id}/webhook`);
      await expect(page.locator('body')).not.toContainText(secret);
    } finally {
      await api.del(`/v1/invokers/${invoker.id}`).catch(() => {});
    }
  });

  test('create_row emitter with a typed mapping; a type error is shown inline', async ({ page }) => {
    await requireEndpoints([...EMITTERS, ['/v1/workspaces/{ws}/event-types', 'get'], ['/v1/workspaces/{ws}/event-types', 'post']]);
    const { api, mod, lines, workflow, draftId } = await makeBound('Emit');
    // Event types have no delete endpoint (02 §3): this one stays in the seeded workspace under a unique key.
    const eventKey = uniqueKey('e2e_evt', 40).replace(/_/g, '.');
    const schema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: ['number', 'null'], 'x-wb-type': 'number' } }, required: [] }; // the column is not required, so row.amount may be empty
    await api.post<EventTypeDTO>(`/v1/workspaces/${WS}/event-types`, { key: eventKey, name: 'E2E amount event', payloadSchema: schema });
    try {
      await openWorkflow(page, workflow.id);
      const section = page.getByTestId('workflow-emitters');

      // create_row: a literal is read by the column's type; one that does not fit is refused inline and nothing is saved.
      await section.getByRole('button', { name: 'Add emitter', exact: true }).click();
      const card = section.getByTestId('emitter-card').first();
      await card.getByLabel('Emitter target', { exact: true }).click();
      await page.getByRole('option', { name: 'Create a row', exact: true }).click();
      await card.getByLabel('Emitter table', { exact: true }).click();
      await page.getByRole('option', { name: `${lines.name} (${mod.name})`, exact: true }).click();
      await card.getByRole('button', { name: 'Add value', exact: true }).click();
      await card.getByLabel('Values name 1', { exact: true }).click();
      await page.getByRole('option', { name: 'Quantity (number)', exact: true }).click();
      await card.getByLabel('Values value 1', { exact: true }).fill('five');
      await expect(card).toContainText('Enter a number');
      await expect(card.getByTestId('emitter-incomplete')).toBeVisible();
      await expect(section.getByTestId('emitters-unsaved')).toBeVisible();
      expect((await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`)).emitters).toHaveLength(0);

      await card.getByLabel('Values value 1', { exact: true }).fill('5');
      await card.getByRole('button', { name: 'Add value', exact: true }).click();
      await card.getByLabel('Values name 2', { exact: true }).click();
      await page.getByRole('option', { name: 'SKU (text)', exact: true }).click();
      await card.getByLabel('Values value 2', { exact: true }).fill('{{payload.sku}}');
      await expect(card.getByTestId('save-status')).toHaveText('Saved');
      await expect(section.getByTestId('emitters-unsaved')).toHaveCount(0);
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(graph.emitters).toHaveLength(1);
      expect(graph.emitters[0]).toMatchObject({ emitOn: 'run_completed', target: 'create_row', config: { table: lines.key, mapping: { qty: 5, sku: '{{payload.sku}}' } } });

      // event: the server checks the payload mapping against the event type's schema; the row it names shows the error.
      await section.getByRole('button', { name: 'Add emitter', exact: true }).click();
      const event = section.getByTestId('emitter-card').nth(1);
      await event.getByLabel('Emitter target', { exact: true }).click();
      await page.getByRole('option', { name: 'Publish an event', exact: true }).click();
      await event.getByLabel('Emitter event type', { exact: true }).click();
      await page.getByRole('option', { name: `E2E amount event (${eventKey})`, exact: true }).click();
      await event.getByRole('button', { name: 'Add field', exact: true }).click();
      await event.getByLabel('Emitter payload name 1', { exact: true }).fill('amount');
      await event.getByLabel('Emitter payload value 1', { exact: true }).fill('{{row.region}}');
      await expect(event.getByTestId('mapping-issue').first()).toBeVisible();
      await expect(event.getByTestId('emitter-not-saved')).toBeVisible();
      await expect(section.getByTestId('emitters-unsaved')).toBeVisible();
      // An event emitter with an empty payload is valid and may already exist (created after the debounce); the refused mapping never landed.
      const refused = (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`)).emitters.filter((e: EmitterDTO) => e.target === 'event');
      expect(refused.every((e: EmitterDTO) => e.payloadMapping.amount === undefined)).toBe(true);

      // Fixing the mapping saves it.
      await event.getByLabel('Emitter payload value 1', { exact: true }).fill('{{row.amount}}');
      await expect(event.getByTestId('save-status')).toHaveText('Saved');
      await expect(event.getByTestId('mapping-issue')).toHaveCount(0);
      const after = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      expect(after.emitters.filter((e: EmitterDTO) => e.target === 'event')).toHaveLength(1);
      expect(after.emitters.find((e: EmitterDTO) => e.target === 'event')).toMatchObject({ config: { eventType: eventKey }, payloadMapping: { amount: '{{row.amount}}' } });

      // Reload: both emitters and their typed values come back.
      await page.reload();
      const again = page.getByTestId('workflow-emitters').getByTestId('emitter-card');
      await expect(again).toHaveCount(2);
      await expect(again.first().getByLabel('Values value 1', { exact: true })).toHaveValue('5');
    } finally {
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`).catch(() => null);
      for (const e of graph?.emitters ?? []) await api.del(`/v1/emitters/${e.id}`).catch(() => {});
    }
  });
});
