import { expect, test } from '@playwright/test';
import type { WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { inspectorAfterSelect } from '../../support/inspector';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R2: "Advanced: change the key" checks first (how many references move), then renames.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] change a transition key and carry its references @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`dry run, confirm, timer follows @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_ren'), name: `Rename ${uniqueKey('w').slice(-6)}` });
      const v = wf.draftVersionId;
      const g0 = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
      const from = g0.states.find((s) => s.kind === 'initial')!;
      const to = g0.states.find((s) => s.kind === 'final')!;
      await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'send', name: 'Send', fromStateKey: from.key, toStateKey: to.key });
      await api.post(`/v1/workflow-versions/${v}/timers`, { stateKey: from.key, key: 'auto_send', afterMinutes: 60, businessHours: false, action: 'fire_transition', transitionKey: 'send', roles: [] });
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      if (width < 768) {
        await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
        await axeAndShot(page, 'rename-key', width, [['main']]);
        return;
      }
      await page.getByTestId('transition-edge-send').click();
      await inspectorAfterSelect(page);
      const box = page.getByTestId('rename-key');
      await box.getByText('Advanced: change the key').click();
      await box.getByLabel('Transition key').fill('submit');
      // keyboard path: Enter checks, focus moves to the confirm button, Enter confirms
      await box.getByLabel('Transition key').press('Enter');
      await expect(box.getByTestId('rename-plan')).toContainText('1 reference will change.');
      await expect(box.getByTestId('rename-plan')).toContainText('1 timer');
      // the check wrote nothing
      expect((await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`)).transitions.map((t) => t.key)).toContain('send');
      await axeAndShot(page, 'rename-key', width, [['[data-testid="rename-key"]']]);
      await expect(box.getByRole('button', { name: 'Change key to submit' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('transition-inspector').locator('code', { hasText: /^submit$/ })).toBeVisible();
      await expect(box.getByLabel('Transition key')).toBeFocused();
      const g1 = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
      expect(g1.transitions.map((t) => t.key)).toContain('submit');
      expect(g1.timers.find((t) => t.key === 'auto_send')?.transitionKey).toBe('submit');
    });
  }
});
