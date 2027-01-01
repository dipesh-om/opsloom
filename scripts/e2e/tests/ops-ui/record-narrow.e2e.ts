import { expect, test, type Page } from '@playwright/test';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// OPS-C3: below 1024px the record page has one row of five tabs and a bar with the main action; from 1024px up nothing moved.
// Engine-gated like status-actions.e2e.ts. `withWorkflow` binds TWO workflows, approval (column label 'Approval') and compliance
// ('Compliance'), see every-type-table.ts bindWorkflows; with two visible status columns every action carries its column's name
// (record-actions.ts). An unstarted row offers [Start (Approval), Start (Compliance)]: the first is the main button, the other
// sits in "More actions". After Start (Approval) the main button is Submit (Approval), whose dialog has a `Note` field.
const label = (verb: string, column: 'Approval' | 'Compliance') => `${verb} (${column})`;
const START = label('Start', 'Approval');
const SUBMIT = label('Submit', 'Approval');
const OPS = `/${WORKSPACE.slug}`;
const recordUrl = (fx: EveryTypeTable, hash = '') => `${OPS}/t/${fx.itemsId}/r/${fx.rows.apple}${hash}`;

test.beforeEach(async () => {
  await requires('engine');
  await requires('collab');
});
test.afterEach(archiveFixtures);

async function openNarrow(page: Page, hash = '') {
  const fx = await makeEveryTypeTable({ withWorkflow: true });
  await signIn(page, 'alice', 'ops');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(recordUrl(fx, hash));
  await expect(page.getByTestId('record-title')).toBeVisible();
  return fx;
}

