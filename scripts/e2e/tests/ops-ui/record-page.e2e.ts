import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { chip, gridRowNames } from '../../support/grid';
import { requires } from '../../support/requires';
import { openSection } from '../../support/record-sections';
import { ENTERABLE_TYPES, grantColumns, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// track-g Task 13: record header (status pills), details with the Task 5 editors, workflow panels and links both ways.
// The two workflow tests are engine-gated like status-actions.e2e.ts (they use makeEveryTypeTable({withWorkflow: true})).
const OPS = `/${WORKSPACE.slug}`;
const recordUrl = (tableId: string, rowId: string) => `${OPS}/t/${tableId}/r/${rowId}`;
const details = (page: Page) => page.getByTestId('details-panel');
const field = (page: Page, key: string) => details(page).locator(`[data-column="${key}"]`);

// samples the status for ~0.6 s: a single check after a wait passes if "Saved" has not rendered yet or already went away
const stayedEmpty = async (page: Page, key: string) => {
  for (let i = 0; i < 12; i++) {
    await expect(page.getByTestId(`save-status-${key}`)).toHaveText('', { timeout: 500 });
    await page.waitForTimeout(50);
  }
};

const rowOf = async (fx: EveryTypeTable, name: string) => {
  const api = await apiAs('alice');
  return (await api.get<{ row: { displayId: string; version: number; values: Record<string, unknown> } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows[name]}`)).row;
};

test.afterEach(archiveFixtures);

test.describe('[ops-ui] record page @full', () => {
  test('the breadcrumb links back to the table', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const table = await (await apiAs('alice')).get<{ name: string }>(`/v1/tables/${fx.itemsId}`);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await expect(page.getByTestId('record-title')).toHaveText('apple');
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: table.name }).click();
    await expect(page).toHaveURL(new RegExp(`/t/${fx.itemsId}$`));
    // on a phone the crumbs are hidden: a back link takes their place
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await page.getByRole('link', { name: table.name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/t/${fx.itemsId}$`));
  });

  test('header shows the display id and the title', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const row = await rowOf(fx, 'apple');
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await expect(page.getByTestId('record-display-id')).toHaveText(row.displayId);
    await expect(page.getByTestId('record-title')).toHaveText('apple');
  });

  test('header shows one pill per status column', async ({ page }) => {
    test.setTimeout(120_000);
    await requires('engine');
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    const api = await apiAs('alice');
    await api.post(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}/runs/${fx.columns.status!.id}`, { input: {} });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    const pills = page.getByTestId('record-status-pills');
    await expect(pills.locator('[data-status-column]')).toHaveCount(2);
    await expect(pills.locator('[data-status-column="status"]')).toContainText('Draft');
    await expect(pills.locator('[data-status-column="compliance"]')).toContainText('Not started');
  });

  test('workflow panel lists runs including completed ones with history', async ({ page }) => {
    test.setTimeout(180_000);
    await requires('engine');
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await openSection(page, 'Workflows');
    const panel = page.getByRole('region', { name: /^Workflow approval/i });
    await panel.getByRole('button', { name: /^Actions for / }).click();
    await page.getByRole('menuitem', { name: 'Start' }).click();
    await expect(panel).toContainText('Draft');
    await panel.getByRole('button', { name: /^Actions for / }).click();
    await page.getByRole('menuitem', { name: 'Submit' }).click();
    await page.getByRole('dialog').getByLabel('Note').fill('ready');
    await page.getByTestId('action-submit').click();
    await expect(panel).toContainText('Review');
    await panel.getByRole('button', { name: /^Actions for / }).click();
    await page.getByRole('menuitem', { name: 'Approve' }).click();
    await page.getByTestId('action-submit').click();
    await expect(panel).toContainText('Approved');

    const run = panel.getByTestId('run-item');
    await expect(run).toHaveCount(1);
    await expect(run).toContainText('Run #1');
    await expect(run.getByTestId('run-status')).toHaveText('completed');
    await expect(run.getByTestId('timeline-title')).toHaveText(['Start', 'Submit', 'Approve']);
    // the header pill followed the transitions without a reload
    await expect(page.getByTestId('record-status-pills').locator('[data-status-column="status"]')).toContainText('Approved');
  });

  test.describe('details edit saves and survives reload', () => {
    for (const t of ENTERABLE_TYPES) {
      test(`${t.type} (${t.key})`, async ({ page }) => {
        test.setTimeout(120_000);
        const fx = await makeEveryTypeTable();
        await signIn(page, 'alice', 'ops');
        await page.goto(recordUrl(fx.itemsId, fx.rows.banana));
        await expect(details(page)).toBeVisible();
        await t.enter(page, field(page, t.key), fx, 'click');
        await expect(field(page, t.key)).not.toHaveAttribute('data-pending', 'true');
        await expect(field(page, t.key)).not.toHaveAttribute('data-error', /.+/);
        await page.reload();
        const expected = t.raw(fx);
        const saved = (await rowOf(fx, 'banana')).values[t.key];
        if (t.key === 'doc') {
          expect(saved).toMatchObject(expected as object[]);
          await expect(field(page, t.key)).toContainText('sample.pdf');
        } else {
          expect(saved).toEqual(expected);
          await expect(field(page, t.key)).toHaveAttribute('data-value', JSON.stringify(expected));
        }
      });
    }
  });

  test('two edits in a row keep the version chain (no conflict)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.banana));
    const email = ENTERABLE_TYPES.find((t) => t.key === 'email')!;
    const site = ENTERABLE_TYPES.find((t) => t.key === 'site')!;
    await email.enter(page, field(page, 'email'), fx, 'click');
    await site.enter(page, field(page, 'site'), fx, 'click');
    await expect(field(page, 'site')).not.toHaveAttribute('data-pending', 'true');
    await expect(page.getByRole('dialog', { name: 'Edit conflict' })).toHaveCount(0);
    const saved = await rowOf(fx, 'banana');
    expect(saved.values.email).toBe('a@example.com');
    expect(saved.values.site).toBe('https://example.com');
  });

  test('an invalid value shows a per-field error and Escape reverts', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await field(page, 'email').click();
    await page.getByLabel('Edit cell').fill('x@');
    await page.keyboard.press('Enter');
    await expect(field(page, 'email')).toHaveAttribute('data-error', 'Invalid email');
    await expect(details(page).getByRole('alert').filter({ hasText: 'Invalid email' })).toBeVisible(); // announced, not just painted
    await field(page, 'email').getByRole('button').focus();
    await page.keyboard.press('Escape');
    await expect(field(page, 'email')).not.toHaveAttribute('data-error', /.+/);
    await expect(field(page, 'email')).toHaveAttribute('data-value', '"apple@example.com"');
  });

  test('an inline save shows Saving… then Saved beside the field', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await page.route(`**/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await gate;
      await route.fallback();
    });
    const status = page.getByTestId('save-status-name');
    await expect(status).toHaveText('');
    await field(page, 'name').click();
    await page.getByLabel('Edit cell').fill('apple saving');
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('Saving…');
    release();
    await expect(status).toHaveText('Saved');
    await expect(status).toHaveText('', { timeout: 6000 });
    await expect(field(page, 'name').getByRole('button', { name: /Sav(ed|ing)/ })).toHaveCount(0); // the status is not part of the control's name
  });

  test('a rejected save that is then cancelled never says Saved', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await page.route(`**/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, (route) =>
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ code: 'invalid', message: 'Rejected by test' }) })
        : route.fallback());
    await field(page, 'name').click();
    await page.getByLabel('Edit cell').fill('apple rejected');
    await page.keyboard.press('Enter');
    await expect(field(page, 'name')).toHaveAttribute('data-error', /.+/);
    await field(page, 'name').getByRole('button').focus();
    await page.keyboard.press('Escape');
    await expect(field(page, 'name')).not.toHaveAttribute('data-error', /.+/);
    await stayedEmpty(page, 'name');
  });

  test('committing the value a field already has says nothing', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await field(page, 'name').click();
    await expect(page.getByLabel('Edit cell')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
    await stayedEmpty(page, 'name');
  });

  test('a long read-only value and a long title wrap instead of being cut off', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    const fx = await makeEveryTypeTable();
    const long = 'Unit 4B Harbour View Business Park Marine Parade East Industrial Estate Southampton SO14 3JZ United Kingdom';
    await (await apiAs('alice')).patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { values: { name: long, notes: long }, expectedVersion: (await rowOf(fx, 'apple')).version });
    await grantColumns(fx, { notes: 'read', name: 'edit' });
    await (await apiAs('alice')).put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view', 'edit'], scopes: {} });
    await signIn(page, 'carol', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    const fits = (loc: ReturnType<Page['locator']>) => loc.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().height > 30);
    await expect(field(page, 'notes')).toContainText('United Kingdom');
    expect(await fits(field(page, 'notes'))).toBe(true);
    expect(await page.getByTestId('record-title').evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().height > 30)).toBe(true);
  });

  test('a checkbox ticked then unticked ends up unticked on the server', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.banana));
    const box = field(page, 'done').getByRole('checkbox');
    await expect(box).not.toBeChecked();
    await box.check();
    await box.uncheck();
    await expect(field(page, 'done')).not.toHaveAttribute('data-pending', 'true');
    await expect(box).not.toBeChecked();
    await expect.poll(async () => (await rowOf(fx, 'banana')).values.done ?? false).toBe(false);
    await expect(page.getByRole('dialog', { name: 'Edit conflict' })).toHaveCount(0);
  });

  test('a version conflict offers reload or keep mine', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await expect(field(page, 'name')).toHaveAttribute('data-value', '"apple"');
    const bob = await apiAs('bob');
    await bob.patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { values: { name: 'bobs apple' }, expectedVersion: (await rowOf(fx, 'apple')).version });
    await field(page, 'name').click();
    await page.getByLabel('Edit cell').fill('alices apple');
    await page.keyboard.press('Enter');
    const conflict = page.getByRole('dialog', { name: 'Edit conflict' });
    await expect(conflict).toContainText('bobs apple');
    await stayedEmpty(page, 'name'); // an unresolved conflict is not a saved field
    await conflict.getByRole('button', { name: 'Reload cell' }).click();
    await expect(field(page, 'name')).toHaveAttribute('data-value', '"bobs apple"');
    await expect(page.getByTestId('record-title')).toHaveText('bobs apple');
    await bob.patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { values: { name: 'bobs again' }, expectedVersion: (await rowOf(fx, 'apple')).version });
    await field(page, 'name').click();
    await page.getByLabel('Edit cell').fill('alices final');
    await page.keyboard.press('Enter');
    await expect(conflict).toBeVisible();
    await conflict.getByRole('button', { name: 'Keep mine' }).click();
    await expect(field(page, 'name')).toHaveAttribute('data-value', '"alices final"');
    await expect(field(page, 'name')).not.toHaveAttribute('data-pending', 'true');
    expect((await rowOf(fx, 'apple')).values.name).toBe('alices final');
  });

  test('the conflict dialog fits a 360px phone', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 360, height: 740 });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await expect(field(page, 'name')).toHaveAttribute('data-value', '"apple"');
    const bob = await apiAs('bob');
    await bob.patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { values: { name: 'bobs apple' }, expectedVersion: (await rowOf(fx, 'apple')).version });
    await field(page, 'name').click();
    await page.getByLabel('Edit cell').fill('alices apple');
    await page.keyboard.press('Enter');
    const conflict = page.getByRole('dialog', { name: 'Edit conflict' });
    await expect(conflict).toBeVisible();
    const box = (await conflict.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/o8-360.png` });
  });

  test('status and system columns are text, never editors', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    // system fields sit in the closed "Record info" card (OPS-C1)
    await details(page).getByRole('button', { name: 'Record info' }).click();
    const created = field(page, 'created_at');
    await expect(created).toBeVisible();
    await expect(created.getByRole('button')).toHaveCount(0);
    await created.dblclick();
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
  });

  test('links both ways: a vendor lists the items linking to it and "Show all" opens a filtered grid', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.vendorsId, fx.vendorRows.V1));
    await openSection(page, 'Links to');
    const region = page.getByRole('region', { name: 'Linked from items' });
    await expect(region).toContainText('apple');
    await expect(region).toContainText('Apple pie');
    await expect(region).not.toContainText('grape');
    await region.getByRole('link', { name: /Show all \(2\)/ }).click();
    await expect(chip(page, 'Vendor is any of V1 Acme')).toBeVisible();
    await expect.poll(async () => (await gridRowNames(page)).sort()).toEqual(['Apple pie', 'apple']);

    // outgoing: the item's page names its vendor and links to it
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await openSection(page, 'Links to');
    const out = page.getByTestId('links-panel');
    await expect(out).toContainText('V1 Acme');
    await out.getByRole('link', { name: 'V1 Acme' }).click();
    await expect(page).toHaveURL(new RegExp(`/t/${fx.vendorsId}/r/${fx.vendorRows.V1}$`));
    await expect(page.getByTestId('record-title')).toHaveText('V1 Acme');
  });

  test('relations with no rows linking here are not shown', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const lonely = await (await apiAs('alice')).post<{ id: string }>(`/v1/tables/${fx.vendorsId}/rows`, { values: { name: 'Lonely vendor' } });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.vendorsId, lonely.id));
    await expect(page.getByTestId('record-title')).toHaveText('Lonely vendor');
    await expect(page.getByRole('region', { name: /^Linked from/ })).toHaveCount(0);
    // a vendor with items shows its count in the title
    await page.goto(recordUrl(fx.vendorsId, fx.vendorRows.V1));
    await openSection(page, 'Links to');
    await expect(page.getByRole('region', { name: 'Linked from items' }).getByRole('heading')).toContainText('· 2');
  });

  test('[access] read-only fields are plain text and hidden fields are absent', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { notes: 'hidden', amount: 'read', email: 'edit', name: 'edit' });
    await (await apiAs('alice')).put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view', 'edit'], scopes: {} });
    await signIn(page, 'carol', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple));
    await expect(details(page)).toBeVisible();
    await expect(field(page, 'amount')).toBeVisible(); // loaded, so the absences below are real
    await expect(field(page, 'notes')).toHaveCount(0);
    await expect(details(page).getByText('red fruit')).toHaveCount(0);
    await expect(field(page, 'amount').getByRole('button')).toHaveCount(0); // not a disabled button
    await expect(field(page, 'amount')).toContainText('10');
    await expect(field(page, 'amount')).toHaveCSS('opacity', '1');
    await expect(details(page).getByRole('group', { name: 'Amount Read-only' })).toContainText('10'); // the value is tied to its label
    await expect(details(page).getByText('Read-only', { exact: true })).toHaveCount(1); // only the amount is read level
    await expect(field(page, 'email').getByRole('button')).toBeEnabled();
    await field(page, 'email').click();
    await expect(page.getByLabel('Edit cell')).toBeVisible();
    await page.keyboard.press('Escape');
    await field(page, 'amount').click({ force: true });
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
  });
});
