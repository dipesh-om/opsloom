import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

async function open(page: Page, expectInspector = true) {
  const api = await platformAs('alice');
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_insp'), name: `Insp ${uniqueKey('w').slice(-6)}` });
  await signIn(page, 'alice', 'builder');
  await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}`);
  // below xl (1280) the inspector starts closed
  if (expectInspector && (page.viewportSize()?.width ?? 1280) < 1280) await page.getByTestId('inspector-open').click();
  if (expectInspector) await expect(page.getByTestId('inspector')).toBeVisible();
}
const width = async (page: Page) => (await page.getByTestId('inspector').boundingBox())!.width;

test.describe('[builder-ui] inspector panel @core', () => {
  test('is resizable from the keyboard, expandable, and remembers its width', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    const start = await width(page);
    await page.getByTestId('inspector-resize').focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    expect(await width(page)).toBeGreaterThan(start + 40);
    await page.reload();
    await expect(page.getByTestId('inspector')).toBeVisible();
    await expect.poll(() => width(page)).toBeGreaterThan(start + 40);
    // wider than the default: the button narrows it back, then widens it to the cap
    await page.getByTestId('inspector-expand').click();
    await expect.poll(() => width(page)).toBeLessThan(380);
    await page.getByTestId('inspector-expand').click();
    await expect.poll(() => width(page)).toBeGreaterThan(700);
  });

  test('a transition inspector never scrolls sideways at the default width', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page);
    await page.getByTestId('transition-edge-finish').click();
    await expect(page.getByTestId('transition-inspector')).toBeVisible();
    const over = await page.getByTestId('inspector').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(over).toBeLessThanOrEqual(0);
  });

  test('dragging the handle resizes within the bounds', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page);
    const start = await width(page);
    const h = (await page.getByTestId('inspector-resize').boundingBox())!;
    const y = h.y + h.height / 2;
    await page.mouse.move(h.x + 1, y);
    await page.mouse.down();
    await page.mouse.move(h.x - 99, y, { steps: 6 });
    await page.mouse.up();
    expect(Math.abs((await width(page)) - (start + 100))).toBeLessThan(4);
    // far past the cap: stops at 60% of the window
    const h2 = (await page.getByTestId('inspector-resize').boundingBox())!;
    await page.mouse.move(h2.x + 1, y);
    await page.mouse.down();
    await page.mouse.move(10, y, { steps: 6 });
    await page.mouse.up();
    expect(await width(page)).toBeLessThanOrEqual(Math.round(1280 * 0.6));
    expect(await width(page)).toBeGreaterThan(Math.round(1280 * 0.6) - 4);
    await expect(page.getByTestId('inspector-resize')).toHaveAttribute('aria-valuenow', String(Math.round(1280 * 0.6)));
    // and far the other way: stops at the 320 minimum
    const h3 = (await page.getByTestId('inspector-resize').boundingBox())!;
    await page.mouse.move(h3.x + 1, y);
    await page.mouse.down();
    await page.mouse.move(1270, y, { steps: 6 });
    await page.mouse.up();
    expect(await width(page)).toBe(320);
  });

  test('a stored width that is not a sensible number falls back to the default', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page);
    for (const bad of ['abc', '-5', '0', '99999']) {
      await page.evaluate((v) => localStorage.setItem('wb.inspector-width', v), bad);
      await page.reload();
      await expect(page.getByTestId('inspector')).toBeVisible();
      const w = await width(page);
      expect(w).toBeGreaterThanOrEqual(320);
      expect(w).toBeLessThanOrEqual(Math.round(1280 * 0.6));
    }
  });

  test('below 768 a read-only notice replaces the designer', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 900 });
    await open(page, false);
    await expect(page.getByTestId('designer-notice')).toBeVisible();
    await expect(page.getByTestId('inspector')).toBeHidden();
    await expect(page.getByTestId('inspector-open')).toBeHidden();
  });

  test('at 768 the panel is resizable within 320..60% of the window', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await open(page);
    await expect(page.getByTestId('designer-notice')).toBeHidden();
    const cap = Math.round(768 * 0.6);
    await expect(page.getByTestId('inspector-resize')).toHaveAttribute('aria-valuemax', String(cap));
    await page.getByTestId('inspector-expand').click();
    await expect.poll(() => width(page)).toBe(cap);
  });

  test('wrapped tabs stay inside their list at a narrow width', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await open(page);
    // the canvas edge is under the panel at this width: pick the transition from the outline
    await page.getByTestId('outline-transition-finish').click();
    await expect(page.getByTestId('transition-inspector')).toBeVisible();
    const list = (await page.getByTestId('transition-inspector').getByRole('tablist').boundingBox())!;
    for (const tab of await page.getByTestId('transition-inspector').getByRole('tab').all()) {
      const b = (await tab.boundingBox())!;
      expect(b.y + b.height).toBeLessThanOrEqual(list.y + list.height + 1);
    }
  });

  test('a resize of the window re-clamps the panel', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    await page.getByTestId('inspector-expand').click();
    await expect.poll(() => width(page)).toBeGreaterThan(800);
    await page.setViewportSize({ width: 1100, height: 900 });
    // below 1280 the inspector is an overlay and starts closed
    await page.getByTestId('inspector-open').click();
    await expect.poll(() => width(page)).toBeLessThanOrEqual(660);
  });

  test('below 1280 the inspector is closed over a full-width canvas, opens and closes, and opens on selection', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await open(page);
    await page.getByTestId('inspector-close').click();
    await expect(page.getByTestId('inspector')).toBeHidden();
    const canvas = (await page.locator('.react-flow').boundingBox())!;
    expect(canvas.x + canvas.width).toBeGreaterThan(795); // reaches the window edge
    await page.getByTestId('inspector-open').click();
    await expect(page.getByTestId('inspector')).toBeVisible();
    await expect(page.getByTestId('inspector-open')).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId('inspector-resize').focus();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('inspector')).toBeHidden();
    await expect(page.getByTestId('inspector-open')).toBeFocused();
    await page.getByTestId('inspector-open').click();
    await page.getByTestId('inspector-close').click();
    await page.getByTestId('transition-edge-finish').click();
    await expect(page.getByTestId('transition-inspector')).toBeVisible();
  });

  test('Escape in a dropdown inside the overlay closes only the dropdown', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await open(page);
    // the open overlay can cover the canvas edge at this width: pick the transition from the outline
    await page.getByTestId('outline-transition-finish').click();
    await expect(page.getByTestId('transition-inspector')).toBeVisible();
    const inspector = page.getByTestId('inspector');
    await expect(inspector).toBeVisible();
    await inspector.getByRole('combobox').first().click();
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toBeHidden();
    await expect(inspector).toBeVisible();
    await page.getByTestId('inspector-resize').focus();
    await page.keyboard.press('Escape');
    await expect(inspector).toBeHidden();
  });

  test('from 1280 up the inspector is a side column with no open/close buttons', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page);
    await expect(page.getByTestId('inspector-open')).toBeHidden();
    await expect(page.getByTestId('inspector-close')).toBeHidden();
  });
});
