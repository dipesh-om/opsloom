import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';

// UI-ADMIN-LISTS-TOUCH: on a touch screen the filter controls of the admin lists are as tall as a touch Button (44 px), not the 32 px of a mouse.
const LISTS = ['/workspaces', '/jobs', '/jobs/dlq', '/jobs/outbox', '/audit', '/access-grants', '/db-roles'];

test.describe('[platform-admin] list filters on touch @full', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  for (const path of LISTS) {
    test(`${path}: every filter control is at least 44 px tall`, async ({ page }) => {
      await signIn(page, 'quinn', 'admin');
      await page.goto(path);
      const controls = page.locator('main').locator('input:not([type=hidden]):not([type=checkbox]), [role=combobox]');
      await expect(controls.first()).toBeVisible();
      const short: string[] = [];
      for (const c of await controls.all()) {
        if (!(await c.isVisible())) continue;
        const h = (await c.boundingBox())?.height ?? 0;
        if (h < 43.5) short.push(`${(await c.getAttribute('aria-label')) ?? (await c.getAttribute('id')) ?? (await c.getAttribute('placeholder'))}: ${h}px`);
      }
      expect(short, `controls shorter than 44 px on ${path}`).toEqual([]);
    });
  }
});
