import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { cell, header } from '../../support/grid';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// ops-screens Part D: the list toolbar (Columns chooser, bulk bar in the toolbar's place, phone card sort).
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const toolbar = (page: Page) => page.getByRole('group', { name: 'Table toolbar' });

async function openGrid(page: Page, fx: EveryTypeTable) {
  await signIn(page, 'alice', 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] list toolbar @full', () => {
  test('the Columns chooser hides a column and the choice survives a reload', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await expect(header(page, 'Amount')).toBeVisible();
    await toolbar(page).getByRole('button', { name: 'Columns' }).click();
    await page.getByRole('checkbox', { name: 'Amount' }).uncheck();
    await page.keyboard.press('Escape');
    await expect(header(page, 'Amount')).toHaveCount(0);
    // the layout is saved after a short pause: reload only once the saved state has it
    const api = await apiAs('alice');
    await expect
      .poll(async () => {
        const st = await api.get<{ columns: { key: string; hidden?: boolean }[] } | null>(`/v1/tables/${fx.itemsId}/user-state`);
        return !!st?.columns.some((c) => c.key === 'amount' && c.hidden);
      })
      .toBe(true);
    await page.reload();
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(header(page, 'Amount')).toHaveCount(0);
  });

  test('the bulk bar takes the toolbar\'s place while rows are selected, and the toolbar comes back as it was', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    const search = page.getByRole('searchbox', { name: 'Search rows' });
    await search.fill('apple');
    await search.press('Enter');
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select row' }).first().click();
    await expect(page.getByTestId('bulk-bar')).toContainText('1 selected');
    await expect(toolbar(page)).toBeHidden();
    // the filter bar below stays
    await expect(page.locator('[data-filter-bar]')).toBeVisible();
    await page.getByTestId('bulk-bar').getByRole('button', { name: 'Clear' }).click();
    await expect(toolbar(page)).toBeVisible();
    await expect(page.getByTestId('bulk-bar')).toHaveCount(0);
    await expect(search).toHaveValue('apple');
  });

  test('the phone card view sorts by one field, and the grid shows the same sort', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(tableUrl(fx.itemsId));
    const cards = page.getByTestId('table-card');
    await expect(cards.first()).toBeVisible();
    await page.getByRole('button', { name: 'Sort' }).click();
    const sheet = page.getByTestId('card-sort-sheet');
    await sheet.getByRole('combobox', { name: 'Sort by' }).click();
    await page.getByRole('option', { name: 'Amount' }).click();
    await sheet.getByRole('button', { name: 'Descending' }).click();
    await page.keyboard.press('Escape');
    // closing the sheet hands focus back to the Sort button, which now names the field
    await expect(page.getByRole('button', { name: 'Sort: Amount, descending' })).toBeFocused();
    // the fixture's highest amount is Apple pie (30)
    await expect(cards.first()).toContainText('Apple pie');
    // the sort lives in the view state: on a wider screen the grid carries it
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(header(page, 'Amount')).toHaveAttribute('aria-sort', 'descending');
  });
});

test.describe('[ops-ui] list toolbar popover cap @core', () => {
  // UI-POPOVER-CAP-OWN-TEST: the plain Popover caps its height at what the screen has left (max-h = --radix-popover-content-available-height), so its content scrolls inside it
  // and nothing runs off the screen. The Columns chooser is a plain Popover with a long list (every column of the table) and no cap of its own that reaches this far.
  test('a plain Popover taller than a short screen scrolls inside itself and stays on the screen (1024x360)', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    const ctx = await browser.newContext({ viewport: { width: 1024, height: 360 } });
    const page = await ctx.newPage();
    try {
      await openGrid(page, fx);
      await toolbar(page).getByRole('button', { name: 'Columns' }).click();
      const pop = page.locator('[data-slot=popover-content]');
      await expect(pop).toBeVisible();
      await pop.evaluate(async (el) => { // let the open animation finish: a box read mid-zoom is scaled
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        for (let a = el.getAnimations({ subtree: true }); a.length; a = el.getAnimations({ subtree: true })) await Promise.all(a.map((x) => x.finished.catch(() => undefined)));
      });
      const m = await pop.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, vh: window.innerHeight, scrolls: el.scrollHeight > el.clientHeight, overflowY: getComputedStyle(el).overflowY };
      });
      expect(m.top, 'the top of the popover is on the screen').toBeGreaterThanOrEqual(0);
      expect(m.bottom, `the bottom of the popover (${m.bottom}) is on the screen (${m.vh}, half a px of rounding allowed)`).toBeLessThanOrEqual(m.vh + 1);
      expect(m.scrolls, 'the content is taller than the popover: it scrolls inside it').toBe(true);
      expect(m.overflowY).toBe('auto');
    } finally {
      await ctx.close();
    }
  });
});
