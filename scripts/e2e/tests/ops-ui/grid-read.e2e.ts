import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { nameRe } from '../../support/tenant';
import { signIn } from '../../support/auth';
import { cell, gridRowNames, header, headerLabels, loadedRowCount, scrollGridToBottom } from '../../support/grid';
import { grantColumns, grantMemberView, makeEveryTypeTable, seedManyRows } from '../../support/every-type-table';
import { archiveFixtures } from '../../support/cleanup';

// track-g Task 4: virtualized grid read path, server-side sort, per-user column layout, column permissions.
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;

async function saveLayoutSettled(itemsId: string, predicate: (cols: { key: string; width?: number; hidden?: boolean; frozen?: boolean }[]) => boolean) {
  const api = await apiAs('alice');
  await expect
    .poll(async () => {
      const st = await api.get<{ columns: { key: string; width?: number; hidden?: boolean; frozen?: boolean }[] } | null>(`/v1/tables/${itemsId}/user-state`);
      return st ? predicate(st.columns) : false;
    })
    .toBe(true);
}

const widthOf = async (page: Page, label: string) => (await header(page, label).boundingBox())!.width;

test.afterEach(archiveFixtures);

test.describe('[ops-ui] grid read path @full', () => {
  test('a rule issue on a cell is a button that shows its message on tap and Enter', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    // The server's answer is staged: the fixture has no rule that flags a row.
    await page.route(
      (url) => url.pathname === `/v1/tables/${fx.itemsId}/rows`,
      async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        const res = await route.fetch();
        const body = (await res.json()) as { rows: { id: string; ruleIssues: unknown[] }[] };
        for (const r of body.rows) {
          if (r.id === fx.rows.apple) r.ruleIssues = [{ kind: 'check', key: 'c1', code: 'check_failed', severity: 'block', message: 'Name must be unique', columns: ['name'], at: new Date().toISOString() }];
        }
        await route.fulfill({ response: res, json: body });
      },
    );
    await page.goto(tableUrl(fx.itemsId));
    const marker = cell(page, 'apple', 'name').getByTestId('cell-rule-issue');
    await expect(marker).toBeVisible();
    await expect(marker).toHaveRole('button');
    await marker.click();
    await expect(page.getByTestId('cell-rule-issue-messages')).toContainText('Name must be unique');
    await page.getByTestId('cell-rule-issue-messages').getByText('Name must be unique').dblclick();
    await expect(page.getByTestId('cell-rule-issue-messages')).toBeVisible();
    await expect(cell(page, 'apple', 'name').locator('input')).toHaveCount(0); // no editor opened under the popover
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('cell-rule-issue-messages')).toBeHidden();
    await marker.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('cell-rule-issue-messages')).toContainText('Name must be unique');
  });

  test('first page of 100, infinite scroll loads the next page', async ({ page }) => {
    test.setTimeout(180_000); // seeding 250 rows through the API takes a while
    const fx = await makeEveryTypeTable();
    await seedManyRows(fx, 250);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(page.getByRole('grid')).toHaveAttribute('aria-rowcount', '256'); // 255 rows + header
    await expect.poll(() => loadedRowCount(page)).toBe(100);
    await scrollGridToBottom(page);
    await expect.poll(() => loadedRowCount(page)).toBeGreaterThan(100);
  });

  test('every column type renders; link shows the target title', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(cell(page, 'apple', 'vendor')).toHaveText('V1 Acme');
    await expect(cell(page, 'apple', 'vendor').getByRole('link')).toHaveAttribute('href', new RegExp(`/t/${fx.vendorsId}/r/${fx.vendorRows.V1}$`));
    await expect(cell(page, 'apple', 'tags')).toContainText('x');
    await expect(cell(page, 'apple', 'tags')).toContainText('y');
    await expect(cell(page, 'apple', 'owner')).toHaveText(nameRe('carol'));
    await expect(cell(page, 'apple', 'price')).toHaveText('₹9.99'); // currency columns default to INR (S22, @wb/core/format)
    await expect(cell(page, 'apple', 'amount')).toHaveText('10');
    await expect(cell(page, 'apple', 'done')).toHaveAttribute('data-value', 'true');
    await expect(cell(page, 'apple', 'done').locator('svg')).toBeVisible();
    await expect(cell(page, 'grape', 'done').locator('svg')).toHaveCount(0);
    await expect(cell(page, 'apple', 'stage')).toHaveText('Alpha');
    await expect(cell(page, 'apple', 'at')).toContainText('27 Sep 2026'); // 2026-09-26T20:00Z in Asia/Kolkata
    await expect(cell(page, 'apple', 'email')).toHaveText('apple@example.com');
    await expect(cell(page, 'apple', 'amount')).toHaveAttribute('data-value', '10');
    await expect(cell(page, 'apple', 'vendor')).toHaveAttribute('data-value', new RegExp(fx.vendorRows.V1));
    await expect(page.getByRole('row', { name: /^ITE\d*-\d+$/ }).first()).toBeVisible(); // row aria-label = display id (the prefix may carry the table number)
  });

  test.describe('in Los Angeles', () => {
    test.use({ timezoneId: 'America/Los_Angeles' });
    test('a date-only value shows the same day west of UTC', async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await signIn(page, 'alice', 'ops');
      await page.goto(tableUrl(fx.itemsId));
      await expect(cell(page, 'apple', 'due')).toHaveText('21 Sep 2026'); // stored 2026-09-21; a zone shift would show 20 Sep
      await expect(cell(page, 'apple', 'at')).toContainText('26 Sep 2026'); // 2026-09-26T20:00Z is 1 pm there
    });
  });

  test('header click sorts server-side (asc, desc) and the URL carries s=', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    const sortButton = header(page, 'Amount').locator('button[data-slot="sort-button"]');
    await sortButton.click();
    await expect(page).toHaveURL(/[?&]s=amount(%3A|:)asc/);
    await expect.poll(async () => (await gridRowNames(page))[0]).toBe('apple'); // amount 10, the smallest
    await sortButton.click();
    await expect(page).toHaveURL(/[?&]s=amount(%3A|:)desc/);
    await expect.poll(async () => (await gridRowNames(page))[0]).toBe('Apple pie'); // amount 30
    await page.reload();
    await expect.poll(async () => (await gridRowNames(page))[0]).toBe('Apple pie'); // the URL restores it
  });

  test('resize, reorder, hide and freeze persist per user across reload', async ({ page, browser }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(header(page, 'Amount')).toBeVisible();

    await header(page, 'Amount').scrollIntoViewIfNeeded(); // wide table: the handle must be on screen for the mouse
    const before = await widthOf(page, 'Amount');
    const sep = page.getByRole('separator', { name: 'Resize Amount' });
    const box = (await sep.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => widthOf(page, 'Amount')).toBeCloseTo(before + 80, -1);

    await header(page, 'Notes').scrollIntoViewIfNeeded();
    await header(page, 'Email').dragTo(header(page, 'Notes'), { targetPosition: { x: 4, y: 10 } });
    await expect
      .poll(async () => {
        const labels = await headerLabels(page);
        return labels.includes('Email') && labels.includes('Notes') && labels.indexOf('Email') < labels.indexOf('Notes');
      })
      .toBe(true);

    await header(page, 'Notes').hover();
    await page.getByRole('button', { name: 'Notes column menu' }).click();
    await page.getByRole('menuitem', { name: 'Hide column' }).click();
    await expect(header(page, 'Notes')).toHaveCount(0);

    await header(page, 'Name').hover();
    await page.getByRole('button', { name: 'Name column menu' }).click();
    await page.getByRole('menuitem', { name: 'Pin left' }).click();

    await saveLayoutSettled(fx.itemsId, (cols) => cols.some((c) => c.key === 'name' && c.frozen) && cols.some((c) => c.key === 'notes' && c.hidden));
    // headerLabels reads once and does not retry: wait for the headers before capturing the layout
    await expect(header(page, 'Name')).toBeVisible();
    await expect.poll(async () => (await headerLabels(page)).length).toBeGreaterThan(0);
    const layout = await headerLabels(page);
    const amount = await widthOf(page, 'Amount');
    await page.reload();
    await expect(header(page, 'Amount')).toBeVisible();
    expect(await headerLabels(page)).toEqual(layout);
    expect(await widthOf(page, 'Amount')).toBeCloseTo(amount, 0);
    await expect(header(page, 'Notes')).toHaveCount(0);

    // another user starts from the defaults
    const carol = await browser.newPage();
    await signIn(carol, 'carol', 'ops');
    await carol.goto(tableUrl(fx.itemsId));
    await expect(header(carol, 'Notes')).toBeVisible();
    const carolLabels = await headerLabels(carol);
    expect(carolLabels.indexOf('Notes')).toBeLessThan(carolLabels.indexOf('Email')); // the default order
    await carol.close();
  });

  test('a pinned column can be unpinned, and the pin follows the column across reload', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(header(page, 'Name')).toBeVisible();

    await header(page, 'Name').hover();
    await page.getByRole('button', { name: 'Name column menu' }).click();
    await page.getByRole('menuitem', { name: 'Pin left' }).click();
    await saveLayoutSettled(fx.itemsId, (cols) => cols.some((c) => c.key === 'name' && c.frozen));
    await page.reload();
    await header(page, 'Name').hover();
    await page.getByRole('button', { name: 'Name column menu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Unpin' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Unpin' }).click();
    await saveLayoutSettled(fx.itemsId, (cols) => cols.some((c) => c.key === 'name' && !c.frozen));
    await page.reload();
    await header(page, 'Name').hover();
    await page.getByRole('button', { name: 'Name column menu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Pin left' })).toBeVisible();
  });

  test('a layout change keeps the saved filters, sort and search', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const saved = {
      filters: [{ column: 'stage', op: 'in', value: ['a'] }],
      sort: { column: 'amount', dir: 'desc' },
      search: 'apple',
      groupBy: null,
      viewId: null,
      columns: [],
    };
    await api.put(`/v1/tables/${fx.itemsId}/user-state`, saved);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId)); // no URL state: the saved state applies, and a layout save keeps it as it is
    await header(page, 'Amount').scrollIntoViewIfNeeded();
    const sep = page.getByRole('separator', { name: 'Resize Amount' });
    const box = (await sep.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await saveLayoutSettled(fx.itemsId, (cols) => cols.some((c) => c.key === 'amount' && (c.width ?? 0) > 0));
    const after = await api.get<{ filters: unknown; sort: unknown; search: unknown }>(`/v1/tables/${fx.itemsId}/user-state`);
    expect(after.filters).toEqual(saved.filters);
    expect(after.sort).toEqual(saved.sort);
    expect(after.search).toBe('apple');
  });

  test('[access] hidden column absent, read-only column shows a lock and opens no editor', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', notes: 'hidden', amount: 'read' });
    await signIn(page, 'carol', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(header(page, 'Name')).toBeVisible();
    await expect(header(page, 'Notes')).toHaveCount(0);
    await expect(header(page, 'Amount').getByLabel('Read-only column')).toBeVisible();
    await expect(cell(page, 'apple', 'amount')).toHaveAttribute('aria-readonly', 'true');
    await cell(page, 'apple', 'amount').dblclick();
    await expect(page.getByRole('textbox')).toHaveCount(0);
  });
});
