import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { ListRowsResult } from '@wb/types';
import { filenameOf } from '@wb/core/platform/client';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { applyCheckboxFilter, applyListFilter, cell, gridRowNames, rowByName, toggleRowSelection } from '../../support/grid';
import { grantColumns, grantMemberView, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { decodeFilters, encodeFilters, type FilterClause } from '@wb/types';

// track-g Task 10: toolbar search, selection bulk bar (edit a field, archive) and CSV export.
// Default order is newest first: cherry, Apple pie, banana, grape, apple.
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const searchBox = (page: Page) => page.getByRole('searchbox', { name: 'Search rows' });
/** The Export CSV control: the toolbar button, or the More menu entry when the toolbar is narrow (under 720px), opened here. */
async function exportEntry(page: Page) {
  const more = page.getByTestId('toolbar-more');
  await expect(searchBox(page)).toBeVisible();
  if (await more.isVisible()) await more.click();
  return page.getByRole('button', { name: 'Export CSV' }).or(page.getByRole('menuitem', { name: 'Export CSV' }));
}
const bulkBar = (page: Page) => page.getByTestId('bulk-bar');

async function openGrid(page: Page, fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice') {
  await signIn(page, user, 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

const stageOf = async (fx: EveryTypeTable, name: string) => {
  const row = await (await apiAs('alice')).get<{ row: { values: Record<string, unknown> } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows[name]}`);
  return row.row.values.stage;
};

const rowChecked = async (page: Page, name: string) => rowByName(page, name).getByRole('checkbox', { name: 'Select row' }).isChecked();
/** What the `member` role may do on the fixture's module (alice sets it; the gating under test is on these actions, not on the role). */
async function setMemberActions(fx: Pick<EveryTypeTable, 'moduleId'>, actions: string[]) {
  await (await apiAs('alice')).put(`/v1/modules/${fx.moduleId}/access/member`, { actions, scopes: {} });
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] search, bulk, export @full', () => {
  test('search narrows rows and combines with filters; a short term shows the hint', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    const historyBefore = await page.evaluate(() => history.length);
    await searchBox(page).pressSequentially('apple', { delay: 60 });
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    expect(new URL(page.url()).searchParams.get('q')).toBe('apple');
    // typing replaces the history entry, it does not add one per keystroke
    expect(await page.evaluate(() => history.length)).toBe(historyBefore);
    await applyCheckboxFilter(page, 'Done', 'is_true');
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await searchBox(page).fill('pie');
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie']);
    await searchBox(page).fill('');
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']); // the filter stays
    await expect(page.getByText('Type at least 3 characters')).toHaveCount(0);
  });

  test('a term under 3 characters clears an applied search and shows the hint', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await searchBox(page).fill('apple');
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    expect(new URL(page.url()).searchParams.get('q')).toBe('apple');
    await searchBox(page).fill('ap'); // straight from an applied term
    await expect(page.getByText('Type at least 3 characters')).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBeNull();
    await expect.poll(() => gridRowNames(page)).toEqual(['cherry', 'Apple pie', 'banana', 'grape', 'apple']);
  });

  test('typing applies after the pause, Enter applies at once', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    const q = () => new URL(page.url()).searchParams.get('q');
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 60_000));
    await searchBox(page).fill('banana');
    await page.waitForTimeout(150); // real time: the page's timers are frozen, so nothing may have been applied
    expect(q()).toBeNull();
    await page.clock.runFor(299);
    await page.waitForTimeout(150);
    expect(q()).toBeNull(); // 1 ms short of the 300 ms debounce
    await page.clock.runFor(2);
    await expect.poll(q).toBe('banana');
    await searchBox(page).fill('grape');
    await searchBox(page).press('Enter'); // no clock advance: Enter does not wait for the pause
    await expect.poll(q).toBe('grape');
    await page.clock.resume(); // let the page's timers run again so the narrowed rows render
    await expect.poll(() => gridRowNames(page)).toEqual(['grape']);
  });

  test('bulk edit a field on selected rows', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await expect(bulkBar(page)).toHaveCount(0);
    for (const n of ['apple', 'grape', 'banana']) await toggleRowSelection(page, n);
    await expect(bulkBar(page)).toContainText('3 selected');
    await bulkBar(page).getByRole('button', { name: 'Edit field…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit field' });
    await dialog.getByLabel('Column').selectOption({ label: 'Stage' });
    await dialog.getByRole('button', { name: 'Value' }).click();
    await page.getByRole('option', { name: 'Gamma' }).click();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(dialog).toContainText('Updated 3, failed 0');
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    for (const n of ['apple', 'grape', 'banana']) expect(await stageOf(fx, n)).toBe('c');
    await expect(cell(page, 'apple', 'stage')).toContainText('Gamma');
  });

  test('bulk edit lists the rows that failed (a row that is gone)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    for (const n of ['apple', 'grape', 'cherry']) await toggleRowSelection(page, n);
    await expect(bulkBar(page)).toContainText('3 selected');
    await bulkBar(page).getByRole('button', { name: 'Edit field…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit field' });
    // The dialog holds the ids it was opened with: archiving now (and any grid refetch) cannot change which rows the run targets.
    await (await apiAs('alice')).post(`/v1/tables/${fx.itemsId}/rows/archive`, { rowIds: [fx.rows.cherry] });
    await dialog.getByLabel('Column').selectOption({ label: 'Stage' });
    await dialog.getByRole('button', { name: 'Value' }).click();
    await page.getByRole('option', { name: 'Beta' }).click();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(dialog).toContainText('Updated 2, failed 1');
    await expect(dialog.getByTestId('bulk-failure')).toHaveCount(1);
    await expect(dialog.getByTestId('bulk-failure')).toContainText(/ITE\d*-\d+: Not found/);
    expect(await stageOf(fx, 'apple')).toBe('b');
  });

  test('a row that failed validation stays loaded and selected, and the bar still shows it', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    const grapeId = fx.rows.grape!;
    // The server's answer is staged: the fixture has no per-row validation rule that fails one row of several.
    await page.route(`**/v1/tables/${fx.itemsId}/rows`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      const { rowIds } = route.request().postDataJSON() as { rowIds: string[] };
      await route.fulfill({
        contentType: 'application/json',
        json: {
          updated: rowIds.filter((id) => id !== grapeId),
          failed: [{ rowId: grapeId, code: 'validation_failed', message: 'Stage is not allowed here' }],
        },
      });
    });
    for (const n of ['apple', 'grape', 'banana']) await toggleRowSelection(page, n);
    await bulkBar(page).getByRole('button', { name: 'Edit field…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit field' });
    await dialog.getByLabel('Column').selectOption({ label: 'Stage' });
    await dialog.getByRole('button', { name: 'Value' }).click();
    await page.getByRole('option', { name: 'Beta' }).click();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(dialog).toContainText('Updated 2, failed 1');
    await expect(dialog.getByTestId('bulk-failure')).toContainText('Stage is not allowed here');
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(bulkBar(page)).toContainText('1 selected');
    await expect.poll(() => rowChecked(page, 'grape')).toBe(true);
    expect(await rowChecked(page, 'apple')).toBe(false);
    // focus is back on the button that opened the dialog, not lost on <body>
    await expect(bulkBar(page).getByRole('button', { name: 'Edit field…' })).toBeFocused();
  });

  test('the dialog names its value and announces its answer', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    for (const n of ['apple', 'grape']) await toggleRowSelection(page, n);
    await bulkBar(page).getByRole('button', { name: 'Edit field…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit field' });
    await expect(dialog.getByRole('status')).toBeEmpty(); // the live region exists before the answer
    await dialog.getByLabel('Column').selectOption({ label: 'Stage' });
    await dialog.getByRole('button', { name: 'Value' }).click();
    await page.getByRole('option', { name: 'Gamma' }).click();
    await expect(dialog.getByRole('button', { name: /Value.*Gamma/ })).toBeVisible(); // label and chosen value
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(dialog.getByRole('status')).toHaveText('Updated 2, failed 0');
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(bulkBar(page)).toHaveCount(0);
    await expect(page.getByRole('grid')).toBeFocused(); // the bar unmounted: focus returns to the grid
  });

  test('Edit field offers only the columns the user may edit (no hidden, read-only or file columns)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', notes: 'hidden', amount: 'read' });
    await setMemberActions(fx, ['view', 'edit']);
    await openGrid(page, fx, 'carol');
    await toggleRowSelection(page, 'apple');
    await bulkBar(page).getByRole('button', { name: 'Edit field…' }).click();
    const options = await page.getByRole('dialog', { name: 'Edit field' }).getByLabel('Column').locator('option').allTextContents();
    expect(options).toContain('Stage');
    expect(options).toContain('Email');
    for (const off of ['Notes', 'Amount', 'Doc']) expect(options).not.toContain(off);
    await expect(page.getByRole('button', { name: 'Archive' })).toHaveCount(0); // edit without delete
  });

  test('bulk archive removes the rows from the grid', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    for (const n of ['banana', 'cherry']) await toggleRowSelection(page, n);
    await bulkBar(page).getByRole('button', { name: 'Archive' }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText('Archive 2 rows');
    await confirm.getByRole('button', { name: 'Archive' }).click();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'grape', 'apple']);
    await expect(bulkBar(page)).toHaveCount(0);
    const list = await (await apiAs('alice')).get<ListRowsResult>(`/v1/tables/${fx.itemsId}/rows`, { limit: '100' });
    expect(list.rows).toHaveLength(3);
  });

  test('export downloads a CSV of the filtered rows, named by the server Content-Disposition', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    // what the server names the file, read from the same request the page makes
    const [response, download] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/v1/tables/${fx.itemsId}/export`)),
      page.waitForEvent('download'),
      (await exportEntry(page)).click(),
    ]);
    const header = (await response.allHeaders())['content-disposition'] ?? '';
    const named = filenameOf(header);
    expect(named, `content-disposition: ${header}`).toBeTruthy();
    expect(download.suggestedFilename()).toBe(named);
    expect(download.suggestedFilename()).not.toBe('items.csv'); // the client's fallback name (`<table name>.csv`)
    const text = (await readFile(await download.path())).toString();
    expect(text.trim().split('\r\n')).toHaveLength(3); // header + 2 rows
    expect(text).toContain('Apple pie');
    expect(text).not.toContain('grape');
  });

  test('export sends the access-pruned filters, not one on a column the user cannot see', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', notes: 'hidden' });
    await setMemberActions(fx, ['view', 'export']);
    const hidden: FilterClause = { column: 'notes', op: 'is_empty' };
    const stage: FilterClause = { column: 'stage', op: 'in', value: ['a'] };
    await signIn(page, 'carol', 'ops');
    await page.goto(`${tableUrl(fx.itemsId)}?f=${encodeURIComponent(encodeFilters([hidden, stage]))}`);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    const [request] = await Promise.all([
      page.waitForRequest((r) => r.url().includes(`/v1/tables/${fx.itemsId}/export`)),
      (await exportEntry(page)).click(),
    ]);
    const sent = decodeFilters(new URL(request.url()).searchParams.get('filters') ?? '[]');
    expect(sent.map((c) => c.column)).toEqual(['stage']);
  });

  test('[access] view-only (carol): no export, no row checkboxes', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    await openGrid(page, fx, 'carol');
    await expect(searchBox(page)).toBeVisible();
    await expect(await exportEntry(page)).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Select row' })).toHaveCount(0);
  });

  test('[access] edit without export: bulk edit yes, Export CSV no (gated on actions, not on the role)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await setMemberActions(fx, ['view', 'edit']);
    await openGrid(page, fx, 'carol');
    await expect(await exportEntry(page)).toHaveCount(0);
    await toggleRowSelection(page, 'apple');
    await expect(bulkBar(page).getByRole('button', { name: 'Edit field…' })).toBeVisible();
    await expect(bulkBar(page).getByRole('button', { name: 'Archive' })).toHaveCount(0);
  });

  test('[access] export without edit: Export CSV yes, no selection or bulk edit', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await setMemberActions(fx, ['view', 'export']);
    await openGrid(page, fx, 'carol');
    await expect(await exportEntry(page)).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Select row' })).toHaveCount(0);
  });
});
