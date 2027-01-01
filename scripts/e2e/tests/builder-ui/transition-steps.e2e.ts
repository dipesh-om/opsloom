import { expect, test, type Page, type Route } from '@playwright/test';
import type { FormDTO, FormVersionDTO, ModuleDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R1a (axe covers the active step's panel, as validation-deep-link does; the inactive-tab contrast of the shared Tabs style is not part of this change): the transition inspector's guided steps (who, what they fill, what must be true, what changes, after).
const WS = tenantFor(currentTier()).slug;
const PANEL = '[data-testid="transition-inspector"]';

/** A refusal for a cross-origin PATCH of a transition (the platform is another origin than the builder), including the preflight. */
const refuse = (route: Route) => {
  const cors = { 'access-control-allow-origin': process.env.BUILDER_URL ?? '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  const method = route.request().method();
  if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  if (method === 'PATCH') return route.fulfill({ status: 403, contentType: 'application/json', headers: cors, body: JSON.stringify({ code: 'forbidden', message: 'Not allowed here.' }) });
  return route.fallback();
};

/** A table (columns `amount`, `region`) with a bound workflow and a draft transition `submit`; with `form`, a published form with fields amount and reason. */
async function makeBound(name: string, withForm = false) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E steps ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'region', label: 'Region', type: 'text' });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, { workflowKey: uniqueKey('e2e_wf'), workflowName: `Flow ${name}`, statusColumn: { key: uniqueKey('e2e_st'), label: 'Approval' }, startPolicy: 'manual', restartPolicy: 'never' });
  const workflow = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const v = workflow.versions.find((x) => x.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
  const initial = graph.states.find((s) => s.kind === 'initial')!;
  const final = graph.states.find((s) => s.kind === 'final')!;
  const transition = await api.post<{ id: string }>(`/v1/workflow-versions/${v}/transitions`, { key: 'submit', name: 'Submit', fromStateKey: initial.key, toStateKey: final.key });
  let form: FormDTO | null = null;
  if (withForm) {
    form = await api.post<FormDTO>(`/v1/workspaces/${WS}/forms`, { key: uniqueKey('e2e_form', 40), name: 'Steps form', tableId: table.id });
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
    await api.patch(`/v1/transitions/${transition.id}`, { formId: form.id });
  }
  const stored = async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).transitions.find((t) => t.key === 'submit')!;
  return { api, workflow, transition, stored };
}

