import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { currentTier, tenantFor } from '../../support/tenant';

// BLD-B-DELETE-STATE-KEEPS-MOVED-VIEW (M1 look of wb#826): deleting a state refitted and threw away a moved view (zoom 0.78 -> 0.65).
// The rule of wb#826 (b): once the person has moved the view, nothing refits it. A view the person has not touched still refits to the smaller graph.
const WS = tenantFor(currentTier()).slug;

async function seed() {
  const api = await platformAs('alice');
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_dv'), name: `DelView ${uniqueKey('w').slice(-6)}` });
  const v = wf.draftVersionId;
  const keys = ['start'];
  for (let i = 0; i < 4; i++) {
    await api.post(`/v1/workflow-versions/${v}/states`, { key: `s${i}`, name: ['Submitted', 'In review', 'Approved', 'Closed'][i]!, kind: 'normal', position: { x: 300 * (i + 1), y: 80 } });
    keys.push(`s${i}`);
  }
  for (let i = 0; i < keys.length - 1; i++) await api.post(`/v1/workflow-versions/${v}/transitions`, { key: `t${i}`, name: `Step ${i + 1}`, fromStateKey: keys[i], toStateKey: keys[i + 1] });
  return wf;
}

// Wide enough that the whole seeded graph fits the canvas at the zoom floor. At 1440 it does not, so the canvas anchors on the left and
// the last state sits half past the canvas edge: a click there focused the node without selecting it, and Delete then removed nothing
// or whatever was still selected (wb#1031 CI, main 9-10 Dec).
const VIEWPORT = { width: 1920, height: 1080 };

const nodeOf = (page: Page, key: string) => page.locator('.react-flow__node', { has: page.getByTestId(`state-node-${key}`) });

/** The state's whole box is inside the canvas, so a click on it is a click on the node (not on a clipped edge the canvas scrolls to). */
async function expectInCanvas(page: Page, key: string) {
  const box = (await nodeOf(page, key).boundingBox())!;
  const pane = (await page.locator('.react-flow__pane').boundingBox())!;
  const inside = box.x >= pane.x && box.y >= pane.y && box.x + box.width <= pane.x + pane.width && box.y + box.height <= pane.y + pane.height;
  expect(inside, `state ${key} (${JSON.stringify(box)}) is inside the canvas (${JSON.stringify(pane)})`).toBe(true);
}

/**
 * Click a state and delete it through the confirm dialog. React Flow deletes the SELECTED elements on the Delete key, so the key waits
 * until the clicked node is selected and focused (a key sent before that is dropped, wb#1025), and the dialog is asserted open before its
 * button is clicked.
 */
async function deleteState(page: Page, key: string) {
  await expectInCanvas(page, key);
  await page.getByTestId(`state-node-${key}`).click();
  await expect(nodeOf(page, key)).toHaveClass(/\bselected\b/);
  await expect(nodeOf(page, key)).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
}

test.describe('[builder-ui] deleting a state and the canvas view @core', () => {
  for (const moved of [true, false]) {
    test(`${moved ? 'a view the person moved is kept' : 'an untouched view still refits'} after a state is deleted`, async ({ page }) => {
      test.setTimeout(180_000);
      const wf = await seed();
      await signIn(page, 'alice', 'builder');
      await page.setViewportSize(VIEWPORT);
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
      await expect(page.getByTestId('state-node-s3')).toBeVisible();
      await page.waitForTimeout(2_500);
      const transform = () => page.locator('.react-flow__viewport').evaluate((el) => getComputedStyle(el).transform);
      if (moved) {
        // zoom in with the pointer on the state that will be deleted: the zoom keeps the point under the pointer still, so the state stays on the canvas
        await expectInCanvas(page, 's3');
        const box = (await nodeOf(page, 's3').boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, -300);
        await page.waitForTimeout(600);
      }
      const before = await transform();
      await deleteState(page, 's3');
      await expect(page.getByTestId('state-node-s3')).toHaveCount(0);
      await page.waitForTimeout(1_500);
      if (moved) expect(await transform(), 'the view the person set is kept').toBe(before);
      else expect(await transform(), 'an untouched view refits to the smaller graph').not.toBe(before);
    });
  }

  // Review of wb#950: the pan that centres an added state was not recorded as the app's own view, so the next delete read it as the person's move and never refitted.
  test('an untouched view: add a state, delete it, and the view still refits', async ({ page }) => {
    test.setTimeout(180_000);
    const wf = await seed();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize(VIEWPORT);
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    await expect(page.getByTestId('state-node-s3')).toBeVisible();
    await page.waitForTimeout(2_500);
    const transform = () => page.locator('.react-flow__viewport').evaluate((el) => getComputedStyle(el).transform);
    await page.locator('header button[aria-label="More actions"]:visible').first().click();
    await page.getByRole('menuitem', { name: 'Add state' }).click();
    await page.getByLabel('State name').fill('Extra');
    await page.getByRole('dialog').getByRole('button', { name: 'Add state', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Extra', { exact: true }).first()).toBeVisible();
    await page.waitForTimeout(1_500);
    const afterAdd = await transform();
    // delete the state just added: the add centred it, so it is on the canvas (s3 may now be off it)
    await deleteState(page, 'extra');
    await expect(page.getByTestId('state-node-extra')).toHaveCount(0);
    await page.waitForTimeout(1_500);
    expect(await transform(), 'the view refits after the delete (it was not the person who moved it)').not.toBe(afterAdd);
  });
});
