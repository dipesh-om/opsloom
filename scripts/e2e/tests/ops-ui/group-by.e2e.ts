import { expect, test, type Page } from '@playwright/test';
import type { PutUserTableStateRequest, UserTableState, ViewDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { addBuilderRow, cell, gridRowNames, header, saveViewAs, selectView, toggleRowSelection } from '../../support/grid';
import { grantColumns, grantMemberView, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { nameRe } from '../../support/tenant';

// track-g Task 11: group by one list-kind column, with server counts. Seed stages: Alpha 2 (apple, Apple pie), Beta 1
// (grape), Gamma 1 (cherry), (Empty) 1 (banana).
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const EMPTY_STATE: PutUserTableStateRequest = { filters: [], sort: null, search: null, columns: [], groupBy: null, viewId: null };
const groupHeaders = (page: Page) => page.getByRole('rowheader');
const groupHeader = (page: Page, name: RegExp) => page.getByRole('rowheader', { name });
const searchBox = (page: Page) => page.getByRole('searchbox', { name: 'Search rows' });
const groupByButton = (page: Page) => page.getByRole('button', { name: /^Group by/ });
/** The rows of one group's grid, by the group's title (the whole page's rows are `gridRowNames`). */
const groupRowNames = async (page: Page, title: RegExp) =>
  (await page.getByRole('grid', { name: title }).locator('[role=row][data-row-id] [data-column="name"]').allInnerTexts()).map((n) => n.trim());

async function openTable(page: Page, fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice') {
  await signIn(page, user, 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(groupByButton(page)).toBeVisible();
}

/** Chooses a column (or "None") in the toolbar's Group by menu and waits for it to close. */
async function groupBy(page: Page, label: string) {
  await groupByButton(page).click();
  const menu = page.getByRole('menu');
  await menu.getByRole('menuitemradio', { name: label, exact: true }).click();
  await expect(menu).toBeHidden();
}

const savedState = async (fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice') =>
  (await apiAs(user)).get<UserTableState | null>(`/v1/tables/${fx.itemsId}/user-state`);

test.afterEach(archiveFixtures);

// Helpers shared by the focus tests below (the small @core set at the end and the @full ones inside the group by describe).
const focusInside = (page: Page, title: RegExp) =>
  page.getByRole('grid', { name: title }).evaluate((el) => el.contains(document.activeElement));
const openGroupFilter = async (page: Page, title: RegExp, how: 'mouse' | 'keyboard') => {
  await page.getByRole('grid', { name: title }).focus();
  await page.keyboard.press('ArrowDown'); // the first cell: the tick-box column
  await page.keyboard.press('Home'); // the active cell may already be on a later column (after an Apply): start from the tick box
  await page.keyboard.press('ArrowRight'); // the first data column
  await page.keyboard.press('Alt+ArrowDown');
  const item = page.getByRole('menuitem', { name: 'Filter…' });
  if (how === 'mouse') await item.click();
  else {
    await item.focus();
    await page.keyboard.press('Enter');
  }
  await expect(page.getByRole('dialog', { name: /^Filter / })).toBeVisible();
};

// After Apply, focus is always on something visible with a ring: the active cell of a grid (the cell the grid names in aria-activedescendant).
const activeCell = (page: Page) =>
  page.evaluate(() => {
    const grid = document.activeElement;
    const id = grid?.getAttribute('aria-activedescendant');
    const cell = id ? document.getElementById(id) : null;
    if (!grid || !cell) return null;
    const css = getComputedStyle(cell);
    return { gridName: grid.getAttribute('aria-label') ?? '', text: cell.textContent?.trim() ?? '', ring: css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0 };
  });
/** The ID column's value (the first data column, after the tick box) of the n-th row (1-based) of a group, read from the DOM so no key is pressed. */
const idOfRow = async (page: Page, title: RegExp, n: number) =>
  Number(/(\d+)\s*$/.exec((await page.getByRole('grid', { name: title }).locator('[role=row][data-row-id]').nth(n - 1).locator('[role=gridcell]').nth(1).innerText()).trim())?.[1] ?? NaN); // the ID shows as ITE2-0002: its number
const rangeFilter = async (page: Page, from: number, to: number) => {
  const pop = page.getByRole('dialog', { name: /^Filter / });
  await pop.getByRole('spinbutton', { name: 'ID from' }).fill(String(from));
  await pop.getByRole('spinbutton', { name: 'ID to' }).fill(String(to));
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expect(pop).toBeHidden();
};

// M2 measured this on the FIRST application of a value (the result is not cached yet): the move was made on the OLD counts and nothing was left armed when
// the new ones arrived, so focus ended on the header strip (group emptied) or the body (no rows). CI was green because the earlier Apply tests either applied a value
// whose counts came back at once (the old counts and the new ones read the same moment) or repeated one (cached). Holding the counts back makes the gap visible.
const holdCounts = async (page: Page, ms: number) =>
  page.route('**/group-counts/**', async (route) => {
    await new Promise((r) => setTimeout(r, ms));
    await route.continue();
  });
const allIds = async (page: Page) => {
  const rows = page.locator('[data-group-view] [role=row][data-row-id]');
  const out: { id: number; group: string }[] = [];
  for (const row of await rows.all()) {
    const id = Number(/(\d+)\s*$/.exec((await row.locator('[role=gridcell]').nth(1).innerText()).trim())?.[1]);
    out.push({ id, group: (await row.evaluate((el) => el.closest('[role=grid]')?.getAttribute('aria-label') ?? '')) });
  }
  return out;
};
type Target = { name: string; title: RegExp } | { name: string; title: RegExp; none: true };
const targets: Target[] = [
  { name: 'the FIRST group', title: /Alpha · 2$/ },
  { name: 'a MIDDLE group', title: /Beta · 1$/ },
  { name: 'the LAST group', title: /Gamma · 1$/ },
  { name: 'every group (no rows)', title: /Gamma · 1$/, none: true },
];
const focusAfterApply = async (page: Page, none: boolean) => {
  await page.waitForTimeout(2500); // after any held counts have arrived
  if (none) {
    const on = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const css = getComputedStyle(el);
      return { text: el.textContent?.trim() ?? '', ring: css.boxShadow !== 'none' || (css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0) };
    });
    expect(on, 'focus is on an element, not the body').not.toBeNull();
    expect(on!.text).toBe('No rows');
    expect(on!.ring).toBe(true);
    return;
  }
  const first = (await groupHeaders(page).first().innerText()).replace(/\s+/g, ' ').trim();
  const cellNow = await activeCell(page);
  expect(cellNow, 'focus is on a grid with an active cell (not the header strip, not the body)').not.toBeNull();
  expect(cellNow!.ring).toBe(true);
  expect(cellNow!.gridName.endsWith(first) || first.endsWith(cellNow!.gridName), `focus is in the first remaining group (${first}), not ${cellNow!.gridName}`).toBe(true);
};
const applyEmptying = async (page: Page, t: Target, how: 'mouse' | 'keyboard') => {
  const ids = await allIds(page);
  const mine = ids.filter((i) => t.title.test(i.group)).map((i) => i.id);
  const rest = ids.filter((i) => !t.title.test(i.group)).map((i) => i.id);
  expect(mine.length > 0 && rest.length > 0 && mine.every((m) => Number.isFinite(m))).toBe(true);
  await openGroupFilter(page, t.title, how);
  if ('none' in t) await rangeFilter(page, 2000000000, 2000000001);
  else {
    // a range that keeps some row of another group and none of this group's: above all of its ids if another row is above them, else below
    const hi = Math.max(...mine);
    const lo = Math.min(...mine);
    if (rest.some((r) => r > hi)) await rangeFilter(page, hi + 1, 1000000000);
    else await rangeFilter(page, 0, lo - 1);
  }
};

test.describe('[ops-ui] group by @full', () => {
  test('group by Stage shows counts in the server order and expands a group', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(groupHeader(page, /Alpha · 2/)).toBeVisible();
    await expect.poll(async () => (await groupHeaders(page).allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim())).toEqual([
      'Alpha · 2',
      'Beta · 1',
      'Gamma · 1',
      '(Empty) · 1',
    ]);
    await expect(groupHeader(page, /Alpha · 2/)).toHaveAttribute('aria-expanded', 'true'); // four groups: all start open
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple', 'grape', 'cherry', 'banana']);
    await groupHeader(page, /Alpha · 2/).click();
    await expect(groupHeader(page, /Alpha · 2/)).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => gridRowNames(page)).toEqual(['grape', 'cherry', 'banana']);
    await groupHeader(page, /Beta · 1/).click();
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'banana']);
    await groupHeader(page, /Alpha · 2/).click(); // opening shows only that group's rows again
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple', 'cherry', 'banana']);
    await groupHeader(page, /\(Empty\) · 1/).click();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple', 'cherry']);
    expect(new URL(page.url()).search).not.toContain('group'); // groupBy never travels in the URL
  });

  test('group counts respect active filters', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(groupHeader(page, /Beta · 1/)).toBeVisible();
    await addBuilderRow(page, { column: 'Amount', op: 'is at least', value: '15' }); // Apple pie 30, grape 20, cherry 20
    await page.keyboard.press('Escape');
    await expect(groupHeader(page, /Alpha · 1/)).toBeVisible();
    await expect(groupHeaders(page)).toHaveCount(3); // Alpha 1, Beta 1, Gamma 1: no (Empty) group
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'grape', 'cherry']); // all three groups are open
    expect(await groupRowNames(page, /Alpha/)).toEqual(['Apple pie']); // the filter applies to the group's rows too
  });

  test('a member column groups by name and a link column by title', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Owner');
    await expect(groupHeader(page, nameRe('carol', '', '.* · 2'))).toBeVisible();
    await groupBy(page, 'Vendor');
    await expect(groupHeader(page, /V1 Acme · 2/)).toBeVisible();
    await groupBy(page, 'Done');
    await expect(groupHeaders(page)).toHaveCount(3); // checked 2, not checked 2, (Empty) 1
  });

  test('the menu offers only list-kind columns and None ungroups', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupByButton(page).click();
    const items = await page.getByRole('menuitemradio').allInnerTexts();
    expect(items.map((t) => t.trim())).toEqual(expect.arrayContaining(['None', 'Stage', 'Owner', 'Vendor', 'Done']));
    for (const no of ['Name', 'Notes', 'Tags', 'Amount', 'Due', 'Doc']) expect(items.map((t) => t.trim())).not.toContain(no);
    await page.keyboard.press('Escape');
    await groupBy(page, 'Stage');
    await expect(groupHeaders(page).first()).toBeVisible();
    await groupBy(page, 'None');
    await expect(groupHeaders(page)).toHaveCount(0);
    await expect(cell(page, 'apple', 'name')).toBeVisible();
  });

  test('the grouping is kept in the user state and survives a reload', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(groupHeader(page, /Alpha · 2/)).toBeVisible();
    await expect.poll(async () => (await savedState(fx))?.groupBy).toBe('stage');
    await page.reload();
    await expect(groupHeader(page, /Alpha · 2/)).toBeVisible();
    await expect(groupByButton(page)).toContainText('Stage');
  });

  test('a saved view keeps its grouping and selecting another view changes it', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(groupHeader(page, /Alpha · 2/)).toBeVisible();
    await saveViewAs(page, 'By stage');
    const api = await apiAs('alice');
    await expect.poll(async () => (await api.get<ViewDTO[]>(`/v1/tables/${fx.itemsId}/views`)).find((v) => v.name === 'By stage')?.groupBy).toBe('stage');
    await groupBy(page, 'None');
    await expect(page.getByText('Unsaved')).toBeVisible();
    await selectView(page, 'By stage');
    await expect(groupHeader(page, /Alpha · 2/)).toBeVisible();
  });

  test('a saved grouping on a column the viewer cannot see is pruned, and the menu does not offer it', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    // saved while Stage was still visible to her; the server refuses the save once it is hidden
    await (await apiAs('carol')).put(`/v1/tables/${fx.itemsId}/user-state`, { ...EMPTY_STATE, groupBy: 'stage' });
    await grantColumns(fx, { stage: 'hidden' });
    await signIn(page, 'carol', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible(); // a plain grid, no groups
    await expect(groupHeaders(page)).toHaveCount(0);
    await groupByButton(page).click();
    const items = (await page.getByRole('menuitemradio').allInnerTexts()).map((t) => t.trim());
    expect(items).toContain('Owner');
    expect(items).not.toContain('Stage');
  });

  test('changing a row in an expanded group moves it: headers, counts and rows update without a reload', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect.poll(() => groupRowNames(page, /Alpha/)).toEqual(['Apple pie', 'apple']);
    await expect.poll(() => groupRowNames(page, /Beta/)).toEqual(['grape']);
    await cell(page, 'apple', 'stage').dblclick();
    await page.getByRole('option', { name: 'Beta' }).click();
    await expect(groupHeader(page, /Alpha · 1/)).toBeVisible();
    await expect(groupHeader(page, /Beta · 2/)).toBeVisible();
    await expect.poll(() => groupRowNames(page, /Alpha/)).toEqual(['Apple pie']);
    await expect.poll(async () => (await groupRowNames(page, /Beta/)).sort()).toEqual(['apple', 'grape']);
  });

  test('switching the grouped column with a group expanded starts clean', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(groupHeader(page, /Alpha · 2/)).toHaveAttribute('aria-expanded', 'true');
    await groupHeader(page, /Alpha · 2/).click(); // the person closes Alpha before switching
    await expect(groupHeader(page, /Alpha · 2/)).toHaveAttribute('aria-expanded', 'false');
    await groupBy(page, 'Owner');
    await expect(groupHeader(page, nameRe('carol', '', '.* · 2'))).toBeVisible();
    await expect(groupHeader(page, /Alpha/)).toHaveCount(0);
    await expect(groupHeaders(page).first()).toHaveAttribute('aria-expanded', 'true'); // every Owner group starts open: the closed state did not carry over
    await expect.poll(() => groupRowNames(page, nameRe('carol'))).toEqual(['Apple pie', 'apple']);
  });

  test('search narrows the counts and the rows of a group', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await searchBox(page).fill('banana');
    await expect(groupHeaders(page)).toHaveCount(1);
    await expect(groupHeader(page, /\(Empty\) · 1/)).toBeVisible();
    await expect(groupHeader(page, /\(Empty\) · 1/)).toHaveAttribute('aria-expanded', 'true'); // open from the start, showing banana
    await expect.poll(() => gridRowNames(page)).toEqual(['banana']);
  });

  test('Enter and Space toggle a group header', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const alpha = groupHeader(page, /Alpha · 2/);
    await expect(alpha).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => groupRowNames(page, /Alpha/)).toEqual(['Apple pie', 'apple']);
    await alpha.focus();
    await page.keyboard.press('Enter'); // closes: its two rows leave
    await expect(alpha).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('grid', { name: /Alpha/ })).toHaveCount(0);
    await page.keyboard.press(' '); // opens again
    await expect(alpha).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => groupRowNames(page, /Alpha/)).toEqual(['Apple pie', 'apple']);
  });

  test('a checkbox group and a member group load exactly their own rows', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Done');
    await expect(groupHeaders(page)).toHaveCount(3);
    await expect.poll(async () => (await gridRowNames(page)).sort()).toEqual(['Apple pie', 'apple', 'banana', 'cherry', 'grape'].sort()); // each row once
    await groupBy(page, 'Owner');
    await expect.poll(() => groupRowNames(page, nameRe('carol'))).toEqual(['Apple pie', 'apple']);
  });

  test('the Group by button shows the whole column name', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const label = groupByButton(page).locator('span[title]');
    await expect(label).toHaveText('Group by: Stage');
    expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  test('four groups start open, and a group the person closed stays closed', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(groupHeaders(page)).toHaveCount(4);
    for (const h of await groupHeaders(page).all()) await expect(h).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(async () => (await gridRowNames(page)).length).toBe(5);
    await groupHeader(page, /Beta · 1/).click();
    await expect(groupHeader(page, /Beta · 1/)).toHaveAttribute('aria-expanded', 'false');
    await searchBox(page).fill('grape'); // the counts are fetched again
    await searchBox(page).press('Enter');
    await expect(groupHeaders(page)).toHaveCount(1);
    await expect(groupHeader(page, /Beta · 1/)).toHaveAttribute('aria-expanded', 'false');
  });

  test('groups follow a descending sort on the grouped column, and the server order comes back without it', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await header(page, 'Stage').first().click(); // ascending: the server's order
    await expect(header(page, 'Stage').first()).toHaveAttribute('aria-sort', 'ascending');
    await header(page, 'Stage').first().click();
    await expect(header(page, 'Stage').first()).toHaveAttribute('aria-sort', 'descending');
    await expect(page.getByRole('grid', { name: /Alpha · 2$/ }).getByRole('columnheader', { name: 'Stage', exact: true })).toHaveAttribute('aria-sort', 'descending');
    const texts = async () => (await groupHeaders(page).allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
    await expect.poll(texts).toEqual(['(Empty) · 1', 'Gamma · 1', 'Beta · 1', 'Alpha · 2']);
    await header(page, 'Stage').first().click(); // a third click clears the sort: the server's order
    await expect(header(page, 'Stage').first()).toHaveAttribute('aria-sort', 'none');
    await expect.poll(texts).toEqual(['Alpha · 2', 'Beta · 1', 'Gamma · 1', '(Empty) · 1']);
  });

  test('the row count shows while grouped and follows the search', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(page.locator('[data-row-count]')).toHaveText('5 rows');
    await searchBox(page).fill('apple');
    await searchBox(page).press('Enter');
    await expect(page.locator('[data-row-count]')).toHaveText('2 rows');
    await searchBox(page).fill('');
    await searchBox(page).press('Enter');
    await expect(page.locator('[data-row-count]')).toHaveText('5 rows');
    await groupHeader(page, /Alpha · 2/).click(); // the total is the server's, not the rows loaded: closing a group keeps it
    await expect(groupHeader(page, /Alpha · 2/)).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-row-count]')).toHaveText('5 rows');
  });

  test('rows are selected across groups, and closing a group drops its rows from the selection', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await toggleRowSelection(page, 'apple');
    await toggleRowSelection(page, 'grape');
    await expect(page.getByTestId('bulk-bar')).toContainText('2 selected');
    await groupHeader(page, /Beta · 1/).click(); // closes Beta: grape is no longer on screen
    await expect(page.getByTestId('bulk-bar')).toContainText('1 selected');
    await groupHeader(page, /Beta · 1/).click(); // opening it again must not bring grape back: it left the selection when it closed
    await expect(groupHeader(page, /Beta · 1/)).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => groupRowNames(page, /Beta/)).toEqual(['grape']);
    await expect(page.getByTestId('bulk-bar')).toContainText('1 selected');
  });

  test("the one header's tick box selects every open group's rows, clears them, and shows a partial selection", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await toggleRowSelection(page, 'grape');
    // the one header's tick box (the groups draw none of their own) selects the rows of every open group
    const tick = page.locator('[data-group-view] [data-slot="data-grid"]').first().getByRole('checkbox', { name: 'Select all rows' });
    await expect(tick).toBeChecked({ indeterminate: true }); // one of five: partial
    await tick.check();
    await expect(page.getByTestId('bulk-bar')).toContainText('5 selected');
    await expect(tick).toBeChecked();
    await tick.uncheck();
    await expect(page.getByTestId('bulk-bar')).toHaveCount(0); // all five left the selection
    await expect(tick).not.toBeChecked();
    await toggleRowSelection(page, 'apple');
    await expect(tick).toBeChecked({ indeterminate: true });
  });

  const drawnHeaders = (page: Page, name: string) =>
    page.getByRole('columnheader', { name, exact: true }).evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().height > 4).length);

  test('a grouped list draws one header row, and it drives every group', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await expect(groupHeaders(page)).toHaveCount(4); // all open (OPS-F2)
    await expect.poll(() => drawnHeaders(page, 'Amount')).toBe(1);
    await page.getByRole('group', { name: 'Table toolbar' }).getByRole('button', { name: 'Columns' }).click();
    await page.getByRole('checkbox', { name: 'Amount' }).uncheck();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-column="amount"]')).toHaveCount(0); // gone from every group
  });

  test('scrolling sideways moves the header and every group together, and settles', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 800 }); // the narrowest grid: below it the ops app shows cards
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const grids = page.locator('[data-group-view] [data-slot="data-grid"]');
    await expect(grids).toHaveCount(5); // the header strip and four groups
    await grids.nth(2).evaluate((el) => {
      el.scrollLeft = 200;
    });
    await expect.poll(() => grids.evaluateAll((els) => els.map((el) => el.scrollLeft))).toEqual([200, 200, 200, 200, 200]);
    await page.waitForTimeout(300);
    expect(await grids.evaluateAll((els) => els.map((el) => el.scrollLeft))).toEqual([200, 200, 200, 200, 200]);
  });

  for (const shortcut of ['Alt+ArrowDown', 'Shift+F10']) {
    test(`${shortcut} opens a column menu from a group, on the one header`, async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await openTable(page, fx);
      await groupBy(page, 'Stage');
      const grids = page.locator('[data-group-view] [data-slot="data-grid"]');
      await page.getByRole('grid', { name: /Alpha · 2$/ }).focus();
      await page.keyboard.press('ArrowDown'); // the first cell: the tick-box column, which has no menu
      await page.keyboard.press('ArrowRight'); // the first data column
      await page.keyboard.press(shortcut);
      await expect(page.getByRole('menu')).toBeVisible(); // today's shortcut still works
      await expect(grids.first().locator('[role=columnheader] [aria-expanded="true"]')).toHaveCount(1); // the menu belongs to the one header
      await expect(grids.nth(1).locator('[aria-expanded="true"]')).toHaveCount(0); // and not to the group's hidden header
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toBeHidden();
      await expect(page.getByRole('grid', { name: /Alpha · 2$/ })).toBeFocused(); // focus goes back to the cell's group, not the strip
    });
  }

  // The Filter opened from a group's cell returns focus to THAT group: tried on two groups that are neither the first nor next to the
  // strip, and each time the other groups and the strip must not hold the focus.
  for (const how of ['mouse', 'keyboard'] as const) {
    for (const [name, title] of [['Beta', /Beta · 1$/], ['Gamma', /Gamma · 1$/]] as const) {
      test(`Escape from the Filter opened from ${name}'s cell by ${how} puts focus back on that group`, async ({ page }) => {
        const fx = await makeEveryTypeTable();
        await openTable(page, fx);
        await groupBy(page, 'Stage');
        await openGroupFilter(page, title, how);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog', { name: /^Filter / })).toBeHidden();
        await expect.poll(() => focusInside(page, title)).toBe(true); // the cell's own group...
        for (const other of [/Alpha · 2$/, /Beta · 1$/, /Gamma · 1$/].filter((r) => r.source !== title.source)) expect(await focusInside(page, other)).toBe(false);
        expect(await page.locator('[data-group-view] [data-slot="data-grid"]').first().evaluate((el) => el.contains(document.activeElement))).toBe(false); // ...not the header strip
      });
    }
  }

  test("Apply from a group's Filter puts focus back on a group, not the header strip", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await openGroupFilter(page, /Gamma · 1$/, 'mouse');
    const pop = page.getByRole('dialog', { name: /^Filter / });
    // the first data column (ID) is a number-range filter ("is between" needs both ends): 0 to 1e9 keeps every row, so every group stays and focus has a group to return to
    await pop.getByRole('spinbutton', { name: 'ID from' }).fill('0');
    await pop.getByRole('spinbutton', { name: 'ID to' }).fill('1000000000');
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect(pop).toBeHidden();
    await expect.poll(() => focusInside(page, /Gamma · 1$/)).toBe(true); // the group the Filter was opened from...
    expect(await page.locator('[data-group-view] [data-slot="data-grid"]').first().evaluate((el) => el.contains(document.activeElement))).toBe(false); // ...not the header strip
  });

  test("Apply that empties the group it was opened from (a later group) puts focus on the first remaining group's first cell of that column", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const gamma = await idOfRow(page, /Gamma · 1$/, 1);
    const beta = await idOfRow(page, /Beta · 1$/, 1);
    expect(Number.isFinite(gamma) && Number.isFinite(beta) && gamma !== beta).toBe(true);
    await openGroupFilter(page, /Gamma · 1$/, 'keyboard');
    // keeps Beta's row, drops Gamma's
    await rangeFilter(page, ...(gamma > beta ? ([0, gamma - 1] as const) : ([gamma + 1, 1000000000] as const)));
    await expect(groupHeader(page, /Gamma/)).toHaveCount(0);
    await page.waitForTimeout(2500);
    const first = (await groupHeaders(page).first().innerText()).replace(/\s+/g, ' ').trim();
    const cellNow = await activeCell(page);
    expect(cellNow, 'focus is on a grid with an active cell, not the body').not.toBeNull();
    expect(cellNow!.ring).toBe(true);
    expect(cellNow!.gridName.endsWith(first) || first.endsWith(cellNow!.gridName), `focus is in the first remaining group (${first}), not ${cellNow!.gridName}`).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.closest('[data-group-view]') !== null)).toBe(true);
  });

  test("Apply that drops the active row but keeps the group (a later group) leaves a ringed first cell of that column", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await (await apiAs('alice')).post(`/v1/tables/${fx.itemsId}/rows`, { values: { name: 'cherry two', stage: 'c' } }); // Gamma gets a second row
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const one = await idOfRow(page, /Gamma · 2$/, 1);
    const two = await idOfRow(page, /Gamma · 2$/, 2);
    expect(Number.isFinite(one) && Number.isFinite(two) && one !== two).toBe(true);
    await openGroupFilter(page, /Gamma · 2$/, 'keyboard'); // the active cell is the first row's
    await rangeFilter(page, ...(one < two ? ([one + 1, 1000000000] as const) : ([0, one - 1] as const))); // drops the first row, keeps the other
    await expect(groupHeader(page, /Gamma · 1$/)).toBeVisible();
    await page.waitForTimeout(2500);
    expect(await focusInside(page, /Gamma · 1$/)).toBe(true);
    const cellNow = await activeCell(page);
    expect(cellNow, 'the grid has an active cell').not.toBeNull();
    expect(cellNow!.ring).toBe(true);
    expect(Number(/(\d+)\s*$/.exec(cellNow!.text)?.[1])).toBe(two); // the first (only) remaining row, same column
  });

  test("Apply that drops the active row when it is NOT the first row (a later group) leaves a ringed first cell of that column", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await (await apiAs('alice')).post(`/v1/tables/${fx.itemsId}/rows`, { values: { name: 'cherry two', stage: 'c' } }); // Gamma gets a second row
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const one = await idOfRow(page, /Gamma · 2$/, 1);
    const two = await idOfRow(page, /Gamma · 2$/, 2);
    await page.getByRole('grid', { name: /Gamma · 2$/ }).focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown'); // the SECOND row is active
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Alt+ArrowDown');
    await page.getByRole('menuitem', { name: 'Filter…' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: /^Filter / })).toBeVisible();
    await rangeFilter(page, ...(two < one ? ([two + 1, 1000000000] as const) : ([0, two - 1] as const))); // drops the second row, keeps the first
    await expect(groupHeader(page, /Gamma · 1$/)).toBeVisible();
    await page.waitForTimeout(2500);
    expect(await focusInside(page, /Gamma · 1$/)).toBe(true);
    const cellNow = await activeCell(page);
    expect(cellNow, 'the grid has an active cell').not.toBeNull();
    expect(cellNow!.ring).toBe(true);
    expect(Number(/(\d+)\s*$/.exec(cellNow!.text)?.[1])).toBe(one);
  });

  test('Apply that leaves no rows at all puts focus on the visible "No rows" text, never the body', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await openGroupFilter(page, /Gamma · 1$/, 'keyboard');
    await rangeFilter(page, 2000000000, 2000000001); // no row has an ID there
    await expect(page.getByText('No rows')).toBeVisible();
    await page.waitForTimeout(2500);
    const on = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const css = getComputedStyle(el);
      return { text: el.textContent?.trim() ?? '', ring: css.boxShadow !== 'none' || (css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0) };
    });
    expect(on, 'focus is on an element, not the body').not.toBeNull();
    expect(on!.text).toBe('No rows');
    expect(on!.ring).toBe(true);
  });

  for (const hold of [true, false]) {
    for (const t of targets) {
      for (const how of hold ? (['keyboard'] as const) : (['keyboard', 'mouse'] as const)) {
        if (hold && how === 'keyboard' && (t.name === 'a MIDDLE group' || 'none' in t)) continue; // these two run in the @core set
        test(`FIRST application of a filter that empties ${t.name}${hold ? ' (counts held 700 ms)' : ''} puts focus on a ringed target (${how})`, async ({ page }) => {
          const fx = await makeEveryTypeTable();
          await openTable(page, fx);
          await groupBy(page, 'Stage');
          if (hold) await holdCounts(page, 700);
          await applyEmptying(page, t, how);
          await focusAfterApply(page, 'none' in t);
        });
      }
    }
  }
  for (const t of targets) {
    test(`REPEATED application of a filter that empties ${t.name} puts focus on a ringed target`, async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await openTable(page, fx);
      await groupBy(page, 'Stage');
      await applyEmptying(page, t, 'keyboard');
      await page.waitForTimeout(1500);
      await page.getByRole('button', { name: /^Remove filter/ }).first().click();
      await expect(page.getByRole('button', { name: /^Remove filter/ })).toHaveCount(0);
      await expect(page.getByRole('grid', { name: t.title })).toBeVisible();
      await applyEmptying(page, t, 'keyboard'); // the result is now cached
      await focusAfterApply(page, 'none' in t);
    });
  }

  for (const how of ['mouse'] as const) { // the keyboard case runs in the @core set
    test(`apply, remove the chip, apply the same filter again (cached result), then typing in Search keeps its focus (${how})`, async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await openTable(page, fx);
      await groupBy(page, 'Stage');
      for (const round of [1, 2]) {
        await openGroupFilter(page, /Gamma · 1$/, how);
        await rangeFilter(page, 0, 1000000000); // keeps every row
        if (round === 1) {
          await page.getByRole('button', { name: /^Remove filter/ }).first().click();
          await expect(page.getByRole('button', { name: /^Remove filter/ })).toHaveCount(0);
          await page.waitForTimeout(500);
        }
      }
      // the second result came from the page cache: the focus move is done at once, so it must not wait for a later change and fire on the search
      await searchBox(page).click();
      await page.keyboard.type('servic', { delay: 120 });
      await page.waitForTimeout(1500);
      await expect(searchBox(page)).toBeFocused();
      await expect(searchBox(page)).toHaveValue('servic');
    });
  }

  test("a click elsewhere closes the group's Filter and focus stays where the click put it", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await openGroupFilter(page, /Gamma · 1$/, 'mouse');
    await groupHeader(page, /Beta · 1/).click({ force: true }); // outside the popover: it closes, and the header toggles
    await expect(page.getByRole('dialog', { name: /^Filter / })).toBeHidden();
    await expect(groupHeader(page, /Beta · 1/)).toBeFocused();
  });

  test("a group's hidden header is not a tab stop, and still names its columns and their sort", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const group = page.getByRole('grid', { name: /Alpha · 2$/ });
    const tabStops = await group.locator('[role=columnheader]').evaluateAll((heads) =>
      heads.flatMap((h) => [h, ...h.querySelectorAll<HTMLElement>('button, a, input, [tabindex]')]).filter((el) => (el as HTMLElement).tabIndex >= 0).length,
    );
    expect(tabStops).toBe(0);
    const name = group.getByRole('columnheader', { name: 'Name', exact: true });
    await expect(name).toHaveAttribute('aria-sort', 'none'); // the screen-reader header carries the sort of the one header
    await header(page, 'Name').first().click();
    await expect(name).toHaveAttribute('aria-sort', 'ascending');
  });

  test('the groups keep the strip\'s inner width', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const grids = page.locator('[data-group-view] [data-slot="data-grid"]');
    await expect(grids).toHaveCount(5);
    const widths = await grids.evaluateAll((els) => els.map((el) => el.clientWidth));
    expect(new Set(widths).size).toBe(1); // one width: the header and the cells line up
  });

  test("autosizing a column from the one header fits the groups' cells", async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    const strip = page.locator('[data-group-view] [data-slot="data-grid"]').first();
    const nameHeader = strip.getByRole('columnheader', { name: 'Name', exact: true });
    const widest = () => page.locator('[data-group-view] [data-column="name"] [data-cell-content]').evaluateAll((els) => Math.max(...els.map((el) => (el as HTMLElement).scrollWidth)));
    const fit = (await widest()) + 24; // what the grid's own autosize measures: the widest name in any group, plus the cell padding
    await nameHeader.getByRole('separator', { name: 'Resize Name' }).dblclick();
    // the strip has no rows of its own: it must measure the groups' (alone it would shrink the column to its minimum)
    await expect.poll(async () => Math.round((await nameHeader.boundingBox())!.width)).toBe(fit);
  });

  test('views switch between grouped and plain, and grouping leaves history and selection alone', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await toggleRowSelection(page, 'apple');
    await expect(page.getByTestId('bulk-bar')).toBeVisible();
    await page.getByTestId('bulk-bar').getByRole('button', { name: 'Clear' }).click(); // the bar hides the toolbar's Group by
    const before = await page.evaluate(() => history.length);
    await groupBy(page, 'Stage');
    await expect(groupHeader(page, /Alpha · 2/)).toBeVisible();
    expect(await page.evaluate(() => history.length)).toBe(before); // the URL did not change: no new entry
    await expect(page.getByTestId('bulk-bar')).toHaveCount(0); // the selection belonged to the flat rows
    await saveViewAs(page, 'Grouped');
    await groupBy(page, 'None');
    await saveViewAs(page, 'Plain');
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await selectView(page, 'Grouped');
    await expect(groupHeader(page, /Alpha · 2/)).toBeVisible();
    await selectView(page, 'Plain');
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(groupHeaders(page)).toHaveCount(0);
  });

  test.describe('on a touch screen', () => {
    test.use({ hasTouch: true }); // Chromium reports (pointer: coarse)

    test('the header strip is at least 44px tall', async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await openTable(page, fx);
      await groupBy(page, 'Stage');
      const strip = page.locator('[data-group-view] [data-slot="data-grid"]').first();
      const box = await strip.evaluate((el) => el.parentElement!.parentElement!.getBoundingClientRect().height);
      expect(box).toBeGreaterThanOrEqual(44);
      await expect(strip.getByRole('columnheader', { name: 'Name', exact: true })).toBeVisible();
    });

    test('an open group is tall enough for its 44 px rows (the box used to size to 32 px rows and cut the last one)', async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await openTable(page, fx);
      await groupBy(page, 'Stage');
      await expect(groupHeader(page, /Alpha · 2/)).toHaveAttribute('aria-expanded', 'true');
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      const grid = page.getByRole('grid', { name: /Alpha/ });
      await expect.poll(async () => (await grid.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(2 * 44); // Alpha has 2 rows
      const rows = grid.locator('[role=row][data-row-id]');
      await expect(rows).toHaveCount(2);
      const last = await rows.last().boundingBox();
      const box = await grid.boundingBox();
      expect(last!.y + last!.height).toBeLessThanOrEqual(box!.y + box!.height + 1); // the last row is fully inside the box
    });
  });
});

