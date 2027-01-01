import { expect, test } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { currentTier, tenantFor } from '../../support/tenant';

const WS = tenantFor(currentTier()).slug;

test.describe('[builder-ui] canvas edges are keyboard-usable @core', () => {
  async function seed() {
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_ea'), name: `EdgeA ${uniqueKey('w').slice(-6)}` });
    const v = wf.draftVersionId;
    await api.post(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'In review', kind: 'normal', position: { x: 600, y: 60 } });
    await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'to_review', name: 'Send to review', fromStateKey: 'start', toStateKey: 'review' });
    return wf;
  }

  test('an edge is named by what it connects, shows focus, and is panned into view when focused off canvas', async ({ page }) => {
    test.setTimeout(120_000);
    const wf = await seed();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    const edge = page.locator('.react-flow__edge[aria-label^="Send to review"]');
    await expect(edge).toHaveCount(1);
    const label = (await edge.getAttribute('aria-label'))!;
    expect(label).toMatch(/^Send to review: from .+ to In review$/);
    expect(label).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    // pan the canvas far away, then focus the edge from the keyboard side
    const pane = (await page.locator('.react-flow__pane').boundingBox())!;
    await page.mouse.move(pane.x + 300, pane.y + 300);
    await page.mouse.down();
    await page.mouse.move(pane.x + 300 + 2500, pane.y + 300 + 1500, { steps: 6 });
    await page.mouse.up();
    const inView = async () => {
      const b = (await edge.locator('path').first().boundingBox())!;
      return b.x + b.width > pane.x && b.x < pane.x + pane.width && b.y + b.height > pane.y && b.y < pane.y + pane.height;
    };
    expect(await inView(), 'the edge is off the canvas before it is focused').toBe(false);
    // the keyboard was the last input, so a programmatic focus matches :focus-visible, as a Tab stop does
    await page.keyboard.press('Shift');
    await edge.focus();
    await expect.poll(inView).toBe(true);
    // a visible mark: the edge's line is drawn thicker than at rest
    const path = edge.locator('path.react-flow__edge-path').first();
    const width = await path.evaluate((p) => getComputedStyle(p).strokeWidth);
    expect(parseFloat(width)).toBeGreaterThan(3);
    // and a colour that is not the edge's own grey: the app's primary colour (the one a selected edge uses), resolved by the browser
    const colours = await path.evaluate((p) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--primary)';
      document.body.append(probe);
      const primary = getComputedStyle(probe).color;
      probe.remove();
      return { stroke: getComputedStyle(p).stroke, primary };
    });
    expect(colours.stroke, 'the focused edge is drawn in the primary colour').toBe(colours.primary);
  });

  test('a mouse click on an edge shows no focus ring; a Tab stop does', async ({ page }) => {
    test.setTimeout(120_000);
    const wf = await seed();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
    const edge = page.locator('.react-flow__edge[aria-label^="Send to review"]');
    await expect(edge).toHaveCount(1);
    const path = edge.locator('path.react-flow__edge-path').first();
    const width = async () => parseFloat(await path.evaluate((p) => getComputedStyle(p).strokeWidth));
    // a point on the line that is the line itself, not a label or a state box on top of it
    const at = await path.evaluate((p: SVGPathElement) => {
      const m = p.getScreenCTM()!;
      const g = p.closest('.react-flow__edge')!;
      for (let f = 0.1; f < 0.95; f += 0.05) {
        const pt = p.getPointAtLength(p.getTotalLength() * f);
        const x = pt.x * m.a + pt.y * m.c + m.e;
        const y = pt.x * m.b + pt.y * m.d + m.f;
        if (g.contains(document.elementFromPoint(x, y))) return { x, y };
      }
      throw new Error('no free point on the edge');
    });
    // pressed, not released: the click's release selects the edge and the inspector takes focus
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await expect(edge).toBeFocused();
    expect(await width(), 'clicked with the mouse: no thick focus line').toBeLessThanOrEqual(3);
    await page.mouse.up();
    await page.locator('.react-flow__pane').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Tab');
    for (let i = 0; i < 40 && !(await edge.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab');
    await expect(edge).toBeFocused();
    expect(await width(), 'reached by Tab: the thick focus line').toBeGreaterThan(3);
  });
});
