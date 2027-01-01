import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { WORKSPACE } from '../../support/api';

const BUILDER = `${process.env.BUILDER_URL}/w/${WORKSPACE.slug}`;

test.describe('[builder-ui] settings menu @core', () => {
  test('from 1024 settings has a grouped side menu; below it the tab row', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${BUILDER}/settings/workspace`);
    const menu = page.getByTestId('settings-menu');
    await expect(menu).toBeVisible();
    await expect(page.getByTestId('settings-tabs')).toBeHidden();
    for (const group of ['Workspace', 'People', 'Access and security']) await expect(menu.getByRole('heading', { name: group })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Workspace' })).toHaveAttribute('aria-current', 'page');
    await menu.getByRole('link', { name: 'Members' }).click();
    await expect(page).toHaveURL(/\/settings\/members$/);
    await expect(menu.getByRole('link', { name: 'Members' })).toHaveAttribute('aria-current', 'page');
    // one visible "Settings" landmark at a time
    await expect(page.getByRole('navigation', { name: 'Settings' })).toHaveCount(1);
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(menu).toBeHidden();
    await expect(page.getByTestId('settings-tabs').getByRole('link', { name: 'Roles' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Settings' })).toHaveCount(1);
  });

  test('every page of the menu opens at its own address', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${BUILDER}/settings/workspace`);
    const menu = page.getByTestId('settings-menu');
    const links = await menu.getByRole('link').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute('href')));
    // alice is an owner: all twelve pages
    expect(links).toHaveLength(12);
    expect(new Set(links).size).toBe(12);
    for (const href of links) expect(href).toMatch(/\/settings\/[a-z-]+$/);
  });
});
