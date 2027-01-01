import { expect, test } from '@playwright/test';
import type { RunDTO, WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

// UI-AUDIT-RUNS-PHONE-ADJUSTMENT-LINKS-SMALLTARGET: the workflow link of the Runs table is a 24px target (WCAG 2.5.8) and the row does not grow for it.
const WS = WORKSPACE.slug;

test.describe('[builder-ui] the Runs table link is a 24px target that costs no row height @core', () => {
  for (const [width, height] of [[390, 844], [820, 1180], [1440, 900]] as const) {
    test(`at ${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_rl'), name: `RunLink ${uniqueKey('n').slice(-6)}` });
      const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
      await api.post(`/v1/workflow-versions/${draftId}/validate`);
      await api.post(`/v1/workflow-versions/${draftId}/publish`);
      const run = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      await page.setViewportSize({ width, height });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs?workflow=${wf.id}`);
      const row = page.locator(`[data-testid="run-row"][data-run-id="${run.id}"]`);
      const link = row.getByRole('link').first();
      await expect(link).toBeVisible();
      expect((await link.boundingBox())!.height, 'the workflow link is a 24px target').toBeGreaterThanOrEqual(24);
      const withLink = (await row.boundingBox())!.height;
      await link.evaluate((el) => {
        (el as HTMLElement).style.cssText += ';padding:0;margin:0;min-height:0';
      });
      const without = (await row.boundingBox())!.height;
      expect(Math.abs(withLink - without), 'the link adds nothing to the row height').toBeLessThanOrEqual(1);
    });
  }
});
