import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { RunDetailDTO, RunDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { clickHeaderAction } from '../../support/header-actions';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { settled } from '../../support/axe-shot';

// SP2-02: saved samples in the Test panel: save a dry run as a sample, list, load, delete, run the suite and read the report.
const WS = WORKSPACE.slug;

async function axeAndShot(page: Page, label: string, width: number, scope: string) {
  await page.waitForTimeout(500); // the panel's slide-in must finish: axe reads the blended colour
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [[sel]] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  }, scope);
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`) });
  }
}

async function publishedWithCheck() {
  const api = await platformAs('alice');
  // The seeded workspace's data schema has no grants until it holds a table (a first standalone run 500s otherwise); make one.
  const mod = await api.post<{ id: string }>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E dry ${uniqueKey('m').slice(-6)}` });
  await api.post(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Dry run grants' });
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_dr'), name: `Dry run ${uniqueKey('n').slice(-6)}` });
  const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
  const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
  const t = graph.transitions.find((x) => x.key === 'finish')!;
  await api.patch(`/v1/transitions/${t.id}`, {
    checks: [{ key: 'amount_pos', label: 'Amount', rule: { '>': [{ var: 'input.amount' }, 0] }, message: 'Amount must be positive', severity: 'block' }],
  });
  const report = await api.post<{ ok: boolean; problems: unknown[] }>(`/v1/workflow-versions/${draftId}/validate`);
  expect(report.ok, JSON.stringify(report.problems)).toBe(true);
  await api.post(`/v1/workflow-versions/${draftId}/publish`);
  const run = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
  return { api, wf, run };
}

async function pickAndRun(page: Page, input: string) {
  const panel = page.getByTestId('dry-run-panel');
  await panel.getByTestId('dry-run-input').fill(input);
  await panel.getByTestId('dry-run-go').click();
  await expect(panel.getByTestId('dry-run-result')).toBeVisible({ timeout: 20_000 });
}

test.describe('[builder-ui] SP2-02 saved samples @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`save, list, load, run the suite, delete @${width}`, async ({ page }) => {
      const { api, wf } = await publishedWithCheck();
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      await clickHeaderAction(page, 'Test');
      const panel = page.getByTestId('dry-run-panel');
      await expect(panel.getByTestId('samples-empty')).toBeVisible();
      await expect(panel.getByTestId('sample-save')).toBeDisabled(); // nothing run yet

      await panel.getByTestId('dry-run-run').click();
      await page.getByRole('option').first().click();
      await panel.getByTestId('dry-run-move').click();
      await page.getByRole('option', { name: /Finish/ }).click();

      await pickAndRun(page, '{"amount": 5}');
      // the record-answers box is on by default, can be switched off and on, and the save form stays accessible with it
      const record = panel.getByTestId('sample-record-calls');
      await expect(record).toBeVisible();
      await expect(record).toBeChecked();
      await record.click();
      await expect(record).not.toBeChecked();
      await record.click();
      await expect(record).toBeChecked();
      await axeAndShot(page, 'samples-save-form', width, '[data-testid=dry-run-panel]');
      await panel.getByTestId('sample-name').fill('Positive amount');
      await panel.getByTestId('sample-save').click();
      await expect(panel.getByTestId('sample-row')).toHaveCount(1);
      await pickAndRun(page, '{"amount": 0}');
      await panel.getByTestId('sample-name').fill('Zero amount');
      await panel.getByTestId('sample-save').click();
      await expect(panel.getByTestId('sample-row')).toHaveCount(2);

      // a third sample made through the API expects the zero amount to commit: the suite must call it out
      await api.post(`/v1/workflows/${wf.id}/samples`, { name: 'Wrong expectation', transitionKey: 'finish', input: { amount: 0 }, actor: { roles: [], attributes: {} }, expected: { committed: true } });
      await page.reload();
      await clickHeaderAction(page, 'Test');
      await expect(panel.getByTestId('sample-row')).toHaveCount(3);

      await panel.getByTestId('samples-run').click();
      await expect(panel.getByTestId('samples-summary')).toContainText('2 of 3 passed, 1 failed', { timeout: 30_000 });
      const outcome = (name: string) => panel.getByTestId('sample-result').filter({ hasText: name });
      await expect(outcome('Positive amount')).toHaveAttribute('data-outcome', 'pass');
      await expect(outcome('Zero amount')).toHaveAttribute('data-outcome', 'pass');
      await expect(outcome('Wrong expectation')).toHaveAttribute('data-outcome', 'fail');
      await axeAndShot(page, 'samples-suite', width, '[data-testid=dry-run-panel]');

      // load fills the move and the input
      await panel.getByRole('button', { name: 'Load sample Positive amount' }).click();
      await expect(panel.getByTestId('dry-run-input')).toHaveValue(/"amount": 5/);
      await expect(panel.getByTestId('dry-run-move')).toContainText('finish');
      await expect(panel.getByText('Pick a run to test this move.')).toBeVisible();

      // delete asks first, and removes only that sample
      await panel.getByRole('button', { name: 'Delete sample Wrong expectation' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(panel.getByTestId('sample-row')).toHaveCount(2);
      const left = await api.get<{ name: string }[]>(`/v1/workflows/${wf.id}/samples`);
      expect(left.map((s) => s.name).sort()).toEqual(['Positive amount', 'Zero amount']);
    });
  }
});
