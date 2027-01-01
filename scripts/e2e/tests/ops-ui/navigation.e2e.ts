import { expect, test } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { grantMemberView, makeEveryTypeTable, USER_ID } from '../../support/every-type-table';
import { requires } from '../../support/requires';
import { archiveFixtures } from '../../support/cleanup';

// track-g Task 3: sidebar modules → tables, module overview, search palette, notifications bell.
const OPS = `/${WORKSPACE.slug}`;
const workspaceNav = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: 'Workspace' });

test.afterEach(archiveFixtures);

test.describe('[ops-ui] navigation @full', () => {
  test('the page covers the whole screen so safe-area insets apply', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /viewport-fit=cover/);
  });

  test('an unknown path says "Page not found" and links back to My tasks', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/no/such/page`);
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await page.getByRole('link', { name: 'My tasks' }).click();
    await expect(page).toHaveURL(`${OPS}/tasks`);
  });

  test('sidebar lists modules → tables; collapse persists across reload', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS); // alice may own other workspaces (the access specs leave one): sign-in alone can land on the picker
    const nav = workspaceNav(page);
    const mod = nav.getByRole('button', { name: fx.moduleKey });
    const items = nav.getByRole('link', { name: 'items', exact: true }).and(page.locator(`[href$="/t/${fx.itemsId}"]`));
    await expect(items).toBeVisible();
    await mod.click();
    await expect(items).toBeHidden();
    await page.reload();
    await expect(mod).toBeVisible();
    await expect(items).toBeHidden();
    await mod.click(); // and it expands again
    await expect(items).toBeVisible();
  });

  test('sidebar has My tasks, Recent runs, Search, Notifications', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS); // alice may own other workspaces (the access specs leave one): sign-in alone can land on the picker
    const nav = workspaceNav(page);
    await expect(nav.getByRole('link', { name: 'My tasks' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Recent runs' })).toBeVisible();
    await expect(nav.getByRole('button', { name: /^Search/ })).toBeVisible();
    await expect(nav.getByRole('button', { name: /^Notifications/ })).toBeVisible();
  });

  test('module overview shows tables with row counts', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/m/${fx.moduleId}`);
    await expect(page.getByRole('row', { name: /items/ }).getByRole('cell').nth(1)).toHaveText('5');
    await expect(page.getByRole('row', { name: /vendors/ }).getByRole('cell').nth(1)).toHaveText('3');
  });

  test('search palette finds a row and opens its record page', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    // A unique title: earlier runs leave their own "Apple pie" rows in the shared workspace.
    const title = `Zebra ${Date.now().toString(36)}`;
    const api = await apiAs('alice');
    const row = await api.post<{ id: string }>(`/v1/tables/${fx.itemsId}/rows`, { values: { name: title } });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS); // alice may own other workspaces (the access specs leave one): sign-in alone can land on the picker
    await workspaceNav(page).getByTestId('open-search').click();
    await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible();
    await page.getByPlaceholder('Search records…').fill(title);
    await page.getByRole('option', { name: new RegExp(title) }).click();
    await expect(page).toHaveURL(new RegExp(`/t/${fx.itemsId}/r/${row.id}`));
  });

  test('a new notification appears in the bell without reload', async ({ page }) => {
    await requires('collab');
    await signIn(page, 'carol', 'ops');
    await page.goto(OPS);
    const bell = workspaceNav(page).getByRole('button', { name: /Notifications/ });
    await expect(bell).toBeVisible();
    // start from a clean bell: earlier runs may have left unread notifications for carol
    await (await apiAs('carol')).post('/v1/notifications/read', { all: true });
    await page.reload();
    await expect(bell).toBeVisible();
    // the count badge only: the collapsed sidebar adds an aria-hidden dot with the same classes
    const badge = bell.locator('span.rounded-full:not([aria-hidden])');
    await expect(badge).toHaveCount(0);
    // A P endpoint as alice: a comment mentioning carol. Wired against P's contract when it merges (Task 18 gate).
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    await grantMemberView(fx);
    await api.post(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}/comments`, { kind: 'comment', body: 'Please look, @carol', mentions: [USER_ID.carol] });
    await expect(badge).toHaveText('1', { timeout: 5000 });
  });

  test('a table carol cannot view is not in her sidebar', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    const api = await apiAs('alice');
    await signIn(page, 'carol', 'ops');
    await page.goto(OPS); // carol may be in other workspaces (earlier specs invite her): sign-in alone can land on the picker
    const nav = workspaceNav(page);
    const link = (id: string) => nav.locator(`a[href$="/t/${id}"]`);
    await expect(link(fx.itemsId)).toBeVisible();
    await expect(link(fx.vendorsId)).toBeVisible();

    // Restrict vendors for the member role: a table grant replaces the module default, and this one has no view.
    await api.put(`/v1/tables/${fx.vendorsId}/access/member`, { actions: ['comment'], scopes: {} });
    await page.reload();
    await expect(link(fx.itemsId)).toBeVisible();
    await expect(link(fx.vendorsId)).toHaveCount(0);
  });
});
