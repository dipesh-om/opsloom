import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';

// UX-DS 1b: a grid that is too narrow hides its low-priority columns, says so, and lets a keyboard user show them.
test.describe('[platform-admin] grid low-priority columns @full', () => {
  test('at 1024 the Workspaces grid hides four columns and a keyboard can show them', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await signIn(page, 'quinn', 'admin');
    await page.goto('/workspaces');
    const headers = page.getByRole('columnheader');
    await expect(headers.first()).toBeVisible();
    const show = page.getByTestId('grid-show-columns');
    await expect(show).toHaveText('Show 4 more');
    await expect(headers).toHaveCount(6);
    await expect(page.getByRole('status').filter({ hasText: 'less important' })).toBeVisible();
    await show.focus();
    await page.keyboard.press('Enter');
    await expect(headers).toHaveCount(10);
    await expect(show).toHaveAttribute('aria-label', 'Hide the 4 extra columns again');
    await expect(show).toHaveText('Hide them');
    await page.keyboard.press('Enter');
    await expect(headers).toHaveCount(6);
  });

  test('at 375 the grid still offers the button and shows a sideways-scroll cue', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await signIn(page, 'quinn', 'admin');
    await page.goto('/workspaces');
    await expect(page.getByTestId('grid-show-columns')).toBeVisible();
    await expect(page.locator('[data-slot="grid-scroll-cue"]')).toBeAttached();
  });
});