// The behaviour that reached the Mac twice with CI green: a small @core set so PR CI guards it (each test is one first application of a filter, ~10-20 s).
test.describe('[ops-ui] group by focus @core', () => {
  test('FIRST application (counts held 700 ms) that empties a MIDDLE group puts focus on the first remaining group, ringed (keyboard)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await holdCounts(page, 700);
    await applyEmptying(page, targets[1]!, 'keyboard');
    await focusAfterApply(page, false);
  });

  test('FIRST application (counts held 700 ms) that leaves no rows puts focus on the ringed "No rows" text, not the body (keyboard)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    await holdCounts(page, 700);
    await applyEmptying(page, targets[3]!, 'keyboard');
    await focusAfterApply(page, true);
  });

  test('apply, remove the chip, apply the same filter again (cached result), then typing in Search keeps its focus (keyboard)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    for (const round of [1, 2]) {
      await openGroupFilter(page, /Gamma · 1$/, 'keyboard');
      await rangeFilter(page, 0, 1000000000); // keeps every row
      if (round === 1) {
        await page.getByRole('button', { name: /^Remove filter/ }).first().click();
        await expect(page.getByRole('button', { name: /^Remove filter/ })).toHaveCount(0);
        await page.waitForTimeout(500);
      }
    }
    await searchBox(page).click();
    await page.keyboard.type('servic', { delay: 120 });
    await page.waitForTimeout(1500);
    await expect(searchBox(page)).toBeFocused();
    await expect(searchBox(page)).toHaveValue('servic');
  });

  // OPS-G-STRIP-KEYBOARD-MENU: with every group collapsed there is no cell to open a column menu from, so the strip itself must be usable by keyboard.
  // The focus comes back to the strip, with the cursor on the column the menu was opened for (after Apply and after Escape): it is where the person was.
  test('with every group collapsed, Tab reaches the header strip, Alt+ArrowDown opens a column menu, Filter applies, and focus comes back to the strip with a ring on that column', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openTable(page, fx);
    await groupBy(page, 'Stage');
    for (const h of await groupHeaders(page).all()) await h.click(); // collapse them all
    await expect(page.locator('[data-group-view] [role=row][data-row-id]')).toHaveCount(0);
    await holdCounts(page, 700);
    await searchBox(page).focus();
    const onStrip = () => page.evaluate(() => document.activeElement?.getAttribute('role') === 'grid' && /columns$/.test(document.activeElement.getAttribute('aria-label') ?? ''));
    for (let i = 0; i < 20 && !(await onStrip()); i++) await page.keyboard.press('Tab');
    expect(await onStrip(), 'Tab reaches the header strip').toBe(true);
    // the cursor starts on the first column (ID); a header is marked although the strip has no rows
    const marked = () => page.evaluate(() => { const id = document.activeElement?.getAttribute('aria-activedescendant'); const el = id ? document.getElementById(id) : null; return el ? { column: el.getAttribute('data-col-header'), ring: parseFloat(getComputedStyle(el).outlineWidth) > 0 && getComputedStyle(el).outlineStyle !== 'none' } : null; });
    const first = await marked();
    expect(first?.ring, 'the marked header has a ring').toBe(true);
    await page.keyboard.press('ArrowRight');
    expect((await marked())?.column).not.toBe(first?.column);
    await page.keyboard.press('ArrowLeft');
    expect((await marked())?.column).toBe(first?.column);
    // Escape closes the menu and the focus is back on the strip, cursor unchanged
    await page.keyboard.press('Alt+ArrowDown');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(await onStrip(), 'Escape returns the focus to the strip').toBe(true);
    expect((await marked())?.column).toBe(first?.column);
    await page.keyboard.press('Alt+ArrowDown');
    await expect(page.getByRole('menu')).toBeVisible();
    const item = page.getByRole('menuitem', { name: 'Filter…' });
    await item.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: /^Filter / })).toBeVisible();
    await rangeFilter(page, 0, 1000000000); // keeps every row; the filter key still changes
    await page.waitForTimeout(2500); // after the held counts arrive
    expect(await onStrip(), 'Apply returns the focus to the strip').toBe(true);
    const after = await marked();
    expect(after?.column).toBe(first?.column);
    expect(after?.ring).toBe(true);
  });
});
