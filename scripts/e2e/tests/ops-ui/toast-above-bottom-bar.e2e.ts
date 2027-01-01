import { expect, test, type Locator } from '@playwright/test';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// UI-TOAST-OVER-BOTTOM-TAB-BAR-PHONE: on a phone a toast must sit above the bottom tab bar (My tasks / Search / Menu), not cover it.
// The toast comes from a failed Start on a record (the request is answered with a long message), so one run also checks that a long toast fits.
const LONG = 'The run could not be started because the workflow is paused for maintenance. '.repeat(3).trim();

test.beforeEach(async () => {
  await requires('engine');
});
test.afterEach(archiveFixtures);

async function overlap(a: Locator, b: Locator) {
  const [x, y] = [await a.boundingBox(), await b.boundingBox()];
  expect(x).not.toBeNull();
  expect(y).not.toBeNull();
  return Math.min(x!.y + x!.height, y!.y + y!.height) - Math.max(x!.y, y!.y);
}

test.describe('[ops-ui] toast above the phone bottom bar @full', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('a long toast stays inside the screen and clear of the tab bar and the record action bar', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await page.route('**/v1/tables/*/rows/*/runs/*', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { code: 'internal', message: LONG } }) : route.fallback()));
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}/r/${fx.rows.apple}`);
    const bar = page.getByRole('navigation', { name: 'Quick navigation' });
    await expect(bar).toBeVisible();
    const actionBar = page.getByTestId('record-action-bar');
    await expect(actionBar).toBeVisible();
    await actionBar.getByRole('button', { name: /^Start/ }).first().click();
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'could not be started' }).and(page.locator('[data-mounted="true"]'));
    await expect(toast).toBeVisible();
    // the toast slides in: judge the box once it has settled
    await expect.poll(() => overlap(toast, bar)).toBeLessThanOrEqual(0);
    // the record's action bar (its main action) sits above the tab bar: the toast must not cover it either
    await expect.poll(() => overlap(toast, page.getByTestId('record-action-bar'))).toBeLessThanOrEqual(0);
    const box = (await toast.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const name of ['My tasks', 'Search', 'Menu']) await expect(bar.getByText(name)).toBeVisible();
  });
});

test.describe('[ops-ui] toast inset after leaving a record @full', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('leaving the record drops the action bar height from the toast offset, and the toast still clears the tab bar', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await page.route('**/v1/tables/*/rows/*/runs/*', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { code: 'internal', message: LONG } }) : route.fallback()));
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}/r/${fx.rows.apple}`);
    const bar = page.getByRole('navigation', { name: 'Quick navigation' });
    await page.getByTestId('record-action-bar').getByRole('button', { name: /^Start/ }).first().click();
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'could not be started' }).and(page.locator('[data-mounted="true"]'));
    await expect(toast).toBeVisible();
    // leave the record: the action bar unmounts and its height is no longer added
    await page.getByRole('link', { name: 'My tasks' }).click();
    await expect(page.getByTestId('record-action-bar')).toHaveCount(0);
    await expect.poll(async () => page.evaluate(() => document.documentElement.style.getPropertyValue('--record-action-bar-h'))).toBe('');
    await expect.poll(() => overlap(toast, bar)).toBeLessThanOrEqual(0);
  });
});
