import { expect, test, type Page } from '@playwright/test';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { cell, draftCell } from '../../support/grid';
import { makeEveryTypeTable } from '../../support/every-type-table';

// Part F: the ID cell is a link to the record (and a link inside a cell opens once), and an empty person cell reads
// "Unassigned". Seed: apple and Apple pie (Carol), grape, cherry, banana (no owner).
test.afterEach(archiveFixtures);

test.describe('[ops-ui] list cells @full', () => {
  test('the ID cell is a link that opens the record once', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const link = cell(page, 'apple', 'row_no').getByRole('link', { name: /^[A-Z][A-Z0-9]*-\d+$/ });
    const href = await link.getAttribute('href');
    expect(href).toContain(fx.itemsId);
    const before = await page.evaluate(() => history.length);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    expect(await page.evaluate(() => history.length)).toBe(before + 1); // one navigation, not the link's and the row's
  });

  test('a middle-click on the ID link opens one new tab', async ({ page, context }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const opened: Page[] = [];
    context.on('page', (p) => opened.push(p));
    await cell(page, 'apple', 'row_no').getByRole('link').click({ button: 'middle' });
    await expect.poll(() => opened.length).toBe(1);
    await page.waitForTimeout(500);
    expect(opened.length).toBe(1);
  });

  for (const [what, key] of [['the ID link', 'row_no'], ['a link cell', 'vendor']] as const) {
    test(`a Ctrl-click on ${what} opens one new tab`, async ({ page, context }) => {
      const fx = await makeEveryTypeTable();
      await signIn(page, 'alice', 'ops');
      await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
      const opened: Page[] = [];
      context.on('page', (p) => opened.push(p));
      await cell(page, 'apple', key).getByRole('link').click({ modifiers: ['ControlOrMeta'] });
      await expect.poll(() => opened.length).toBe(1);
      await page.waitForTimeout(500);
      expect(opened.length).toBe(1); // not one for the link and one for the row
    });
  }

  test('the unsaved new row shows its ID as plain text, not a link to a record that does not exist', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await expect(draftCell(page, 'row_no')).toBeVisible();
    await expect(draftCell(page, 'row_no').getByRole('link')).toHaveCount(0);
  });

  test('an empty person cell reads Unassigned, and a filled one is unchanged', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    await expect(cell(page, 'banana', 'owner')).toHaveText('Unassigned');
    await expect(cell(page, 'grape', 'owner')).not.toContainText('Unassigned');
  });
});
