import { expect, test, type Page } from '@playwright/test';
import { encodeFilters } from '@wb/types';
import { signIn } from '../../support/auth';
import { addBuilderRow, builderRow, cell, closeBuilder, gridRowNames, header, headerLabels, openBuilder, viewsMenu } from '../../support/grid';
import { requires } from '../../support/requires';
import { apiAs } from '../../support/api';
import { USER_ID } from '../../support/every-type-table';
import { makeAccessWorkspace, type AccessWorkspace } from '../../support/access-fixtures';
import { nameFor, nameRe } from '../../support/tenant';

// track-g Task 17: the ops panel reflects effective access (column permissions) and "view as" renders another subject's.
// The workspace is made once per file (alice owns it; dave holds the custom role `clerk`).
let ws: AccessWorkspace;
const tableUrl = () => `/${ws.slug}/t/${ws.tableId}`;
const recordUrl = (rowId: string) => `/${ws.slug}/t/${ws.tableId}/r/${rowId}`;
const details = (page: Page) => page.getByTestId('details-panel');

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ws = await makeAccessWorkspace();
});

/** The headers shown and the body columns that open an editor (aria-readonly is not "true"). */
async function gridShape(page: Page) {
  await expect(cell(page, 'apple', 'name')).toBeVisible();
  const editable: string[] = [];
  for (const key of ['name', 'amount', 'notes', 'city']) {
    const c = cell(page, 'apple', key);
    if ((await c.count()) > 0 && (await c.getAttribute('aria-readonly')) !== 'true') editable.push(key);
  }
  return { headers: [...(await headerLabels(page))].sort(), editable: editable.sort() };
}