test.describe('[ops-ui] record page below 1024px @full', () => {
  test('five tabs in one row, no Conversation tab', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page);
    const tabs = page.getByRole('tablist', { name: 'Record sections' }).getByRole('tab');
    await expect(tabs).toHaveText(['Details', 'Activity', 'Comments', 'Notes', 'Attachments']);
    await expect(page.getByRole('tab', { name: 'Conversation' })).toHaveCount(0);
  });

  test('the main action is in a bar above the navigation, once', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page);
    const bar = page.getByTestId('record-action-bar');
    await expect(bar).toBeVisible();
    await expect(page.getByRole('button', { name: START, exact: true })).toHaveCount(1);
    const [b, nav] = await Promise.all([bar.boundingBox(), page.getByRole('navigation', { name: 'Quick navigation' }).boundingBox()]);
    expect(b!.y + b!.height).toBeLessThanOrEqual(nav!.y + 1);
    // Start has no form: it runs at once, and the bar's main button is then the next step
    await bar.getByRole('button', { name: START, exact: true }).click();
    await expect(bar.getByRole('button', { name: SUBMIT, exact: true })).toBeVisible();
  });

  test('Follow and Copy link stay in the header', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page);
    const header = page.getByTestId('record-header');
    await expect(header.getByRole('button', { name: /^(Follow|Following)$/ })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Copy link' })).toBeVisible();
    // no action button of any label in the header, and the menu for the other actions is in the bar
    await expect(header.getByRole('button', { name: /^(Start|Submit|Approve)/ })).toHaveCount(0);
    await expect(header.getByRole('button', { name: 'More actions' })).toHaveCount(0);
    await expect(page.getByTestId('record-action-bar').getByRole('button', { name: 'More actions' })).toBeVisible();
  });

  test('assignees are on Details and a comment can be written on Comments', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page);
    // the first block of Details, above the cards
    await expect(page.locator('#record-panel-details > div').first()).toContainText('Assignees');
    await page.getByRole('tab', { name: 'Comments' }).click();
    await expect(page.getByPlaceholder(/Add a comment|Write a comment/)).toBeVisible();
  });

  test('a link to #comments opens that tab', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page, '#comments');
    await expect(page.getByRole('tab', { name: 'Comments' })).toHaveAttribute('aria-selected', 'true');
  });

  test('going back to Details and again to a conversation tab works', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page, '#comments');
    await page.getByRole('tab', { name: 'Details' }).click();
    await expect(page.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: 'Comments' }).click();
    await expect(page.getByRole('tab', { name: 'Comments' })).toHaveAttribute('aria-selected', 'true');
  });

  test('at 900 wide the tabs and the bar are there too, and nothing overlaps the sidebar', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page);
    await page.setViewportSize({ width: 900, height: 800 });
    await expect(page.getByRole('tablist', { name: 'Record sections' })).toBeVisible();
    const bar = page.getByTestId('record-action-bar');
    await expect(bar).toBeVisible();
    const [b, side, tabs] = await Promise.all([bar.boundingBox(), page.locator('[data-slot="sidebar-container"]').first().boundingBox(), page.getByRole('tablist', { name: 'Record sections' }).boundingBox()]);
    expect(side).not.toBeNull();
    // the bar and the tab row start where the sidebar ends (never under it) and stay inside the window
    for (const box of [b!, tabs!]) {
      expect(box.x).toBeGreaterThanOrEqual(side!.x + side!.width - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(900 + 1);
    }
  });

  test('the tab follows the URL hash: on load, a change, back and forward, an unknown hash', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page, '#comments');
    const selected = (name: string) => expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    await selected('Comments');
    // a link to another conversation tab while on the page
    await page.evaluate(() => { window.location.hash = '#notes'; });
    await selected('Notes');
    // Details clears the hash; a second link to the SAME hash as before then opens its tab again
    await page.getByRole('tab', { name: 'Details' }).click();
    await selected('Details');
    await page.evaluate(() => { window.location.hash = '#notes'; });
    await selected('Notes');
    // Back goes to where Details was chosen, forward returns
    await page.goBack();
    await selected('Details');
    await page.goForward();
    await selected('Notes');
    // an unknown hash falls back to Details
    await page.evaluate(() => { window.location.hash = '#nonsense'; });
    await selected('Details');
  });

  test('an action with a form keeps its dialog and what was typed when the width crosses 1024px, and shows once', async ({ page }) => {
    test.setTimeout(180_000);
    await openNarrow(page);
    // Start (Approval) has no form and runs at once; the next main action, Submit (Approval), asks for a Note
    const bar = page.getByTestId('record-action-bar');
    await bar.getByRole('button', { name: START, exact: true }).click();
    await bar.getByRole('button', { name: SUBMIT, exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Note').fill('typed at 390');
    for (const width of [1280, 900, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(page.getByRole('dialog')).toHaveCount(1);
      await expect(page.getByRole('dialog').getByLabel('Note')).toHaveValue('typed at 390');
    }
    // finish it from the header (wide); no second dialog is left behind at either width
    // taking an action is one press (ACT-T2): the dialog's submit button sends it, there is no Continue / Confirm step any more
    await page.getByRole('dialog').getByTestId('action-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('the page itself never scrolls: the record fits <main>, at 390 and at 1280', async ({ page }) => {
    test.setTimeout(120_000);
    // The fixture row has no layout and no edit form (the two automatic cards) and 16 fields: Details is taller than the window.
    // The hidden "Saved" live regions of the fields are position:absolute; an unpositioned scroller let them stretch <main>.
    await openNarrow(page);
    const fits = async () => {
      const m = await page.locator('main').first().evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
      expect(m.scroll).toBeLessThanOrEqual(m.client + 1);
    };
    await expect(page.locator('#record-panel-details')).toBeVisible();
    await fits();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator('#record-panel-details')).toBeVisible();
    await fits();
  });

  test('at 1280 wide nothing moved', async ({ page }) => {
    test.setTimeout(120_000);
    await openNarrow(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByRole('tablist', { name: 'Record sections' })).toBeHidden();
    await expect(page.getByTestId('record-action-bar')).toBeHidden();
    await expect(page.getByTestId('record-collab').getByText('Assignees')).toBeVisible();
    await expect(page.getByTestId('record-header').getByRole('button', { name: START, exact: true })).toBeVisible();
  });
});
