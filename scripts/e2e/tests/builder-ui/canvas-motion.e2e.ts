import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] canvas motion @core', () => {
  async function open(page: import('@playwright/test').Page) {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_b30'), name: `B30 ${uniqueKey('w').slice(-6)}` });
    await api.post(`/v1/workflow-versions/${wf.draftVersionId}/transitions`, { key: 'auto', name: 'Auto', fromStateKey: 'start', toStateKey: 'done', isAutomatic: true });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await expect(page.getByTestId('transition-edge-auto')).toBeVisible();
  }

  test('an automatic transition animates its dashes', async ({ page }) => {
    await open(page);
    await expect(page.locator('.react-flow__edge.animated')).toHaveCount(1);
  });

  test('prefers-reduced-motion leaves the edges still', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);
    await expect(page.locator('.react-flow__edge.animated')).toHaveCount(0);
  });
});
