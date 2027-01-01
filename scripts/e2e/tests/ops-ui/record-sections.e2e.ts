import { expect, test } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// wb#1004: the five lower sections of the record page (Workflows, Links to, Related records, Workflow runs, Change history) start closed.
test.afterEach(archiveFixtures);

const RELATED = ['Related records', 'Workflow runs', 'Change history'];
const header = (page: import('@playwright/test').Page, title: string) => page.getByRole('button', { name: title, exact: true });

test.describe('[ops-ui] record page lower sections (wb#1004) @full', () => {
  test('closed sections make no related request; a header is a button that Enter and Space open', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    const requests: string[] = [];
    page.on('request', (r) => { if (new URL(r.url()).pathname.endsWith('/related')) requests.push(r.url()); });
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}/r/${fx.rows.apple}`);
    for (const t of RELATED) {
      const h = header(page, t);
      await expect(h).toHaveAttribute('aria-expanded', 'false');
      const body = await h.getAttribute('aria-controls');
      expect(body, `${t} names its body`).toBeTruthy();
      await expect(page.locator(`[id="${body}"]`)).toBeHidden();
    }
    await page.waitForTimeout(1000);
    expect(requests, 'no /related request while closed').toEqual([]);

    // Enter opens, Enter closes; Space opens
    await header(page, 'Related records').focus();
    await page.keyboard.press('Enter');
    await expect(header(page, 'Related records')).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => requests.some((u) => u.includes('kind=link'))).toBe(true);
    expect(requests.some((u) => u.includes('kind=step'))).toBe(false);
    await page.keyboard.press('Enter');
    await expect(header(page, 'Related records')).toHaveAttribute('aria-expanded', 'false');
    await header(page, 'Change history').focus();
    await page.keyboard.press('Space');
    await expect(header(page, 'Change history')).toHaveAttribute('aria-expanded', 'true');
  });

  test('nothing is remembered: a reload and another record both start closed', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    const url = (row: string) => `/${WORKSPACE.slug}/t/${fx.itemsId}/r/${row}`;
    await page.goto(url(fx.rows.apple));
    await header(page, 'Change history').click();
    await expect(header(page, 'Change history')).toHaveAttribute('aria-expanded', 'true');
    await page.reload();
    await expect(header(page, 'Change history')).toHaveAttribute('aria-expanded', 'false');
    await header(page, 'Change history').click();
    await page.goto(url(fx.rows.grape));
    await expect(header(page, 'Change history')).toHaveAttribute('aria-expanded', 'false');
  });

  test('a section that has nothing to show stays hidden', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    // vendors has no status column and no link columns: no Workflows and no Links to header
    await page.goto(`/${WORKSPACE.slug}/t/${fx.vendorsId}/r/${fx.vendorRows.V1}`);
    await expect(header(page, 'Change history')).toBeVisible();
    await expect(header(page, 'Workflows')).toHaveCount(0);
  });

  // engine-gated: the table needs a bound workflow with a run
  test('no run-history request goes out while Workflows is closed; opening it loads the history', async ({ page }) => {
    test.setTimeout(180_000);
    await requires('engine');
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    // the table starts runs by hand: start one, so there is a history to (not) fetch
    await (await apiAs('alice')).post(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}/runs/${fx.columns.status!.id}`, { input: {} });
    const history: string[] = [];
    page.on('request', (r) => { if (/\/v1\/runs\/[^/]+$/.test(new URL(r.url()).pathname)) history.push(r.url()); });
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}/r/${fx.rows.apple}`);
    await expect(header(page, 'Workflows')).toHaveAttribute('aria-expanded', 'false');
    await page.waitForTimeout(1500);
    expect(history, 'no GET /v1/runs/:id while closed').toEqual([]);
    await header(page, 'Workflows').click();
    await expect.poll(() => history.length).toBeGreaterThan(0);
  });
});