test.describe('[access] ops panel reflects effective access @full', () => {
  test('clerk (dave): hidden columns absent in grid, filters and drawer; read-only cells not editable', async ({ page }) => {
    await signIn(page, 'dave', 'ops');
    await page.goto(tableUrl());
    await expect(cell(page, 'apple', 'name')).toBeVisible();

    // grid: Notes is absent, Amount is read-only (lock), Name and City open editors
    await expect(header(page, 'Notes')).toHaveCount(0);
    await expect(cell(page, 'apple', 'notes')).toHaveCount(0);
    await expect(cell(page, 'apple', 'amount')).toHaveAttribute('aria-readonly', 'true');
    await expect(cell(page, 'apple', 'city')).not.toHaveAttribute('aria-readonly', 'true');
    // filters: the builder does not offer Notes
    await openBuilder(page);
    await addBuilderRow(page, { column: 'City' });
    const columns = await builderRow(page, 0).getByLabel(/^Condition \d+ column$/).locator('option').allInnerTexts();
    expect(columns).toContain('City');
    expect(columns).not.toContain('Notes');
    await page.keyboard.press('Escape');

    // a read-only cell opens no editor
    await cell(page, 'apple', 'amount').dblclick();
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);

    // record page (the detail): no Notes, Amount locked
    await page.goto(recordUrl(ws.rows.apple!));
    await expect(details(page).locator('[data-column="city"]')).toBeVisible();
    await expect(details(page).locator('[data-column="notes"]')).toHaveCount(0);
    await expect(details(page).getByRole('group', { name: /^Amount\s*Read-only$/ })).toHaveCount(1); // the field's label says so
  });

  test('approver (erin): approve offered, edit transitions not offered; forcing one via API is rejected', async () => {
    await requires('engine');
    test.fixme(true, 'needs the approval workflow fixture (Task 12 withWorkflow stub) and transition access (Track D)');
  });

  test('state column lock: a locked cell shows "Locked in the current state" on edit', async ({ page }) => {
    // Checks the message path by answering the save with the server's `state_locked` (so no engine is needed here; the
    // lock itself is Track D/K's and covered in their suites).
    await signIn(page, 'dave', 'ops');
    await page.route(/\/v1\/tables\/[^/]+\/rows\/[^/?]+$/, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'state_locked', message: 'Column is locked in this state' }) });
    });
    await page.goto(tableUrl());
    await cell(page, 'apple', 'city').dblclick();
    await page.getByLabel('Edit cell').fill('Mumbai');
    await page.keyboard.press('Enter');
    await expect(cell(page, 'apple', 'city')).toHaveAttribute('data-error', 'Locked in the current state');
  });

  test('view as clerk matches dave\'s own view (columns, editors, actions)', async ({ page, browser }) => {
    test.setTimeout(120_000);
    // dave's own view
    const daveCtx = await browser.newContext();
    const davePage = await daveCtx.newPage();
    await signIn(davePage, 'dave', 'ops');
    await davePage.goto(tableUrl());
    const own = await gridShape(davePage);
    await davePage.goto(recordUrl(ws.rows.apple!));
    await expect(details(davePage).locator('[data-column="city"]')).toBeVisible();
    const ownFields = await details(davePage).locator('[data-column]').evaluateAll((els) => els.map((e) => e.getAttribute('data-column')).sort());
    await daveCtx.close();

    // alice views as the role: same columns; every editor is off (the preview never writes)
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl());
    await expect(cell(page, 'apple', 'notes')).toBeVisible();
    const rowRequests: string[] = [];
    page.on('request', (r) => { if (/\/v1\/tables\/[^/]+\/rows\?/.test(r.url())) rowRequests.push(r.url()); });
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: 'Clerk', exact: true }).click();
    const banner = page.getByTestId('view-as-banner');
    await expect(banner).toContainText('Viewing as Clerk');
    await expect(banner.getByRole('button', { name: 'Exit' })).toBeVisible();
    await expect(cell(page, 'apple', 'notes')).toHaveCount(0);
    const shape = await gridShape(page);
    // dave's own grid really has editors (name, city) and a locked amount; the preview shows the same columns with none
    expect(own.editable).toEqual(['city', 'name']);
    expect(shape.headers).toEqual(own.headers);
    expect(shape.editable).toEqual([]);
    for (const key of own.editable) await expect(cell(page, 'apple', key)).toHaveAttribute('aria-readonly', 'true');
    // the row set itself is the subject's (fetched with viewAs)
    expect(rowRequests.some((u) => new URL(u).searchParams.get('viewAs') === `role:${ws.roleKey}`)).toBe(true);
    await expect(page.getByRole('button', { name: 'New row' })).toHaveCount(0);

    // the record page (opened from the grid, a client-side navigation) keeps the subject and shows the same fields
    await cell(page, 'apple', 'amount').click();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`/r/${ws.rows.apple}`));
    await expect(page.getByTestId('view-as-banner')).toContainText('Viewing as Clerk');
    await expect(details(page).locator('[data-column="city"]')).toBeVisible();
    const fields = await details(page).locator('[data-column]').evaluateAll((els) => els.map((e) => e.getAttribute('data-column')).sort());
    expect(fields).toEqual(ownFields);

    await page.getByTestId('view-as-banner').getByRole('button', { name: 'Exit' }).click();
    await expect(page.getByTestId('view-as-banner')).toHaveCount(0);
    await expect(details(page).locator('[data-column="notes"]')).toBeVisible();
  });

  test('view as a row-scoped role: rows outside the scope are absent, and alice\'s own saved filter on a hidden column survives', async ({ page }) => {
    test.setTimeout(120_000);
    const alice = await apiAs('alice');
    const key = 'punefolk';
    await alice.put(`/v1/workspaces/${ws.slug}/roles/${key}`, { name: 'Pune folk', description: null, permissions: [] });
    // only rows in Pune are visible to this role, and it cannot see Notes
    await alice.put(`/v1/tables/${ws.tableId}/access/${key}`, { actions: ['view'], scopes: { view: { '==': [{ var: 'row.city' }, 'Pune'] } } });
    await alice.put(`/v1/tables/${ws.tableId}/column-access`, [{ columnId: ws.columns.notes!.id, roleKey: key, level: 'hidden' }]);
    await signIn(page, 'alice', 'ops');
    // alice's own state filters on Notes (hidden for the subject)
    const encoded = encodeFilters([{ column: 'notes', op: 'is_not_empty' }]);
    const f = encodeURIComponent(encoded);
    await page.goto(`${tableUrl()}?f=${f}`);
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(cell(page, 'grape', 'name')).toBeVisible();
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: 'Pune folk', exact: true }).click();
    await expect(page.getByTestId('view-as-banner')).toContainText('Viewing as Pune folk');
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(cell(page, 'grape', 'name')).toHaveCount(0);
    // the pruned clause is announced, and leaving the preview restores alice's own state untouched
    await expect(page.getByRole('status').filter({ hasText: 'removed: column not available' })).toBeVisible();
    await page.getByTestId('view-as-banner').getByRole('button', { name: 'Exit' }).click();
    await expect(page.getByTestId('view-as-banner')).toHaveCount(0);
    await expect(cell(page, 'grape', 'name')).toBeVisible();
    expect(new URL(page.url()).searchParams.get('f')).toBe(encoded);
  });

  test('a filter and a sort changed during a preview stay local: no URL change, no saved state, no views menu', async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl());
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    const puts: string[] = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && /\/user-state/.test(r.url())) puts.push(r.url()); });
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: 'Clerk', exact: true }).click();
    await expect(page.getByTestId('view-as-banner')).toContainText('Viewing as Clerk');
    await expect(viewsMenu(page)).toHaveCount(0);
    const before = new URL(page.url()).search;

    const sortButton = header(page, 'Amount').locator('button[data-slot="sort-button"]');
    await sortButton.click();
    await sortButton.click(); // descending
    await expect.poll(() => gridRowNames(page)).toEqual(['grape', 'apple']);
    await openBuilder(page);
    await addBuilderRow(page, { column: 'City', value: 'Pune' });
    await closeBuilder(page);
    await expect(cell(page, 'grape', 'name')).toHaveCount(0); // the preview filter applies
    await page.waitForTimeout(1_500); // longer than any save delay
    expect(new URL(page.url()).search).toBe(before);
    expect(puts).toEqual([]);

    await page.getByTestId('view-as-banner').getByRole('button', { name: 'Exit' }).click();
    await expect(cell(page, 'grape', 'name')).toBeVisible(); // alice's own state is untouched
    expect(new URL(page.url()).search).toBe(before);
  });

  test('view as a member is also offered; a caller without manage_access has no control', async ({ page }) => {
    await signIn(page, 'dave', 'ops');
    await page.goto(tableUrl());
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(page.getByRole('button', { name: 'View as' })).toHaveCount(0);

    await page.context().clearCookies();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl());
    const rowRequests: string[] = [];
    page.on('request', (r) => { if (/\/v1\/tables\/[^/]+\/rows\?/.test(r.url())) rowRequests.push(r.url()); });
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: nameRe('dave') }).click();
    await expect(page.getByTestId('view-as-banner')).toContainText(`Viewing as ${nameFor('dave')}`);
    await expect(cell(page, 'apple', 'notes')).toHaveCount(0);
    await expect.poll(() => rowRequests.some((u) => new URL(u).searchParams.get('viewAs') === `user:${USER_ID.dave}`)).toBe(true);
  });

  test('"Why?" explains a hidden column', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl());
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: 'Clerk', exact: true }).click();
    await page.getByRole('button', { name: 'What changes' }).click();
    const hidden = page.locator('[data-hidden-column="notes"]');
    await expect(hidden).toContainText('Notes');
    await hidden.getByRole('button', { name: /^Why\?/ }).click();
    // the popover text is the server's reasons[].because for that column
    await expect(page.getByTestId('why-popover')).toBeVisible();
    await expect(page.getByTestId('why-popover')).not.toContainText('No reason was recorded');
  });

  test('view as never writes on the record page: no status transition, comment, assignee, attachment or follow controls', async ({ page }) => {
    const alice = await apiAs('alice');
    await alice.post(`/v1/tables/${ws.tableId}/rows/${ws.rows.apple}/comments`, { kind: 'comment', body: 'a comment by alice', mentions: [] });
    // a change to the column the clerk role cannot see: the preview's Activity must not reveal it
    const detail = await alice.get<{ row: { version: number } }>(`/v1/tables/${ws.tableId}/rows/${ws.rows.apple}`);
    await alice.patch(`/v1/tables/${ws.tableId}/rows/${ws.rows.apple}`, { values: { notes: 'secret-note-edit' }, expectedVersion: detail.row.version });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(ws.rows.apple!));
    await expect(page.getByRole('list', { name: 'Activity' })).toContainText('Notes'); // alice's own feed shows it
    // own view: alice can write
    await page.getByRole('tab', { name: /^Comments( \d+)?$/ }).click();
    await expect(page.getByLabel('Comment', { exact: true })).toBeVisible();
    await expect(page.getByTestId('comment-card').filter({ hasText: 'a comment by alice' }).getByRole('button', { name: 'Delete' })).toBeVisible();

    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: nameRe('dave') }).click();
    await expect(page.getByTestId('view-as-banner')).toContainText(`Viewing as ${nameFor('dave')}`);
    await expect(details(page).locator('[data-column="city"]')).toBeVisible();
    // the preview: no composer, comment card without edit or delete, assignees and follow disabled, no upload
    await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Note body')).toHaveCount(0);
    const card = page.getByTestId('comment-card').filter({ hasText: 'a comment by alice' });
    await expect(card).toBeVisible();
    await expect(card.getByRole('button', { name: 'Edit' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Delete' })).toHaveCount(0);
    await expect(page.getByTestId('assignees-row').getByRole('button', { name: /^Assignees:/ })).toBeDisabled();
    await expect(page.getByRole('button', { name: /^(Follow|Following)$/ })).toBeDisabled();
    await page.getByRole('tab', { name: /^Attachments( \d+)?$/ }).click();
    await expect(page.getByLabel('Attach a file')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Delete / })).toHaveCount(0);
    // every detail field is read-only
    await expect(details(page).locator('[data-column] button:enabled')).toHaveCount(0);
    // the activity feed and links honour the subject's hidden columns
    await page.getByRole('tab', { name: 'Activity', exact: true }).click();
    await expect(page.getByRole('list', { name: 'Activity' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Activity' })).not.toContainText('Notes');
    await expect(page.getByRole('list', { name: 'Activity' })).not.toContainText('secret-note-edit');
    await page.getByTestId('view-as-banner').getByRole('button', { name: 'Exit' }).click();
    await expect(page.getByRole('button', { name: 'View as' })).toBeFocused();
  });

  test('fails closed: when the explanation fails nothing is shown with the caller\'s own access (table and record)', async ({ page }) => {
    await page.route(/\/v1\/tables\/[^/]+\/explain$/, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'boom' }) }));
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl());
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: 'Clerk', exact: true }).click();
    const banner = page.getByTestId('view-as-banner');
    await expect(banner).toContainText('Viewing as Clerk');
    await expect(banner).toBeFocused();
    await expect(page.getByTestId('view-as-error')).toBeVisible();
    await expect(page.getByRole('grid')).toHaveCount(0);
    await expect(cell(page, 'apple', 'name')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New row' })).toHaveCount(0);

    // the record page keeps the subject: banner and Exit, no fields, composer or status controls
    await page.goto(recordUrl(ws.rows.apple!));
    await expect(page.getByTestId('view-as-error')).toHaveCount(0); // a reload forgets the subject
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByRole('button', { name: 'Clerk', exact: true }).click();
    await expect(page.getByTestId('view-as-banner')).toContainText('Viewing as Clerk');
    await expect(page.getByTestId('view-as-error')).toBeVisible();
    await expect(page.getByTestId('record-body')).toHaveCount(0);
    await expect(page.getByLabel('Comment', { exact: true })).toHaveCount(0);

    await page.getByTestId('view-as-banner').getByRole('button', { name: 'Exit' }).click();
    await expect(page.getByTestId('view-as-banner')).toHaveCount(0);
    await expect(details(page).locator('[data-column="notes"]')).toBeVisible();
  });
});