async function open(page: Page, workflowId: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${workflowId}`);
}


const select = async (page: Page, width: number) => {
  await page.getByTestId('transition-edge-submit').click();
  await expect(page.getByTestId('transition-inspector')).toBeVisible();
  void width;
};

test.describe('[builder-ui] transition steps @core', () => {
  for (const width of [1440, 1024]) {
    test(`five steps; the input schema saves without a form @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await makeBound('Schema');
      await open(page, m.workflow.id, width);
      await select(page, width);
      const panel = page.locator(PANEL);
      await expect(panel.getByRole('tab')).toHaveText([/^Who/, /^What they fill/, /^What must be true/, /^What changes/, /^After/]);
      await expect(panel.getByTestId('who-summary')).toHaveText('Anyone who can edit the record can fire it.');

      await panel.getByRole('tab', { name: /^What they fill/ }).click();
      const schema = panel.getByTestId('input-schema');
      await schema.getByRole('button', { name: 'Add field' }).click();
      await schema.getByLabel('Field name').fill('note');
      await expect.poll(async () => Object.keys((await m.stored()).inputSchema?.properties ?? {})).toEqual(['note']);
      await expect(schema.getByTestId('schema-status').getByTestId('save-status')).toHaveText('Saved');
      // the step shows how many things it holds
      await expect(panel.getByTestId('count-What they fill')).toContainText('1');
      await axeAndShot(page, 'transition-steps', width, [[`${PANEL} [role="tabpanel"][data-state="active"]`]]);

      // a reload keeps it (at 1440 the inspector is open after a reload; below 1280 it starts closed, and the API read above covers persistence there)
      if (width >= 1280) {
        await page.reload();
        await select(page, width);
        await panel.getByRole('tab', { name: /^What they fill/ }).click();
        await expect(panel.getByLabel('Field name')).toHaveValue('note');
      }
    });

    test(`a form field's target is editable and saves @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const m = await makeBound('Mapping', true);
      await open(page, m.workflow.id, width);
      await select(page, width);
      const panel = page.locator(PANEL);
      await panel.getByRole('tab', { name: /^What they fill/ }).click();
      await expect(panel.getByTestId('form-field-target-reason')).toContainText('Run-local');
      // send "Reason" to the region column, and "Amount" run-local
      await panel.getByLabel('Where Reason goes').selectOption('column:region');
      await expect(panel.getByTestId('form-field-target-reason')).toHaveText('Column region');
      await panel.getByLabel('Where Amount goes').selectOption('run');
      await expect(panel.getByTestId('form-field-target-amount')).toContainText('Run-local');
      await expect(panel.getByTestId('mappings-status').getByTestId('save-status')).toHaveText('Saved');
      expect((await m.stored()).mappings).toEqual({ reason: { column: 'region' }, amount: { run: 'amount' } });
      // back to the default drops the entry
      await panel.getByLabel('Where Reason goes').selectOption('run');
      await expect(panel.getByTestId('mappings-status').getByTestId('save-status')).toHaveText('Saved');
      expect((await m.stored()).mappings).toEqual({ amount: { run: 'amount' } });
      await axeAndShot(page, 'transition-steps-form', width, [[`${PANEL} [role="tabpanel"][data-state="active"]`]]);
    });
  }

  test('a refused input schema or mapping save says so and keeps the stored value', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Refused');
    await open(page, m.workflow.id, 1440);
    await select(page, 1440);
    const panel = page.locator(PANEL);
    await panel.getByRole('tab', { name: /^What they fill/ }).click();
    await page.route('**/v1/transitions/*', refuse);
    const schema = panel.getByTestId('input-schema');
    // 'Add field' alone makes the (refused) save: it adds a valid row, and the app resets the rows when the save is refused, so a fill after it can find its input gone
    await schema.getByRole('button', { name: 'Add field' }).click();
    await expect(schema.getByTestId('schema-status').getByTestId('save-error')).toContainText("You don't have access to do that");
    expect((await m.stored()).inputSchema).toBeNull();
  });

  test('the old tab names still open their step, and the classic switch restores the seven tabs', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Classic');
    await open(page, m.workflow.id, 1440);
    await select(page, 1440);
    const panel = page.locator(PANEL);
    await panel.getByRole('tab', { name: /^What must be true/ }).click();
    await expect(panel.getByTestId('panel-Checks')).toBeVisible();
    await expect(panel.getByTestId('must-be-true')).toBeVisible();
    await panel.getByRole('tab', { name: /^What changes/ }).click();
    await expect(panel.getByTestId('what-changes')).toBeVisible();
    await expect(panel.getByTestId('panel-API checks')).toBeHidden();

    await panel.getByRole('switch', { name: 'Classic tabs' }).click();
    await expect(panel.getByRole('tab')).toHaveText([/^Access/, /^Form/, /^Checks/, /^API checks/, /^Transforms/, /^In-commit effects/, /^After/]);
    await panel.getByRole('switch', { name: 'Classic tabs' }).click();
    await expect(panel.getByRole('tab')).toHaveCount(5);
  });

  test('the designer is too narrow at 375: the steps are not offered, and the page passes axe', async ({ page }) => {
    const m = await makeBound('Narrow');
    await open(page, m.workflow.id, 375);
    await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
    await axeAndShot(page, 'transition-steps', 375, [['main']]);
  });

  test('quick successive mapping edits are all kept, even while an earlier save is in flight', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Rapid', true);
    await open(page, m.workflow.id, 1440);
    await page.route('**/v1/transitions/*', async (route) => {
      if (route.request().method() === 'PATCH') await new Promise((r) => setTimeout(r, 1200)); // keep the first save in flight
      await route.fallback();
    });
    await select(page, 1440);
    const panel = page.locator(PANEL);
    await panel.getByRole('tab', { name: /^What they fill/ }).click();
    await panel.getByLabel('Where Reason goes').selectOption('column:region');
    await panel.getByLabel('Where Amount goes').selectOption('run'); // no waiting between the edits
    await panel.getByLabel('Where Reason goes').selectOption('column:amount');
    await expect.poll(async () => (await m.stored()).mappings, { timeout: 15_000 }).toEqual({ reason: { column: 'amount' }, amount: { run: 'amount' } });
  });

  test('saving mappings leaves the input schema alone, and the reverse', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Independent', true);
    const note = { type: 'object', 'x-wb-type': 'object', additionalProperties: false, properties: { reason: { type: 'string', 'x-wb-type': 'text' } }, required: [] } // the server types mappings against the input schema, so it names the mapped field;
    await m.api.patch(`/v1/transitions/${m.transition.id}`, { inputSchema: note });
    await open(page, m.workflow.id, 1440);
    await select(page, 1440);
    const panel = page.locator(PANEL);
    await panel.getByRole('tab', { name: /^What they fill/ }).click();
    await panel.getByLabel('Where Reason goes').selectOption('column:region');
    await expect.poll(async () => (await m.stored()).mappings).toEqual({ reason: { column: 'region' } });
    expect((await m.stored()).inputSchema).toEqual(note);
    // and a schema save leaves the mappings: drop the form, edit the schema
    await m.api.patch(`/v1/transitions/${m.transition.id}`, { formId: null });
    await page.reload();
    await select(page, 1440);
    await panel.getByRole('tab', { name: /^What they fill/ }).click();
    const schema = panel.getByTestId('input-schema');
    await schema.getByRole('button', { name: 'Add field' }).click();
    await expect.poll(async () => Object.keys((await m.stored()).inputSchema?.properties ?? {}).length).toBe(2); // reason plus the new field
    expect((await m.stored()).mappings).toEqual({ reason: { column: 'region' } });
  });

  test('a refused mapping save says so and keeps the stored mappings', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('RefusedMap', true);
    await open(page, m.workflow.id, 1440);
    await select(page, 1440);
    const panel = page.locator(PANEL);
    await panel.getByRole('tab', { name: /^What they fill/ }).click();
    await page.route('**/v1/transitions/*', refuse);
    await panel.getByLabel('Where Reason goes').selectOption('column:region');
    await expect(panel.getByTestId('mappings-status').getByTestId('save-error')).toContainText("You don't have access to do that");
    expect((await m.stored()).mappings).toEqual({});
  });

  test('a problem link on a transition with a form lands in the problem\'s own control (Who: the condition, not the disabled System-only switch)', async ({ page }) => {
    test.setTimeout(180_000);
    const m = await makeBound('Focus', true);
    await m.api.put(`/v1/transitions/${m.transition.id}/access`, { allowedRoles: [], condition: { no_such_operator: [1] }, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] });
    await open(page, m.workflow.id, 1440);
    const panel = page.getByTestId('validation-panel');
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await select(page, 1440);
    await page.getByRole('tab', { name: /^What they fill/ }).click();
    await panel.getByTestId('problem-goto').filter({ hasText: /operator/i }).first().click();
    await expect(page.getByRole('tab', { name: /^Who/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-testid="panel-Access"] :focus')).toHaveCount(1);
    await expect(page.getByRole('switch', { name: 'System-only' })).not.toBeFocused();
  });
});
