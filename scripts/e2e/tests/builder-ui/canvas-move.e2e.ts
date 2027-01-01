import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

test.describe('[builder-ui] canvas moves are saved @core', () => {
  async function open(page: import('@playwright/test').Page) {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_b29'), name: `B29 ${uniqueKey('w').slice(-6)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    const node = page.locator('.react-flow__node').filter({ has: page.getByTestId('state-node-done') });
    const posOf = async () => (await api.get<{ states: { key: string; position: { x: number; y: number } }[] }>(`/v1/workflow-versions/${wf.draftVersionId}`)).states.find((st) => st.key === 'done')!.position;
    return { node, posOf };
  }

  test('an arrow-key move of a selected state is persisted', async ({ page }) => {
    let saved = 0;
    page.on('request', (r) => r.method() === 'PATCH' && /\/v1\/states\//.test(r.url()) && saved++);
    const { node, posOf } = await open(page);
    const before = await posOf();
    await node.focus();
    await expect(node).toBeFocused();
    await page.keyboard.press('Enter');
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    // held keys: every press counts, none is lost to an earlier save settling
    await expect.poll(async () => (await posOf()).x).toBeGreaterThan(before.x + 2 * 5);
    expect(saved).toBe(3);
  });

  test('a mouse drag saves once', async ({ page }) => {
    let saved = 0;
    page.on('request', (r) => r.method() === 'PATCH' && /\/v1\/states\//.test(r.url()) && saved++);
    const { node, posOf } = await open(page);
    const before = await posOf();
    const box = (await node.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 120, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await posOf()).y).toBeGreaterThan(before.y);
    await page.waitForTimeout(500);
    expect(saved).toBe(1);
  });
});

