import { expect, test, type Page } from '@playwright/test';
import { decodeFilters, encodeFilters, type FilterClause } from '@wb/types';
import { WORKSPACE } from '../../support/api';
import { memberLabel, userIdFor } from '../../support/tenant';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { addBuilderRow, applyCheckboxFilter, applyListFilter, builderRow, cell, chip, closeBuilder, gridRowNames, openBuilder } from '../../support/grid';
import { grantColumns, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// track-g Task 8: the chips bar, the header popover and the generic builder all edit ONE AND-ed filter list.
// Default order is newest first: cherry, Apple pie, banana, grape, apple.
const ALL = ['cherry', 'Apple pie', 'banana', 'grape', 'apple'];
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const filtersInUrl = (page: Page) => decodeFilters(new URL(page.url()).searchParams.get('f')!);

async function openGrid(page: Page, fx: EveryTypeTable) {
  await signIn(page, 'alice', 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] chips and generic builder share one filter list @full', () => {
  test('stacked AND: two filters give two chips and the intersection', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await applyCheckboxFilter(page, 'Done', 'is_true');
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect(chip(page, 'Done is checked')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Active filters' })).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
  });

  test('a filter added in the builder appears as a chip; editing the chip updates the builder', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await addBuilderRow(page, { column: 'Amount', op: 'is greater than', value: '15' });
    await expect(chip(page, 'Amount is greater than 15')).toBeVisible();
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'amount', op: 'gt', value: 15 }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'Apple pie', 'grape']);
    await closeBuilder(page);

    await chip(page, 'Amount is greater than 15').getByRole('button').first().click();
    const pop = page.getByRole('dialog', { name: 'Filter Amount' });
    await expect(pop).toBeVisible();
    await page.waitForTimeout(1000); // the popover stays open
    await expect(pop).toBeVisible();
    await pop.getByLabel('Amount value').fill('25');
    await pop.getByRole('button', { name: 'Apply' }).click();
    await expect(pop).toBeHidden();
    await expect(chip(page, 'Amount is greater than 25')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie']);

    await openBuilder(page);
    await expect(builderRow(page, 0).getByRole('spinbutton')).toHaveValue('25');
  });

  test('an edit in the builder while it is open shows in the chip and the grid', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await addBuilderRow(page, { column: 'Amount', op: 'is greater than', value: '15' });
    await expect(chip(page, 'Amount is greater than 15')).toBeVisible();
    await builderRow(page, 0).getByRole('spinbutton').fill('25');
    await expect(chip(page, 'Amount is greater than 25')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie']);
  });

  test('two clauses on the same column (a range) both apply', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await addBuilderRow(page, { column: 'Amount', op: 'is at least', value: '10' });
    await addBuilderRow(page, { column: 'Amount', op: 'is less than', value: '30' });
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);
    await expect.poll(() => filtersInUrl(page)).toEqual([
      { column: 'amount', op: 'gte', value: 10 },
      { column: 'amount', op: 'lt', value: 30 },
    ]);
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'grape', 'apple']);
  });

  test('removing a chip and Clear all update the grid and the builder', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await addBuilderRow(page, { column: 'Amount', op: 'is greater than', value: '25' });
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie']);
    await closeBuilder(page);
    await page.getByRole('button', { name: /^Remove filter Amount/ }).click();
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    let builder = await openBuilder(page);
    await expect(builder.getByTestId('builder-row')).toHaveCount(1);
    await closeBuilder(page);
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'Active filters' })).toHaveCount(0);
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
    builder = await openBuilder(page);
    await expect(builder.getByText('No filters')).toBeVisible();
  });

  test('builder offers only ops valid for the column type', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await addBuilderRow(page, { column: 'Vendor' });
    const ops = builderRow(page, 0).getByLabel(/operator$/).locator('option');
    await expect(ops).toHaveText(['is any of', 'is none of', 'is empty', 'is not empty']);
    // and a row that has no value yet is not sent
    expect(new URL(page.url()).searchParams.get('f')).toBeNull();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
  });

  test('list values in the builder become chips with names, also after a reload', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await addBuilderRow(page, { column: 'Vendor', pick: ['V1 Acme'] });
    await addBuilderRow(page, { column: 'Owner', pick: [memberLabel('carol')] });
    await expect(chip(page, 'Vendor is any of V1 Acme')).toBeVisible();
    await expect(chip(page, `Owner is any of ${memberLabel('carol')}`)).toBeVisible();
    await expect.poll(() => filtersInUrl(page)).toEqual([
      { column: 'vendor', op: 'in', value: [fx.vendorRows.V1] },
      { column: 'owner', op: 'in', value: [userIdFor('carol')] },
    ]);
    await page.reload();
    await expect(chip(page, 'Vendor is any of V1 Acme')).toBeVisible();
    await expect(chip(page, `Owner is any of ${memberLabel('carol')}`)).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
  });

  test('the datetime "is on" range reads as a day in its chip', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await addBuilderRow(page, { column: 'At', op: 'is on', value: '2026-09-27' });
    await expect(chip(page, 'At is on 2026-09-27')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['grape', 'apple']);
  });

  test('browser Back removes the last chip and Forward restores it', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await applyCheckboxFilter(page, 'Done', 'is_true');
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await page.goBack();
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await page.goBack();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
    await page.goForward();
    await page.goForward();
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
  });

  test('the builder button is named by its visible text and Clear all is not a list item', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await expect(page.getByRole('button', { name: 'Filters (1)', exact: true })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Active filters' }).getByRole('button', { name: 'Clear all' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Clear all' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Active filters' }).getByTestId('filter-chip')).toHaveCount(1);
  });

  test('removing a chip with the cross keeps the keyboard where it was; also while the builder is open', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await applyCheckboxFilter(page, 'Done', 'is_true');
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);
    await page.getByRole('button', { name: /^Remove filter Stage/ }).click();
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await expect(chip(page, 'Done is checked').getByRole('button').first()).toBeFocused();
    await page.getByRole('button', { name: /^Remove filter Done/ }).click();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeFocused();
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);

    // with the builder open: the chip is removed once and the builder shows the shorter list
    await addBuilderRow(page, { column: 'Amount', op: 'is greater than', value: '15' });
    await addBuilderRow(page, { column: 'Amount', op: 'is less than', value: '25' });
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);
    await page.getByRole('button', { name: /^Remove filter Amount is greater/ }).click();
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await expect(chip(page, 'Amount is less than 25')).toBeVisible();
    await expect.poll(() => filtersInUrl(page)).toEqual([{ column: 'amount', op: 'lt', value: 25 }]);
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'grape', 'apple']);
    // the click on the chip is outside the popover, so the builder dismisses; wait for it to be gone (it animates out and
    // still reads as visible for a moment, which made openBuilder skip its click) before opening it again
    await expect(page.getByRole('dialog', { name: 'Filters', exact: true })).toBeHidden();
    const builder = await openBuilder(page);
    await expect(builder.getByTestId('builder-row')).toHaveCount(1);
  });

  test('[access] a clause on a column the viewer cannot see is dropped on open and never sent to facets or the builder', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', notes: 'hidden' });
    await signIn(page, 'carol', 'ops');
    const facetFilters: string[] = [];
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname.includes('/facets/')) facetFilters.push(u.searchParams.get('filters') ?? '');
    });
    const hidden: FilterClause = { column: 'notes', op: 'is_empty' };
    const stage: FilterClause = { column: 'stage', op: 'in', value: ['a'] };
    await page.goto(`${tableUrl(fx.itemsId)}?f=${encodeURIComponent(encodeFilters([hidden, stage]))}`);
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Filters (1)', exact: true })).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await addBuilderRow(page, { column: 'Amount', op: 'is greater than', value: '15' });
    await expect(chip(page, 'Amount is greater than 15')).toBeVisible();
    await expect.poll(async () => (await filtersInUrl(page)).length).toBe(2);
    expect((await filtersInUrl(page)).map((c) => c.column)).not.toContain('notes');
    expect(facetFilters.length).toBeGreaterThan(0);
    for (const f of facetFilters) if (f) expect(decodeFilters(f).map((c) => c.column)).not.toContain('notes');
  });

  test('the 50-clause cap stops the builder at 50 conditions', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'carol', 'ops');
    const visible: FilterClause[] = Array.from({ length: 50 }, (_, i) => ({ column: 'amount', op: 'gte', value: i }));
    await page.goto(`${tableUrl(fx.itemsId)}?f=${encodeURIComponent(encodeFilters(visible))}`);
    await expect(page.getByTestId('filter-chip')).toHaveCount(50);
    await expect(page.getByRole('button', { name: 'Filters (50)', exact: true })).toBeVisible();
    const builder = await openBuilder(page);
    await expect(builder.getByTestId('builder-row')).toHaveCount(50);
    await expect(builder.getByRole('button', { name: 'Add filter' })).toBeDisabled();
    await expect(builder.getByText(/At most 50 conditions/)).toBeVisible();
    await builderRow(page, 0).getByRole('button', { name: /^Remove condition/ }).click();
    await expect(builder.getByRole('button', { name: 'Add filter' })).toBeEnabled();
    await expect.poll(async () => (await filtersInUrl(page)).length).toBe(49);
  });

  test('typing in an open builder adds one history entry, not one per commit', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    const length = () => page.evaluate(() => window.history.length);
    const before = await length();
    await addBuilderRow(page, { column: 'Amount', op: 'is greater than', value: '15' });
    await expect(chip(page, 'Amount is greater than 15')).toBeVisible();
    const after1 = await length();
    expect(after1).toBe(before + 1); // the first change pushed an entry
    await builderRow(page, 0).locator('input').first().fill('25');
    await expect(chip(page, 'Amount is greater than 25')).toBeVisible();
    await builderRow(page, 0).locator('input').first().fill('30');
    await expect(chip(page, 'Amount is greater than 30')).toBeVisible();
    expect(await length()).toBe(after1);
  });
});
