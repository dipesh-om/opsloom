import { expect, type Locator, type Page } from '@playwright/test';

// The page header's actions (PageHeader `actionItems`) sit in the bar on a wide header and in its "More" menu on a narrow one.
// These helpers act on an action whichever place it is in, so a spec can run at 1440 / 1024 / 375.

/** Waits until the actions have been measured, i.e. the page has hydrated and collapsed whatever does not fit (the server's bar holds everything and its buttons do nothing yet). */
async function measured(page: Page): Promise<void> {
  await expect(page.locator('[data-slot=page-header-actions][data-measured=true]')).toBeVisible();
}

function parts(page: Page, name: string): { header: Locator; bar: Locator; more: Locator } {
  const header = page.locator('[data-slot=page-header]');
  const bar = header.getByRole('button', { name, exact: true }).or(header.getByRole('link', { name, exact: true }));
  return { header, bar, more: header.getByTestId('toolbar-more') };
}

/** Clicks the header action called `name`, from the bar if it is there, else from the More menu. */
export async function clickHeaderAction(page: Page, name: string): Promise<void> {
  const { bar, more } = parts(page, name);
  await measured(page);
  if ((await bar.count()) > 0) {
    await bar.first().click();
    return;
  }
  await more.click();
  await page.getByRole('menuitem', { name, exact: true }).click();
  await expect(page.getByRole('menu')).toHaveCount(0); // closed, so the next header click does not land on its closing animation
}

/**
 * Asserts the header action `name` is enabled when it is in the bar. A collapsed action is not opened just to look (a modal menu
 * swallows pointer events and Escape would clear a canvas selection): the click that follows proves a menu entry works.
 */
export async function expectHeaderActionEnabled(page: Page, name: string): Promise<void> {
  const { bar } = parts(page, name);
  await measured(page);
  if ((await bar.count()) > 0) await expect(bar.first()).toBeEnabled();
}
