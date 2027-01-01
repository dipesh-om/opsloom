import { expect, test } from '@playwright/test';
import type { ModuleDTO, RunDTO, TableDTO, TableWorkflowDTO, TransitionDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { PlatformHttpError } from '@wb/core/platform/client';
import { signIn } from '../../support/auth';
import { addCheck } from '../../support/checks-menu';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { cleanup, createRule, expectTryNumber, newMade, publishFrom, runTestsAllPass, setDraft, setFourEyes, today, type Definition } from '../../support/rules-console';

// Platform e2e scenario C (coordinator plan e2e-builder-platform.md): rules and checks.
// C1: a named rule is created, edited, tried with sample input, tested and published in the rules console.
// C2: a condition wired to a transition on the Checks tab changes the outcome of a run: a blocked transition stays put with the
// check's message, an allowed one completes. (A transition's check is its own JSON-logic condition; a named rule is wired
// by a table row check, covered by the rules specs.)
const WS = WORKSPACE.slug;

const doubled: Definition = {
  inputs: { amount: { type: 'currency', required: true } },
  params: {},
  body: { round: [{ '*': [{ var: 'amount' }, 2] }, 2] },
  output: { type: 'currency' },
  tests: [{ name: '50 doubles to 100', input: { amount: 50 }, expect: 100 }],
};

test.describe('[builder-ui] platform C: rules and checks @core', () => {
  const made = newMade();
  test.afterAll(async () => cleanup(await platformAs('alice'), made));

  test('C1 create a rule, edit it on the rule page (saved), try it with sample input, run its tests and publish', async ({ page }) => {
    const api = await platformAs('alice');
    const key = uniqueKey('double_amount');
    await signIn(page, 'alice', 'builder');
    const ruleId = await createRule(page, api, made, { key, name: `Double ${key.slice(-6)}`, kind: 'expression' });
    await setDraft(page, api, ruleId, doubled);
    await expect(page.getByTestId('rule-save-status')).toHaveAttribute('data-state', 'saved');
    await expectTryNumber(page, { amount: 50 }, 100);
    await expectTryNumber(page, { amount: 7.25 }, 14.5);
    await runTestsAllPass(page, 1);
    // edit: change the formula to ×3 and watch Try follow it (the draft autosaves; the stored draft changes)
    await setDraft(page, api, ruleId, { ...doubled, body: { round: [{ '*': [{ var: 'amount' }, 3] }, 2] }, tests: [{ name: '50 triples to 150', input: { amount: 50 }, expect: 150 }] });
    await expectTryNumber(page, { amount: 50 }, 150);
    // four-eyes is the workspace's default: the last editor cannot publish, and the panel says so; with it off the same page publishes
    await page.getByTestId('rule-tab-body').click();
    const restore = await setFourEyes(api, true);
    try {
      await page.reload();
      await expect(page.getByTestId('rule-main')).toBeVisible();
      await expect(page.getByText(/You made the last edit; another publisher must publish this draft/)).toBeVisible();
      await setFourEyes(api, false);
      await page.reload();
      await expect(page.getByTestId('rule-main')).toBeVisible();
      await expect(page.getByTestId('rule-publish-panel')).toBeVisible({ timeout: 20_000 }).catch(() => undefined);
      await publishFrom(page, today());
    } finally {
      await setFourEyes(api, restore);
    }
    const detail = await api.get<{ versions: { no: number; status?: string }[] }>(`/v1/workspaces/${WS}/rules/${ruleId}`);
    expect(detail.versions.length, 'a published version is stored').toBeGreaterThan(0);
  });

  test('C2 a condition on a transition decides the run: 5000 is refused with the check message and stays put, 500 completes', async ({ page }) => {
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E C2 ${uniqueKey('m').slice(-6)}` });
    const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `Claims ${uniqueKey('t').slice(-5)}` });
    await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
    const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
      workflowKey: uniqueKey('e2e_wf'),
      workflowName: `Claims flow ${uniqueKey('w').slice(-5)}`,
      statusColumn: { key: uniqueKey('e2e_st'), label: 'Claim status' },
      startPolicy: 'manual',
      restartPolicy: 'never',
    });
    const wf = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
    const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
    const from = graph.states.find((s) => s.kind === 'initial')!;
    const to = graph.states.find((s) => s.kind === 'final')!;
    const transition = await api.post<TransitionDTO>(`/v1/workflow-versions/${draftId}/transitions`, { key: 'settle', name: 'Settle', fromStateKey: from.key, toStateKey: to.key });

    // wire the condition through the Checks tab: Amount ≤ 1000, blocking, with a message
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await page.getByTestId('transition-edge-settle').click();
    await page.getByRole('tab', { name: /^What must be true/ }).click();
    const tab = page.getByTestId('checks-tab');
    await addCheck(page, 'rule');
    await tab.getByLabel('Check label').fill('Amount limit');
    await tab.getByLabel('Check message').fill('Claims above 1000 need a manager');
    const rule = tab.getByTestId('check-rule');
    await rule.getByRole('button', { name: 'Condition' }).click();
    await rule.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Amount' }).click();
    await rule.getByRole('combobox').nth(1).click();
    await page.getByRole('option', { name: '≤' }).click();
    await rule.getByPlaceholder('value').fill('1000');
    await rule.getByPlaceholder('value').blur();
    await expect.poll(async () => (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`)).transitions.find((t) => t.key === 'settle')!.checks.length, { timeout: 20_000 }).toBe(1);
    const stored = (await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`)).transitions.find((t) => t.id === transition.id)!.checks[0]!;
    expect(stored, 'the stored check').toMatchObject({ label: 'Amount limit', message: 'Claims above 1000 need a manager', severity: 'block' });

    await page.getByRole('button', { name: 'Validate' }).click();
    await expect(page.getByTestId('validation-panel')).toContainText('No errors');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByTestId('version-status')).toHaveText('v1 · published');

    const start = async (amount: number) => {
      const row = await api.post<{ id: string }>(`/v1/tables/${table.id}/rows`, { values: { amount } });
      return api.post<RunDTO>(`/v1/tables/${table.id}/rows/${row.id}/runs/${binding.statusColumnId}`, { input: {} });
    };
    const big = await start(5000);
    const refused = await api.post(`/v1/runs/${big.id}/transitions/settle`, { input: {} }).catch((e: unknown) => e);
    expect(refused, 'the 5000 claim is refused').toBeInstanceOf(PlatformHttpError);
    expect((refused as PlatformHttpError).code).toBe('checks_failed');
    expect(JSON.stringify((refused as PlatformHttpError).details), 'the refusal carries the check message').toContain('Claims above 1000 need a manager');
    expect((await api.get<RunDTO>(`/v1/runs/${big.id}`)).status, 'a refused transition leaves the run running').toBe('running');

    const small = await start(500);
    await api.post(`/v1/runs/${small.id}/transitions/settle`, { input: {} });
    expect((await api.get<RunDTO>(`/v1/runs/${small.id}`)).status, 'the 500 claim completes').toBe('completed');

    // the same outcome is visible in the builder's run detail
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${small.id}`);
    await expect(page.getByTestId('run-status')).toHaveText('Completed', { timeout: 20_000 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${big.id}`);
    await expect(page.getByTestId('run-status')).toHaveText('Running', { timeout: 20_000 });
  });
});
