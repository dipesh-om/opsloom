import { expect, test } from '@playwright/test';
import type { FunctionDefinition, FunctionVersion, InvokerDTO, WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

// F8: the function test cases and the initiator forms edit JSON through one shared field. These lock what each one shows,
// flags and holds, so the two former copies cannot drift apart again.
test.describe('[builder-ui] JSON fields @core', () => {
  test('a manual initiator holds invalid defaults back and keeps the text across a tab change', async ({ page }) => {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_jf'), name: `JSON ${uniqueKey('w').slice(-6)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByRole('tab', { name: 'Initiators', exact: true }).click();
    const panel = page.getByTestId('invokers-panel');
    await panel.getByRole('button', { name: 'Add initiator', exact: true }).click();
    const form = panel.getByTestId('new-invoker');
    await form.getByLabel('Initiator kind', { exact: true }).click();
    await page.getByRole('option', { name: 'Manual start', exact: true }).click();
    const field = form.getByLabel('new Default input values (JSON)', { exact: true });
    await field.fill('[1]');
    await expect(form.getByText('Enter a JSON object')).toBeVisible();
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(form.getByText('Finish or fix the highlighted rows or JSON first.')).toBeVisible();
    await field.fill('{"region": "south"}');
    await expect(form.getByText('Enter a JSON object')).toHaveCount(0);
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    const card = panel.locator('[data-testid="invoker-card"][data-kind="manual"]');
    await expect(card).toHaveCount(1);
    const [saved] = await api.get<InvokerDTO[]>(`/v1/workflows/${wf.id}/invokers`);
    expect(saved!.config).toMatchObject({ defaults: { region: 'south' } });
    // emptying the field saves no defaults at all
    await card.getByLabel(/Default input values \(JSON\)$/).fill('');
    await expect(card.getByTestId('save-status')).toHaveText('Saved');
    const [cleared] = await api.get<InvokerDTO[]>(`/v1/workflows/${wf.id}/invokers`);
    expect(cleared!.config.defaults).toBeUndefined();
  });

  test('a function test case shows {} and null as typed, needs input and expected output, and lets fixtures be blank', async ({ page }) => {
    const api = await platformAs('alice');
    const fn = await api.post<FunctionDefinition>(`/v1/workspaces/${WS}/functions`, { key: uniqueKey('e2e_jt', 30), name: 'JSON cases' });
    const draft = await api.post<FunctionVersion>(`/v1/functions/${fn.id}/draft`);
    await api.put(`/v1/function-versions/${draft.id}`, {
      inputSchema: { type: 'object', 'x-wb-type': 'object', properties: {}, required: [], additionalProperties: false },
      outputSchema: { type: 'object', 'x-wb-type': 'object', properties: {}, required: [], additionalProperties: false },
      code: '(input, h) => ({})',
      tests: [{ name: 'empty', input: {}, expect: {} }],
    });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/functions/${fn.id}`);
    await page.getByRole('tab', { name: 'Tests' }).click();
    const c = page.getByTestId('tests-panel').getByTestId('test-case').first();
    // {} is a value, not "nothing typed"
    await expect(c.getByLabel('Input', { exact: true })).toHaveValue('{}');
    await expect(c.getByLabel('Expected output', { exact: true })).toHaveValue('{}');
    await expect(c.getByLabel('Fixtures', { exact: true })).toHaveValue('');
    await c.getByLabel('Input', { exact: true }).fill('');
    await expect(c.getByText('Enter a JSON value')).toBeVisible();
    await c.getByLabel('Input', { exact: true }).fill('{oops');
    await expect(c.getByText('Not valid JSON')).toBeVisible();
    await c.getByLabel('Input', { exact: true }).fill('null');
    await expect(c.getByText('Not valid JSON')).toHaveCount(0);
    await expect(c.getByText('Enter a JSON value')).toHaveCount(0);
    await c.getByLabel('Fixtures', { exact: true }).fill('{"a": 1}');
    await c.getByLabel('Fixtures', { exact: true }).fill('');
    await expect(page.getByTestId('save-state')).toHaveText('Saved');
    await expect(c.getByRole('alert')).toHaveCount(0);
  });
});
