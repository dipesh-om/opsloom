import { expect, test } from '@playwright/test';
import type { TransitionDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] parallel transitions @core', () => {
  test('transitions between the same two states keep their labels apart, so each can be picked', async ({ page }) => {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_par'), name: `Par ${uniqueKey('w').slice(-6)}` });
    const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
    const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
    const from = graph.states.find((s) => s.kind === 'initial')!.key;
    const to = graph.states.find((s) => s.kind === 'final')!.key;
    for (const key of ['submit', 'review']) {
      await api.post<TransitionDTO>(`/v1/workflow-versions/${draftId}/transitions`, { key, name: key[0].toUpperCase() + key.slice(1), fromStateKey: from, toStateKey: to });
    }
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);

    const keys = ['finish', 'submit', 'review'];
    for (const k of keys) await expect(page.getByTestId(`transition-edge-${k}`)).toBeVisible();
    // Fit-to-view animates: measure all three together and wait until none overlap.
    await expect
      .poll(async () => {
        const boxes = await Promise.all(keys.map(async (k) => (await page.getByTestId(`transition-edge-${k}`).boundingBox())!));
        return boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height).map(() => keys[i]));
      })
      .toEqual([]);
    // Each one is clickable and opens its own inspector.
    for (const k of keys) {
      await page.getByTestId(`transition-edge-${k}`).click();
      await expect(page.getByTestId('transition-inspector')).toBeVisible();
    }
  });
});
