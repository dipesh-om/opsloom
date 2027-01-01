import { expect, test, type Page } from '@playwright/test';
import { decodeFilters, encodeFilters, type FilterClause, type PutUserTableStateRequest, type UserTableState, type ViewDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { applyCheckboxFilter, applyListFilter, cell, chip, gridRowNames, header, headerLabels, viewsMenu } from '../../support/grid';
import { grantColumns, grantMemberView, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// track-g Task 9: the view state lives in the URL and in the caller's saved state; Back/Forward step through it.
// Default order is newest first: cherry, Apple pie, banana, grape, apple.
const ALL = ['cherry', 'Apple pie', 'banana', 'grape', 'apple'];
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const filtersInUrl = (page: Page): FilterClause[] => decodeFilters(new URL(page.url()).searchParams.get('f') ?? '[]');
const stageIn = (v: string[]): FilterClause => ({ column: 'stage', op: 'in', value: v });
const EMPTY_STATE: PutUserTableStateRequest = { filters: [], sort: null, search: null, columns: [], groupBy: null, viewId: null };

async function openGrid(page: Page, fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice', query = '') {
  await signIn(page, user, 'ops');
  await page.goto(`${tableUrl(fx.itemsId)}${query}`);
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}
const savedState = async (fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice') =>
  (await apiAs(user)).get<UserTableState | null>(`/v1/tables/${fx.itemsId}/user-state`);

test.afterEach(archiveFixtures);

test.describe('[ops-ui] filter persistence @full', () => {
  test('filters persist after reload (URL)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await page.reload();
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
  });

  test('filters persist after navigating away and back (user state, the v2 reset bug)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    const nav = page.getByRole('navigation', { name: 'Workspace' });
    await nav.getByRole('link', { name: 'My tasks' }).click();
    await expect(page).toHaveURL(/\/tasks$/);
    await nav.getByRole('link', { name: 'items', exact: true }).and(page.locator(`[href$="/t/${fx.itemsId}"]`)).click();
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    expect(await filtersInUrl(page)).toEqual([stageIn(['a'])]);
    // and it is really stored, so a fresh page load with no URL state gets it too
    await expect.poll(async () => (await savedState(fx))?.filters).toEqual([stageIn(['a'])]);
    await page.goto(tableUrl(fx.itemsId));
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
  });

  test('a shared URL overrides the recipient’s own state, without replacing it', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    const carol = await apiAs('carol');
    await carol.put(`/v1/tables/${fx.itemsId}/user-state`, { ...EMPTY_STATE, filters: [stageIn(['b'])] });
    await signIn(page, 'carol', 'ops');
    await page.goto(`${tableUrl(fx.itemsId)}?f=${encodeURIComponent(encodeFilters([stageIn(['a'])]))}`);
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await page.waitForTimeout(1500); // absence check: longer than the save delay
    expect((await savedState(fx, 'carol'))?.filters).toEqual([stageIn(['b'])]);
    // her own table page, no URL state: her own state
    await page.goto(tableUrl(fx.itemsId));
    await expect(chip(page, 'Stage is any of Beta')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['grape']);
  });

  test('back and forward step through filter and sort changes and show the right rows', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    const sortButton = header(page, 'Amount').locator('button[data-slot="sort-button"]');
    await sortButton.click();
    await expect.poll(() => gridRowNames(page)).toEqual(['apple', 'Apple pie']);
    await sortButton.click();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await applyCheckboxFilter(page, 'Done', 'is_true');
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);

    await page.goBack();
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await page.goBack(); // sort asc
    await expect.poll(() => gridRowNames(page)).toEqual(['apple', 'Apple pie']);
    await page.goBack(); // no sort
    await expect(page).not.toHaveURL(/[?&]s=/);
    await page.goBack(); // no filter
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
    for (let i = 0; i < 4; i++) await page.goForward();
    await expect(page.getByTestId('filter-chip')).toHaveCount(2);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await expect(page).toHaveURL(/[?&]s=amount/);
  });

  test('[access] a URL clause on a hidden column is dropped with a notice, also when it has no chip', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', notes: 'hidden' });
    const filters: FilterClause[] = [{ column: 'notes', op: 'is_empty' }, stageIn(['a'])];
    await openGrid(page, fx, 'carol', `?f=${encodeURIComponent(encodeFilters(filters))}`);
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await expect(page.getByRole('status').filter({ hasText: '1 filter was removed: column not available' })).toBeVisible();
    expect(await filtersInUrl(page)).toEqual([stageIn(['a'])]);
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await page.getByRole('button', { name: 'Dismiss notice' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'removed' })).toHaveCount(0);
  });

  test('[access] only hidden-column clauses: no chip, still a notice, and the grid shows every row', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', notes: 'hidden' });
    const filters: FilterClause[] = [{ column: 'notes', op: 'is_empty' }, { column: 'notes', op: 'is_not_empty' }];
    await openGrid(page, fx, 'carol', `?f=${encodeURIComponent(encodeFilters(filters))}`);
    await expect(page.getByRole('status').filter({ hasText: '2 filters were removed: column not available' })).toBeVisible();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
    expect(new URL(page.url()).searchParams.get('f')).toBeNull();
  });

  test('sort and search from the saved state, and a sort change is saved', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    await api.put(`/v1/tables/${fx.itemsId}/user-state`, { ...EMPTY_STATE, sort: { column: 'amount', dir: 'desc' }, search: 'apple' });
    await openGrid(page, fx); // no URL state
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    expect(new URL(page.url()).searchParams.get('s')).toBe('amount:desc');
    expect(new URL(page.url()).searchParams.get('q')).toBe('apple');
    await page.reload();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await header(page, 'Amount').locator('button[data-slot="sort-button"]').click(); // desc → none
    await expect.poll(async () => (await savedState(fx))?.sort ?? null).toBeNull();
    expect((await savedState(fx))?.search).toBe('apple');
  });

  test('column layout persists across reload and navigation, next to the state', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await header(page, 'Notes').hover();
    await page.getByRole('button', { name: 'Notes column menu' }).click();
    await page.getByRole('menuitem', { name: 'Hide column' }).click();
    await expect(header(page, 'Notes')).toHaveCount(0);
    await expect
      .poll(async () => {
        const st = await savedState(fx);
        return !!st && st.filters.length === 1 && st.columns.some((c) => c.key === 'notes' && c.hidden);
      })
      .toBe(true);
    const labels = await headerLabels(page);
    await page.reload();
    await expect(header(page, 'Amount')).toBeVisible();
    expect(await headerLabels(page)).toEqual(labels);
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
  });

  test('view V with everything cleared stays cleared on reload, Back and Forward', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const view = await api.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, {
      name: 'Alpha only',
      scope: 'personal',
      filters: [stageIn(['a'])],
      sort: null,
      search: null,
      columns: [],
    });
    await openGrid(page, fx, 'alice', `?v=${view.id}`); // v alone expands to the view
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect(viewsMenu(page)).toHaveText('Alpha only');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
    await expect(page.getByText('Unsaved')).toBeVisible();
    await page.reload();
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
    await expect(viewsMenu(page)).toHaveText('Alpha only');
    await page.goBack();
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    await page.goForward();
    await expect(page.getByTestId('filter-chip')).toHaveCount(0);
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
  });
});

