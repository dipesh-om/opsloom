import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] self-loop transitions @core', () => {
  test('a self-loop is drawn outside its state and can be selected', async ({ page }) => {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_loop'), name: `Loop ${uniqueKey('w').slice(-6)}` });
    for (const key of ['escalate', 'remind']) {
      await api.post(`/v1/workflow-versions/${wf.draftVersionId}/transitions`, { key, name: key, fromStateKey: 'start', toStateKey: 'start' });
    }
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    const node = (await page.getByTestId('state-node-start').boundingBox())!;
    const boxes = [];
    for (const key of ['escalate', 'remind']) {
      const label = page.getByTestId(`transition-edge-${key}`);
      await expect(label).toBeVisible();
      const b = (await label.boundingBox())!;
      // outside the state's box, not under it
      expect(b.y + b.height).toBeLessThanOrEqual(node.y);
      boxes.push(b);
    }
    // two loops on one state do not sit on top of each other
    expect(Math.abs(boxes[0].y - boxes[1].y)).toBeGreaterThan(50);
    await page.getByTestId('transition-edge-remind').click();
    await expect(page.getByTestId('transition-inspector')).toBeVisible();
  });
});
