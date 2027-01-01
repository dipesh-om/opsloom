import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { adminSql } from '../../support/db';
import { currentTier, tenantFor } from '../../support/tenant';

// BLD-B-FIT-ANY-NODE-AND-KEEP-VIEW: (a) a workflow with a from-any-state transition opens with the Any node and its edge label inside the pane (the fit's
// left bound is the leftmost node, which is the Any node, not Start); (b) once the person has zoomed or panned, a change of pane size never refits.
const WS = tenantFor(currentTier()).slug;

/** `extra` states after Start, in a row 260 apart as the builder lays them out, a chain of transitions, and a cancel that can be fired from any state. */
async function seedAny(extra: number) {
  const api = await platformAs('alice');
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_fa'), name: `FitAny ${uniqueKey('w').slice(-6)}` });
  const v = wf.draftVersionId;
  const keys = ['start'];
  for (let i = 0; i < extra; i++) {
    await api.post(`/v1/workflow-versions/${v}/states`, { key: `s${i}`, name: ['Submitted', 'In review', 'Approved', 'Closed'][i] ?? `State ${i}`, kind: 'normal', position: { x: 300 + i * 260, y: 60 } });
    keys.push(`s${i}`);
  }
  for (let i = 0; i < keys.length - 1; i++) await api.post(`/v1/workflow-versions/${v}/transitions`, { key: `t${i}`, name: `Step ${i + 1}`, fromStateKey: keys[i], toStateKey: keys[i + 1] });
  await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'cancel_any', name: 'Cancel', fromStateKey: 'start', toStateKey: keys[keys.length - 1] });
  await adminSql('update public.transitions set from_state_id = null where version_id = $1 and key = $2', [v, 'cancel_any']);
  return wf;
}

async function open(page: Page, id: string, width: number) {
  await page.setViewportSize({ width, height: width === 820 ? 1180 : 900 });
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${id}`);
  await expect(page.getByTestId('anywhere-node')).toBeVisible();
  await page.waitForTimeout(2_500);
}

test.describe('[builder-ui] canvas fit with an Any state node @core', () => {
  for (const [label, extra] of [['5 states + Any', 4], ['3 states + Any', 2]] as const) {
    test(`${label}: the Any node and its label open inside the pane, and the label is clickable (1440, 1024, 820)`, async ({ page }) => {
      test.setTimeout(180_000);
      const wf = await seedAny(extra);
      await signIn(page, 'alice', 'builder');
      for (const width of [1440, 1024, 820]) {
        await open(page, wf.id, width);
        const pane = (await page.locator('.react-flow__pane').boundingBox())!;
        const any = (await page.getByTestId('anywhere-node').boundingBox())!;
        const edge = page.getByTestId('transition-edge-cancel_any');
        const lab = (await edge.boundingBox())!;
        expect(any.x, `${label} @${width}: Any node x=${Math.round(any.x)}, pane from ${Math.round(pane.x)}`).toBeGreaterThanOrEqual(pane.x - 1);
        expect(any.x + any.width, `${label} @${width}: Any node right edge`).toBeLessThanOrEqual(pane.x + pane.width + 1);
        expect(lab.x, `${label} @${width}: label x=${Math.round(lab.x)}`).toBeGreaterThanOrEqual(pane.x - 1);
        expect(lab.x + lab.width, `${label} @${width}: label right edge`).toBeLessThanOrEqual(pane.x + pane.width + 1);
        await edge.click({ trial: true });
      }
    });
  }

  // Read-only: the room request leaves a refit pending (there is no palette to collapse), so the first pane-size change used to refit. The draft keeps its view on
  // main too (probed); its case is a guard (green on main), so a later change to the fit cannot make a draft refit under the person's hands.
  for (const [mode, gesture] of [['read-only', 'wheel and drag'], ['read-only', 'zoom buttons'], ['read-only', 'minimap pan'], ['draft', 'wheel and drag'], ['draft', 'zoom buttons'], ['draft', 'minimap pan']] as const) {
    test(`${mode}: after ${gesture}, a change of pane size (twice) does not refit`, async ({ page }) => {
      test.setTimeout(180_000);
      const wf = await seedAny(4);
      if (mode === 'read-only') await (await platformAs('alice')).post(`/v1/workflow-versions/${wf.draftVersionId}/publish`, {});
      await signIn(page, 'alice', 'builder');
      await open(page, wf.id, 1440);
      const transform = () => page.locator('.react-flow__viewport').evaluate((el) => getComputedStyle(el).transform);
      const before = await transform();
      const pane = (await page.locator('.react-flow__pane').boundingBox())!;
      if (gesture === 'wheel and drag') {
        await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height - 120);
        await page.mouse.wheel(0, -300);
        await page.waitForTimeout(400);
        await page.mouse.move(pane.x + 200, pane.y + pane.height - 60);
        await page.mouse.down();
        await page.mouse.move(pane.x + 260, pane.y + pane.height - 90, { steps: 6 });
        await page.mouse.up();
      } else if (gesture === 'zoom buttons') {
        await page.locator('.react-flow__controls-zoomin').click();
        await page.locator('.react-flow__controls-zoomin').click();
      } else {
        const mm = (await page.locator('.react-flow__minimap').boundingBox())!;
        await page.mouse.move(mm.x + mm.width * 0.5, mm.y + mm.height * 0.5);
        await page.mouse.down();
        await page.mouse.move(mm.x + mm.width * 0.25, mm.y + mm.height * 0.7, { steps: 6 });
        await page.mouse.up();
      }
      await page.waitForTimeout(600);
      const mine = await transform();
      expect(mine, `${gesture} moved the view`).not.toBe(before);
      for (const width of [1290, 1180]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(2_000);
        expect(await transform(), `${gesture}: pane resized to ${width}: the viewport the person set is kept`).toBe(mine);
      }
    });
  }

  // BLD-B-ANY-NODE-CLOSER-TO-FIRST-COLUMN (M1 look of wb#826): at 820 the Any node and the gap after it took 169px of a 588px pane. The Any node sits closer to the first column.
  test('the Any node sits close to the first column: at most 60 canvas units of clear space before the first state (was 169)', async ({ page }) => {
    test.setTimeout(180_000);
    const wf = await seedAny(4);
    await signIn(page, 'alice', 'builder');
    for (const width of [1440, 1024, 820]) {
      await open(page, wf.id, width);
      const zoom = await page.locator('.react-flow__viewport').evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
      const any = (await page.getByTestId('anywhere-node').boundingBox())!;
      const first = (await page.getByTestId('state-node-start').boundingBox())!;
      const gap = (first.x - (any.x + any.width)) / zoom;
      expect(gap, `@${width}: the clear space between the Any node and the first state (canvas units)`).toBeLessThanOrEqual(60);
      expect(gap, `@${width}: still room for the edge`).toBeGreaterThanOrEqual(30);
      await page.getByTestId('transition-edge-cancel_any').click({ trial: true });
    }
  });
});
