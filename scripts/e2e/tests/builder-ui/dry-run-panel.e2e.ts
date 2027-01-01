import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { RunDetailDTO, RunDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { clickHeaderAction } from '../../support/header-actions';
import { signIn } from '../../support/auth';
import { inspectorAfterSelect } from '../../support/inspector';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { settled } from '../../support/axe-shot';

// SP2-01: the Test panel of the workflow builder runs a move with `dryRun: true`: each stage shown, a failing check named,
// nothing written. (The server does not audit a dry run today; the audit part of the register's "done when" is a server gap.)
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

test.describe('[builder-ui] SP2-01 dry-run panel @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`a failing check is named, a passing move would commit, nothing is written @${width}`, async ({ page }) => {
      const { api, wf, run } = await publishedWithCheck();
      const before = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      await clickHeaderAction(page, 'Test');
      const panel = page.getByTestId('dry-run-panel');
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId('dry-run-go')).toBeDisabled();

      await panel.getByTestId('dry-run-run').click();
      await page.getByRole('option').first().click();
      await panel.getByTestId('dry-run-move').click();
      await page.getByRole('option', { name: /Finish/ }).click();

      await panel.getByTestId('dry-run-input').fill('{"amount": 0}');
      await panel.getByTestId('dry-run-go').click();
      await expect(panel.getByTestId('dry-run-outcome')).toContainText('amount_pos', { timeout: 20_000 });
      await expect(panel.getByTestId('dry-run-outcome')).toContainText('Amount must be positive');
      await expect(panel.getByTestId('dry-run-stage-checks')).toHaveAttribute('data-status', 'failed');
      await axeAndShot(page, 'dry-run-failed', width, '[data-testid=dry-run-panel]');

      await panel.getByTestId('dry-run-input').fill('{"amount": 5}');
      await panel.getByTestId('dry-run-go').click();
      await expect(panel.getByTestId('dry-run-outcome')).toHaveAttribute('data-kind', 'ok', { timeout: 20_000 });
      await expect(panel.getByTestId('dry-run-stage-checks')).toHaveAttribute('data-status', 'passed');
      await axeAndShot(page, 'dry-run-ok', width, '[data-testid=dry-run-panel]');

      // editing the input drops the result: it is never shown beside input it was not made with
      await panel.getByTestId('dry-run-input').fill('{"amount": 6}');
      await expect(panel.getByTestId('dry-run-result')).toHaveCount(0);

      // a bad input never reaches the server
      await panel.getByTestId('dry-run-input').fill('[1]');
      await expect(panel.getByTestId('dry-run-go')).toBeDisabled();

      // nothing was written: the run is where it was
      const after = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      expect(after.status).toBe('running');
      expect(after.state).toEqual(before.state);
      expect(after.history.length).toBe(before.history.length);
    });
  }

  // SP3-00 R4: the move's own inspector offers "Test this move": the Test panel opens with that move chosen.
  for (const width of [1440, 1024]) {
    test(`"Test this move" opens the Test panel with the selected move chosen @${width}`, async ({ page }) => {
      const { wf } = await publishedWithCheck();
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      await page.getByTestId('transition-edge-finish').dispatchEvent('click');
      await inspectorAfterSelect(page);
      await page.getByTestId('test-this-move').click();
      const panel = page.getByTestId('dry-run-panel');
      await expect(panel).toBeVisible();
      await expect(panel.getByText('Pick a run to test this move.')).toBeVisible();
      await panel.getByTestId('dry-run-run').click();
      await page.getByRole('option').first().click();
      await expect(panel.getByTestId('dry-run-move')).toContainText('Finish', { timeout: 20_000 });
      await expect(panel.getByTestId('dry-run-go')).toBeEnabled();
      await axeAndShot(page, 'test-this-move', width, '[data-testid=dry-run-panel]');
    });
  }

  // SP3-00 R4b: after a Test, each step of the move shows what the dry run said; a failing check names itself on its step.
  for (const width of [1440, 1024]) {
    test(`a failed Test marks "What must be true" with the check's message and writes nothing @${width}`, async ({ page }) => {
      const { api, wf, run } = await publishedWithCheck();
      const before = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      await page.getByTestId('transition-edge-finish').dispatchEvent('click');
      await inspectorAfterSelect(page);
      await expect(page.getByTestId('step-verdict-what-must-be-true')).toHaveCount(0);
      await page.getByTestId('test-this-move').click();
      const panel = page.getByTestId('dry-run-panel');
      await panel.getByTestId('dry-run-run').click();
      await page.getByRole('option').first().click();
      await panel.getByTestId('dry-run-input').fill('{"amount": 0}');
      await panel.getByTestId('dry-run-go').click();
      await expect(panel.getByTestId('dry-run-outcome')).toContainText('Amount must be positive', { timeout: 20_000 });
      await page.keyboard.press('Escape');
      await expect(panel).toBeHidden();
      const chip = page.getByTestId('step-verdict-what-must-be-true');
      await expect(chip).toHaveAttribute('data-status', 'failed');
      await expect(chip).toContainText('Failed');
      await expect(page.getByTestId('step-verdict-who')).toHaveAttribute('data-status', 'passed');
      await page.getByRole('tab', { name: /^What must be true/ }).click();
      await expect(page.getByTestId('step-verdict-message-what-must-be-true')).toContainText('Amount must be positive');
      await axeAndShot(page, 'step-verdicts', width, '[data-testid=step-verdict-what-must-be-true]');
      const after = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      expect(after.state).toEqual(before.state);
      expect(after.history.length).toBe(before.history.length);
    });
  }
});
