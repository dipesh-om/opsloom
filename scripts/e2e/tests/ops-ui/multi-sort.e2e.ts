import { expect, test, type Page, type Response } from '@playwright/test';
import type { ListRowsResult, ViewDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { cell, gridRowNames, header, loadedRowCount, saveViewAs, scrollGridToBottom, selectView } from '../../support/grid';
import { grantMemberView, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// track-an Task 16, spec 2026-10-03-analytics-reporting-design §12.6 scenario 1: multi-sort in the ops grid.
// Fixture rows (name: amount, price): apple 10 9.99 · grape 20 10 · banana – – · Apple pie 30 10.01 · cherry 20 10.
// grape and cherry tie on amount and price, so only a third key (name) orders them.
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const sortParam = (page: Page) => new URL(page.url()).searchParams.get('s');
const SORT_LIMIT_HINT = 'Sort by up to 3 columns. Remove one to add another.';

const sortButton = (page: Page, label: string) => header(page, label).locator(`button[data-slot="sort-button"]`);
const click = (page: Page, label: string) => sortButton(page, label).click();
const shiftClick = (page: Page, label: string) => sortButton(page, label).click({ modifiers: ['Shift'] });

async function openGrid(page: Page, fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice', url = tableUrl(fx.itemsId)) {
  await signIn(page, user, 'ops');
  await page.goto(url);
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

/** Asserts the headers' aria-sort and the priority numbers shown next to the arrows (only with 2+ keys). */
async function expectSortHeaders(page: Page, keys: [label: string, dir: 'ascending' | 'descending'][]) {
  for (const [i, [label, dir]] of keys.entries()) {
    await expect(header(page, label)).toHaveAttribute('aria-sort', dir);
    if (keys.length > 1) await expect(sortButton(page, label)).toContainText(String(i + 1));
  }
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] multi-sort @full', () => {
  test('shift-click adds keys up to 3 in order, a 4th is refused with a hint; the URL carries the list, a reload and another session restore it', async ({ page, browser }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    await openGrid(page, fx);

    await click(page, 'Amount');
    await expect.poll(() => sortParam(page)).toBe('amount:asc');
    await shiftClick(page, 'Price'); // asc
    await shiftClick(page, 'Price'); // asc -> desc, keeps its place as key 2
    await expect.poll(() => sortParam(page)).toBe('amount:asc,price:desc');
    await expect.poll(async () => (await gridRowNames(page))[0]).toBe('apple');

    // the third key decides the grape/cherry tie, both ways
    await shiftClick(page, 'Name');
    await expect.poll(() => sortParam(page)).toBe('amount:asc,price:desc,name:asc');
    await expect.poll(() => gridRowNames(page)).toEqual(['apple', 'cherry', 'grape', 'Apple pie', 'banana']);
    await shiftClick(page, 'Name');
    await expect.poll(() => sortParam(page)).toBe('amount:asc,price:desc,name:desc');
    const expected = ['apple', 'grape', 'cherry', 'Apple pie', 'banana'];
    await expect.poll(() => gridRowNames(page)).toEqual(expected);
    const keys: [string, 'ascending' | 'descending'][] = [['Amount', 'ascending'], ['Price', 'descending'], ['Name', 'descending']];
    await expectSortHeaders(page, keys);

    // a 4th key is ignored with the hint; nothing else changes
    await shiftClick(page, 'Due');
    await expect(page.getByRole('status').filter({ hasText: SORT_LIMIT_HINT })).toBeVisible();
    expect(sortParam(page)).toBe('amount:asc,price:desc,name:desc');
    await expect(header(page, 'Due')).toHaveAttribute('aria-sort', 'none');
    await expect.poll(() => gridRowNames(page)).toEqual(expected);

    // a reload restores the list from the URL
    await page.reload();
    await expect.poll(() => gridRowNames(page)).toEqual(expected);
    await expectSortHeaders(page, keys);

    // a copied link opens with the same sort in a new session (another user, so no saved user state helps)
    const link = page.url();
    const ctx = await browser.newContext();
    const carolPage = await ctx.newPage();
    await openGrid(carolPage, fx, 'carol', link);
    await expect.poll(() => gridRowNames(carolPage)).toEqual(expected);
    await expectSortHeaders(carolPage, keys);
    expect(sortParam(carolPage)).toBe('amount:asc,price:desc,name:desc');
    await ctx.close();
  });

  test('paging a tie-heavy two-key sort across page boundaries has no duplicates and no gaps', async ({ page }) => {
    test.setTimeout(240_000); // seeding 250 rows through the API takes a while
    const fx = await makeEveryTypeTable();
    // 250 rows whose amount is 0-4: every page boundary (100, 200) falls inside a run of equal amounts
    const api = await apiAs('alice');
    const seeded: { name: string; amount: number }[] = Array.from({ length: 250 }, (_, i) => ({ name: `tie-${String(i + 1).padStart(4, '0')}`, amount: (i + 1) % 5 }));
    for (let i = 0; i < seeded.length; i += 10) {
      await Promise.all(seeded.slice(i, i + 10).map((values) => api.post(`/v1/tables/${fx.itemsId}/rows`, { values })));
    }

    // every rows page the grid fetches for the sort under test, by the cursor it was asked with ('' = first page)
    const SORT = 'amount:desc,name:asc';
    const pages = new Map<string, ListRowsResult>();
    const onResponse = async (r: Response) => {
      const url = new URL(r.url());
      if (r.request().method() !== 'GET' || !url.pathname.endsWith(`/v1/tables/${fx.itemsId}/rows`) || !r.ok()) return;
      if (url.searchParams.get('sort') !== SORT) return;
      pages.set(url.searchParams.get('after') ?? '', (await r.json()) as ListRowsResult);
    };
    page.on('response', onResponse);

    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'tie-0250', 'name')).toBeVisible(); // newest first: the fixture rows are past page 1
    await click(page, 'Amount');
    await click(page, 'Amount'); // desc
    await shiftClick(page, 'Name');
    await expect.poll(() => sortParam(page)).toBe(SORT);
    await expect(page.getByRole('grid')).toHaveAttribute('aria-rowcount', '256'); // 255 rows + header
    await expect
      .poll(async () => {
        await scrollGridToBottom(page);
        return loadedRowCount(page);
      }, { timeout: 60_000 })
      .toBe(255);

    // follow the cursors the page used, first page to last
    const names: string[] = [];
    let after = '';
    for (let n = 0; n < 10; n++) {
      const p = pages.get(after);
      expect(p, `page after cursor "${after}" was fetched`).toBeTruthy();
      names.push(...p!.rows.map((r) => String(r.values.name)));
      if (!p!.nextCursor) break;
      after = p!.nextCursor;
    }
    page.off('response', onResponse);
    expect(pages.size).toBeGreaterThanOrEqual(3);

    const all = [
      { name: 'apple', amount: 10 },
      { name: 'grape', amount: 20 },
      { name: 'Apple pie', amount: 30 },
      { name: 'cherry', amount: 20 },
      ...seeded,
    ];
    expect(names).toHaveLength(255);
    expect(new Set(names).size).toBe(255); // no duplicates
    expect([...names].sort()).toEqual([...all.map((r) => r.name), 'banana'].sort()); // no gaps
    // amount desc, then name asc (banana's empty amount is left out: the nulls position is not what this checks)
    const expected = [...all].sort((a, b) => b.amount - a.amount || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((r) => r.name);
    expect(names.filter((n) => n !== 'banana')).toEqual(expected);
  });

  test('a saved view keeps its sort list and choosing it restores the order', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await click(page, 'Amount');
    await shiftClick(page, 'Price');
    await shiftClick(page, 'Price');
    await shiftClick(page, 'Name');
    await shiftClick(page, 'Name');
    const expected = ['apple', 'grape', 'cherry', 'Apple pie', 'banana'];
    await expect.poll(() => gridRowNames(page)).toEqual(expected);
    await saveViewAs(page, 'Amount, price, name');
    const api = await apiAs('alice');
    await expect
      .poll(async () => (await api.get<ViewDTO[]>(`/v1/tables/${fx.itemsId}/views`)).find((v) => v.name === 'Amount, price, name')?.sorts)
      .toEqual([
        { column: 'amount', dir: 'asc' },
        { column: 'price', dir: 'desc' },
        { column: 'name', dir: 'desc' },
      ]);

    // a plain click on the last key cycles it off and replaces the whole list: no sort left
    await click(page, 'Name');
    await expect.poll(() => sortParam(page)).toBeNull();
    await expect(page.getByText('Unsaved')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'Apple pie', 'banana', 'grape', 'apple']); // newest first

    await selectView(page, 'Amount, price, name');
    await expect.poll(() => sortParam(page)).toBe('amount:asc,price:desc,name:desc');
    await expect.poll(() => gridRowNames(page)).toEqual(expected);
    await expectSortHeaders(page, [['Amount', 'ascending'], ['Price', 'descending'], ['Name', 'descending']]);
    await expect(page.getByText('Unsaved')).toHaveCount(0);
  });
});
