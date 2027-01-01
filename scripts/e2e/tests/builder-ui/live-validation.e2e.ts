import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R7: the draft is validated after edits pause, without pressing Validate; fixing the problem clears it.
const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] live validation @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`a problem appears on its own and goes when fixed @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_live'), name: `Live ${uniqueKey('w').slice(-6)}` });
      await api.post(`/v1/workflow-versions/${wf.draftVersionId}/states`, { key: 'island', name: 'Island', kind: 'normal', position: { x: 300, y: 300 } });
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      if (width < 768) {
        await expect(page.getByText('The designer needs a wider screen')).toBeVisible();
        await axeAndShot(page, 'live-validation', width, [['main']]);
        return;
      }
      // no Validate click: the panel is there on its own
      const panel = page.getByTestId('validation-panel');
      await expect(panel).toBeVisible({ timeout: 15_000 });
      await expect(panel.getByTestId('problem-goto').first()).toBeVisible();
      await axeAndShot(page, 'live-validation', width, [['[data-testid="validation-panel"]']]);
      // fix it by removing the stray state: the panel goes without a click
      await api.del(`/v1/states/${(await api.get<{ states: { id: string; key: string }[] }>(`/v1/workflow-versions/${wf.draftVersionId}`)).states.find((s) => s.key === 'island')!.id}`);
      await page.reload();
      await expect(page.getByTestId('state-node-island')).toHaveCount(0);
      await expect(panel).toBeHidden({ timeout: 15_000 });
    });
  }
});
