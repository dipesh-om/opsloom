import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { RunDetailDTO, RunDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { settled } from '../../support/axe-shot';

// SP2-03 follow-up: a past move replays as a dry run on a run that has ended (the server judges it from the state the entry left).
const WS = WORKSPACE.slug;

async function axeAndShot(page: Page, label: string, width: number) {
  await page.waitForTimeout(500); // the panel's slide-in must finish: axe reads the blended colour
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [['[data-testid=dry-run-panel]']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`) });
  }
}

test.describe('[builder-ui] SP2-03 replay on an ended run @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`a past move replays as a dry run after the run ended, writing nothing @${width}`, async ({ page }) => {
      const api = await platformAs('alice');
      // the seeded workspace's data schema has no grants until it holds a table (a first standalone run 500s otherwise)
      const mod = await api.post<{ id: string }>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E rp ${uniqueKey('m').slice(-6)}` });
      await api.post(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Replay grants' });
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_rp'), name: `Replay ${uniqueKey('n').slice(-6)}` });
      const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      const start = graph.states.find((s) => s.kind === 'initial')!;
      const touch = await api.post<{ id: string }>(`/v1/workflow-versions/${draftId}/transitions`, { key: 'touch', name: 'Touch', fromStateKey: start.key, toStateKey: start.key });
      await api.patch(`/v1/transitions/${touch.id}`, {
        checks: [{ key: 'amount_pos', label: 'Amount', rule: { '>': [{ var: 'input.amount' }, 0] }, message: 'Amount must be positive', severity: 'block' }],
      });
      expect((await api.post<{ ok: boolean }>(`/v1/workflow-versions/${draftId}/validate`)).ok).toBe(true);
      await api.post(`/v1/workflow-versions/${draftId}/publish`);
      const run = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      await api.post(`/v1/runs/${run.id}/transitions/touch`, { input: { amount: 5 } });
      await api.post(`/v1/runs/${run.id}/cancel`, { reason: 'e2e' });
      const before = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      expect(before.status).toBe('cancelled');

      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${run.id}`);
      const entry = page.getByTestId('timeline-entry').filter({ hasText: 'Touch' });
      await expect(entry.getByTestId('replay-dry-run')).toBeEnabled();
      await entry.getByTestId('replay-dry-run').click();
      const panel = page.getByTestId('dry-run-panel');
      await expect(panel.getByTestId('dry-run-input')).toHaveValue(/"amount": 5/);
      await panel.getByTestId('dry-run-go').click();
      await expect(panel.getByTestId('dry-run-outcome')).toHaveAttribute('data-kind', 'ok', { timeout: 20_000 });
      await axeAndShot(page, 'run-replay-ended', width);
      const after = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      expect(after.history.length, 'the replay wrote no history').toBe(before.history.length);
      expect(after.status).toBe('cancelled');
    });
  }
});