test.describe('[ops-ui] leaving the table @full', () => {
  const sortAsc = { column: 'amount', dir: 'asc' };
  async function openBySidebarLink(page: Page, fx: EveryTypeTable) {
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/tasks`);
    const link = page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'items', exact: true }).and(page.locator(`[href$="/t/${fx.itemsId}"]`));
    await link.click();
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    return link;
  }

  test('Back and Forward inside the table: the saved state follows what is shown', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openBySidebarLink(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await header(page, 'Amount').locator('button[data-slot="sort-button"]').click();
    await expect.poll(async () => (await savedState(fx))?.sort).toEqual(sortAsc); // saved, so the Back below is not swallowed by the debounce
    await page.goBack();
    await expect(page).not.toHaveURL(/[?&]s=/);
    await expect.poll(async () => (await savedState(fx))?.sort ?? null).toBeNull();
    expect((await savedState(fx))?.filters).toEqual([stageIn(['a'])]);
    await page.goForward();
    await expect.poll(async () => (await savedState(fx))?.sort).toEqual(sortAsc);
  });

  test('Back out of the table (from a page reached by link) does not wipe the saved state', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    await api.put(`/v1/tables/${fx.itemsId}/user-state`, { ...EMPTY_STATE, filters: [stageIn(['a'])] });
    const link = await openBySidebarLink(page, fx); // the saved filter opens as this entry's state
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await header(page, 'Amount').locator('button[data-slot="sort-button"]').click();
    await expect.poll(async () => (await savedState(fx))?.sort).toEqual(sortAsc);
    await page.goBack(); // within the table
    await expect.poll(async () => (await savedState(fx))?.sort ?? null).toBeNull();
    await page.goBack(); // out of the table, to the page it was opened from
    await expect(page).toHaveURL(/\/tasks$/);
    await page.waitForTimeout(1500); // absence check: longer than the save delay
    expect((await savedState(fx))?.filters).toEqual([stageIn(['a'])]);
    await link.click();
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
  });
});

test.describe('[ops-ui] user state saves @full', () => {
  test('a layout change is a full PUT of the last saved state with only the columns changed', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const saved: PutUserTableStateRequest = { ...EMPTY_STATE, filters: [stageIn(['a'])], sort: { column: 'amount', dir: 'desc' }, search: 'apple' };
    await api.put(`/v1/tables/${fx.itemsId}/user-state`, saved);
    const bodies: PutUserTableStateRequest[] = [];
    page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().endsWith(`/tables/${fx.itemsId}/user-state`)) bodies.push(req.postDataJSON() as PutUserTableStateRequest);
    });
    // a shared link with other filters is open: it must not leak into the saved state
    await signIn(page, 'alice', 'ops');
    await page.goto(`${tableUrl(fx.itemsId)}?f=${encodeURIComponent(encodeFilters([stageIn(['b'])]))}`);
    await expect(cell(page, 'grape', 'name')).toBeVisible();
    await header(page, 'Notes').hover();
    await page.getByRole('button', { name: 'Notes column menu' }).click();
    await page.getByRole('menuitem', { name: 'Hide column' }).click();
    await expect.poll(() => bodies.length).toBeGreaterThan(0);
    const last = bodies[bodies.length - 1]!;
    expect(last.filters).toEqual(saved.filters);
    expect(last.sorts).toEqual([saved.sort]); // a list sends `sorts` (one of sort / sorts per request)
    expect(last.search).toBe('apple');
    expect(last.columns.some((c) => c.key === 'notes' && c.hidden)).toBe(true);
  });

  test('nothing is saved while the saved state could not be read', async ({ page }) => {
    test.setTimeout(90_000);
    const fx = await makeEveryTypeTable();
    let puts = 0;
    await page.route(`**/v1/tables/${fx.itemsId}/user-state`, async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'boom' }) });
      puts++;
      return route.continue();
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible({ timeout: 30_000 });
    await applyListFilter(page, 'Stage', ['Alpha']);
    await header(page, 'Notes').hover();
    await page.getByRole('button', { name: 'Notes column menu' }).click();
    await page.getByRole('menuitem', { name: 'Hide column' }).click();
    await expect(header(page, 'Notes')).toHaveCount(0);
    await page.waitForTimeout(1500);
    expect(puts).toBe(0);
    expect(await savedState(fx)).toBeNull();
  });

  test('a saved view the caller can no longer read is dropped from the save and the save retried once', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const view = await api.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, { name: 'V', scope: 'personal', filters: [], sort: null, search: null, columns: [] });
    await api.put(`/v1/tables/${fx.itemsId}/user-state`, { ...EMPTY_STATE, viewId: view.id, search: 'apple' });
    const bodies: PutUserTableStateRequest[] = [];
    await page.route(`**/v1/tables/${fx.itemsId}/user-state`, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      const body = route.request().postDataJSON() as PutUserTableStateRequest;
      bodies.push(body);
      if (bodies.length === 1) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'not_found', message: 'Not found' }) });
      return route.continue();
    });
    await openGrid(page, fx);
    await header(page, 'Notes').hover();
    await page.getByRole('button', { name: 'Notes column menu' }).click();
    await page.getByRole('menuitem', { name: 'Hide column' }).click();
    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies[0]!.viewId).toBe(view.id);
    expect(bodies[1]!.viewId).toBeNull();
    expect({ ...bodies[1], viewId: view.id }).toEqual(bodies[0]);
    expect(bodies[1]!.search).toBe('apple');
  });
});
