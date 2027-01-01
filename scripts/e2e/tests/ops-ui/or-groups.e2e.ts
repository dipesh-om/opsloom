import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { decodeFilters, type FilterItem, type ViewDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { addBuilderRow, cell, chip, closeBuilder, gridRowNames, openBuilder, saveViewAs, selectView } from '../../support/grid';
import { grantColumns, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// track-an Task 16, spec 2026-10-03-analytics-reporting-design §12.6 scenario 2: an OR-group, a shared view, another
// role, and a CSV equal to the page.
// Fixture rows (name: stage, amount, vendor): apple Alpha 10 V1 · grape Beta 20 V2 · banana – – – · Apple pie Alpha 30 V1 ·
// cherry Gamma 20 V3. Default order is newest first: cherry, Apple pie, banana, grape, apple.
// (Stage is Gamma OR Amount > 15) AND Vendor is V1 or V3  ->  cherry, Apple pie (grape matches the group, not the vendor).
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const GROUP_CHIP = 'Stage is any of Gamma or Amount is greater than 15';
const VENDOR_CHIP = 'Vendor is any of V1 Acme, V3 Gamma';

const filtersOf = (fx: EveryTypeTable): FilterItem[] => [
  { any: [{ column: 'stage', op: 'in', value: ['c'] }, { column: 'amount', op: 'gt', value: 15 }] },
  { column: 'vendor', op: 'in', value: [fx.vendorRows.V1, fx.vendorRows.V3] },
];

/** What carol's `member` role may do on the fixture's module. */
async function setMemberActions(fx: Pick<EveryTypeTable, 'moduleId'>, actions: string[]) {
  await (await apiAs('alice')).put(`/v1/modules/${fx.moduleId}/access/member`, { actions, scopes: {} });
}

async function openGrid(page: Page, fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice') {
  await signIn(page, user, 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

/** Minimal RFC 4180 parse (quoted fields, doubled quotes, CRLF). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') row.push(field), (field = '');
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += ch;
  }
  if (field !== '' || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => r.some((f) => f !== ''));
}

/** Clicks "Export CSV" and returns the header and the Name column of the downloaded file, top to bottom. */
async function exportCsv(page: Page): Promise<{ header: string[]; names: string[] }> {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  const [header = [], ...body] = parseCsv((await readFile(await download.path())).toString().replace(/^﻿/, ''));
  const at = header.indexOf('Name');
  expect(at, `CSV header: ${header.join(',')}`).toBeGreaterThan(-1);
  return { header, names: body.map((r) => r[at]!) };
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] OR groups @full', () => {
  test('an OR group built in the builder shows one chip, saves as a shared view another role opens, and its CSV equals the page', async ({ page, browser }) => {
    const fx = await makeEveryTypeTable();
    await setMemberActions(fx, ['view', 'export']);
    await openGrid(page, fx);

    const builder = await openBuilder(page);
    await builder.getByRole('button', { name: 'Add OR group' }).click();
    const group = builder.getByRole('listitem', { name: 'OR group 1' });
    await expect(group).toBeVisible();
    // the starter members are incomplete, so nothing is applied yet
    await expect(group.getByText('Not applied yet: complete every condition')).toBeVisible();
    const member = (n: number) => group.getByTestId('builder-row').nth(n);
    await group.getByLabel('Group 1 condition 1 column').selectOption({ label: 'Stage' });
    await member(0).getByRole('checkbox', { name: /Gamma/ }).check();
    await group.getByLabel('Group 1 condition 2 column').selectOption({ label: 'Amount' });
    await group.getByLabel('Group 1 condition 2 operator').selectOption({ label: 'is greater than' });
    await member(1).locator('input').first().fill('15');
    await expect(group.getByText('Not applied yet: complete every condition')).toHaveCount(0);
    await addBuilderRow(page, { column: 'Vendor', pick: ['V1 Acme', 'V3 Gamma'] }); // the card and this row are AND-ed
    await closeBuilder(page);

    // one chip for the whole group, one for the vendor clause
    await expect(chip(page, GROUP_CHIP)).toHaveCount(1);
    await expect(page.locator('[data-chip-kind=group]')).toContainText(GROUP_CHIP);
    await expect(chip(page, VENDOR_CHIP)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Filters (2)' })).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'Apple pie']);
    expect(decodeFilters(new URL(page.url()).searchParams.get('f') ?? '[]')).toEqual(filtersOf(fx));

    // the chip opens its card
    // (its accessible name currently reads the raw option value, "Stage is any of c …"; reported, not asserted here)
    await chip(page, GROUP_CHIP).getByRole('button').first().click();
    await expect(page.getByText('Any of these match')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Any of these match')).toBeHidden();

    // the page's CSV for the author
    expect((await exportCsv(page)).names).toEqual(['cherry', 'Apple pie']);

    await saveViewAs(page, 'Gamma or over 15', { scope: 'shared' });
    const alice = await apiAs('alice');
    await expect
      .poll(async () => (await alice.get<ViewDTO[]>(`/v1/tables/${fx.itemsId}/views`)).find((v) => v.name === 'Gamma or over 15')?.filters)
      .toEqual(filtersOf(fx));

    // another role (carol, member) opens the shared view and exports what she sees
    const ctx = await browser.newContext();
    const carolPage = await ctx.newPage();
    await openGrid(carolPage, fx, 'carol');
    await selectView(carolPage, 'Gamma or over 15');
    await expect(carolPage.locator('[data-chip-kind=group]')).toContainText(GROUP_CHIP);
    await expect(chip(carolPage, VENDOR_CHIP)).toBeVisible();
    await expect(carolPage.getByText('Unsaved')).toHaveCount(0);
    await expect.poll(() => gridRowNames(carolPage)).toEqual(['cherry', 'Apple pie']);
    const csv = await exportCsv(carolPage);
    expect(csv.names).toEqual(await gridRowNames(carolPage));
    await ctx.close();
  });

  test('[access] a group with a member on a column the viewer cannot see is dropped whole; the CSV still equals the page', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const alice = await apiAs('alice');
    await alice.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, {
      name: 'Shared group',
      scope: 'shared',
      filters: filtersOf(fx),
      sort: null,
      search: null,
      columns: [],
    });
    await grantColumns(fx, { role: 'member', amount: 'hidden' }); // grants view only …
    await setMemberActions(fx, ['view', 'export']); // … so export is added after

    await openGrid(page, fx, 'carol');
    await selectView(page, 'Shared group');
    await expect(chip(page, VENDOR_CHIP)).toBeVisible();
    await expect(page.locator('[data-chip-kind=group]')).toHaveCount(0);
    await expect(page.getByText(/Stage is any of Gamma/)).toHaveCount(0); // no half-group left behind
    await expect(page.getByRole('button', { name: 'Filters (1)' })).toBeVisible();
    expect(new URL(page.url()).searchParams.get('f') ?? '').not.toContain('amount');
    // the vendor clause alone: cherry (V3), Apple pie (V1), apple (V1)
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'Apple pie', 'apple']);

    const csv = await exportCsv(page);
    expect(csv.header).not.toContain('Amount');
    expect(csv.names).toEqual(await gridRowNames(page));
  });
});
