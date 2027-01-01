import { expect, test, type Page } from '@playwright/test';
import type { FilterClause, ViewDTO } from '@wb/types';
import { PlatformHttpError } from '@wb/core/platform/client';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { addBuilderRow, applyListFilter, cell, chip, gridRowNames, header, openViewsMenu, saveViewAs, selectView, settleAfterOverlay, viewsMenu } from '../../support/grid';
import { grantColumns, grantMemberView, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// track-g Task 9: saved views (personal and shared) from the views menu.
// Default order is newest first: cherry, Apple pie, banana, grape, apple.
const ALL = ['cherry', 'Apple pie', 'banana', 'grape', 'apple'];
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;

async function openGrid(page: Page, fx: EveryTypeTable, user: 'alice' | 'carol' = 'alice') {
  await signIn(page, user, 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await expect(cell(page, 'apple', 'name')).toBeVisible();
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] saved views @full', () => {
  // OPS-UNSAVED-BADGE-OFFSCREEN-390: at 390 the page header (title, views menu with a long view name, Unsaved badge) is wider than the screen and the badge sits at x 440.
  for (const touch of [false, true]) {
    test.describe(touch ? 'on a touch phone' : 'with a mouse', () => {
      if (touch) test.use({ hasTouch: true, isMobile: true });
      for (const { name, widths } of [
        { name: 'Alphas that are waiting for the vendor', widths: [320, 360, 390] },
        { name: 'Mine', widths: [320, 360] },
      ]) {
        test(`the Unsaved badge stays on screen and the views menu keeps its label for "${name}" at ${widths.join(', ')} (${touch ? 'touch phone' : 'mouse'})`, async ({ page }) => {
          const fx = await makeEveryTypeTable();
          await openGrid(page, fx);
          await applyListFilter(page, 'Stage', ['Alpha']);
          await saveViewAs(page, name);
          const id = new URL(page.url()).searchParams.get('v');
          expect(id).toBeTruthy();
          for (const width of widths) {
            await page.setViewportSize({ width, height: 844 });
            await page.goto(`${tableUrl(fx.itemsId)}?v=${id}&q=zzz`);
            const badge = page.getByText('Unsaved', { exact: true });
            await expect(badge).toBeVisible();
            const box = (await badge.boundingBox())!;
            expect(box.x + box.width, `the badge is inside the ${width} px window`).toBeLessThanOrEqual(width);
            expect(await page.locator('[data-slot=page-header]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `the page header does not overflow at ${width}`).toBe(true);
            const trigger = (await page.getByTestId('views-menu').boundingBox())!;
            expect(trigger.width, `the views menu is not squeezed to its chevron at ${width}`).toBeGreaterThanOrEqual(44);
            await expect(page.getByTestId('views-menu')).toHaveAttribute('title', name);
            if (touch) {
              // a touch phone has bigger back link and sidebar trigger (44 px): the header must still fit, and every control keeps a 44 px target
              const viewAs = (await page.getByRole('button', { name: 'View as' }).boundingBox())!;
              expect(viewAs.width, `View as is a 44 px target at ${width}`).toBeGreaterThanOrEqual(44);
              expect(viewAs.height).toBeGreaterThanOrEqual(44);
              expect(trigger.height, `the views menu is a 44 px target at ${width}`).toBeGreaterThanOrEqual(44);
            }
          }
        });
      }
    });
  }

  // M2's look of wb#834: the header gives the missing width to the title crumb and the views group in proportion, so a short view name or a short title let the Unsaved badge run past the window. The title crumb must give way, at any title length.
  test.describe('on a touch phone, whatever the table title and the view name', () => {
    test.use({ hasTouch: true, isMobile: true });
    for (const title of ['Work orders', 'SLA policies', 'Maintenance requests']) {
      test(`"${title}": the Unsaved mark stays inside the window and the view name keeps letters at 320 to 390`, async ({ page }) => {
        test.setTimeout(240_000); // 3 view names x 4 widths = 12 page loads
        const fx = await makeEveryTypeTable();
        const api = await apiAs('alice');
        await api.patch(`/v1/tables/${fx.itemsId}`, { name: title });
        const names = ['Mine', 'Open this week', 'Alphas that are waiting for the vendor today'];
        const ids: string[] = [];
        for (const name of names) ids.push((await api.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, { name, scope: 'personal', filters: [], sort: null, search: null, columns: [] })).id);
        await signIn(page, 'alice', 'ops');
        for (const [i, id] of ids.entries()) {
          for (const width of [320, 344, 360, 390]) {
            await page.setViewportSize({ width, height: 844 });
            await page.goto(`${tableUrl(fx.itemsId)}?v=${id}&q=zzz`);
            const trigger = page.getByTestId('views-menu');
            await expect(trigger).toBeVisible();
            const group = trigger.locator('xpath=..');
            const badge = group.locator('xpath=./*[last()]');
            await expect(badge).toHaveText(/Unsaved|^$/);
            const at = `"${title}" / "${names[i]}" at ${width}`;
            const b = (await badge.boundingBox())!;
            expect(b.x + b.width, `the Unsaved mark is inside the window: ${at}`).toBeLessThanOrEqual(width);
            const t = (await trigger.boundingBox())!;
            expect(t.width, `the view name keeps a few letters: ${at}`).toBeGreaterThanOrEqual(80);
            if (names[i] === 'Mine') expect(await trigger.locator('span').first().evaluate((el) => el.scrollWidth <= el.clientWidth), `a short view name is shown whole: ${at}`).toBe(true);
            if (width < 360) expect(b.width, `below 360 the mark is a dot: ${at}`).toBeLessThanOrEqual(24);
            expect(await page.locator('[data-slot=page-header]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `the header does not overflow: ${at}`).toBe(true);
          }
        }
      });
    }
  });

  // wb#834 reviewer: with Unsaved OFF the group had no floor, so a short view name next to a long table title ran past the window (right border and chevron cut).
  test('with nothing unsaved a short view name next to a long table title stays inside the window', async ({ browser }) => {
    test.setTimeout(240_000);
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const id = (await api.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, { name: 'Mine', scope: 'personal', filters: [], sort: null, search: null, columns: [] })).id;
    for (const [touch, widths] of [[true, [320, 344, 360]], [false, [320]]] as const) {
      const ctx = await browser.newContext({ hasTouch: touch, isMobile: touch, viewport: { width: 390, height: 844 } });
      const page = await ctx.newPage();
      await signIn(page, 'alice', 'ops');
      for (const title of ['Maintenance requests', 'Purchase orders']) {
        await api.patch(`/v1/tables/${fx.itemsId}`, { name: title });
        for (const width of widths) {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(`${tableUrl(fx.itemsId)}?v=${id}`);
          const trigger = page.getByTestId('views-menu');
          await expect(trigger).toBeVisible();
          const at = `"${title}" / Mine at ${width} (${touch ? 'touch' : 'mouse'})`;
          const t = (await trigger.boundingBox())!;
          expect(t.x + t.width, `the views menu is inside the window: ${at}`).toBeLessThanOrEqual(width);
          expect(t.width, `the views menu keeps its floor: ${at}`).toBeGreaterThanOrEqual(80);
          expect(await page.locator('[data-slot=page-header]').evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `the header does not overflow: ${at}`).toBe(true);
        }
      }
      await ctx.close();
    }
  });

  test('a personal view restores its filters and sort; changing it shows Unsaved and Save changes updates it', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await applyListFilter(page, 'Stage', ['Alpha']);
    await header(page, 'Amount').locator('button[data-slot="sort-button"]').click();
    await expect.poll(() => gridRowNames(page)).toEqual(['apple', 'Apple pie']);
    await saveViewAs(page, 'Alphas by amount');
    await expect(page.getByText('Unsaved')).toHaveCount(0);

    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page.getByText('Unsaved')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).not.toEqual(['apple', 'Apple pie']);
    await selectView(page, 'Alphas by amount');
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['apple', 'Apple pie']);

    // Save changes stores the new state in the same view
    await page.getByRole('button', { name: 'Clear all' }).click();
    const menu = await openViewsMenu(page);
    await menu.getByRole('menuitem', { name: 'Save changes' }).click();
    await expect(page.getByText('Unsaved')).toHaveCount(0);
    const api = await apiAs('alice');
    await expect
      .poll(async () => (await api.get<ViewDTO[]>(`/v1/tables/${fx.itemsId}/views`)).find((v) => v.name === 'Alphas by amount')?.filters)
      .toEqual([]);
  });

  test('a personal default view applies on a table with no saved state', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    await api.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, {
      name: 'Beta default',
      scope: 'personal',
      filters: [{ column: 'stage', op: 'in', value: ['b'] }],
      sort: null,
      search: null,
      columns: [],
      isDefault: true,
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(chip(page, 'Stage is any of Beta')).toBeVisible();
    await expect.poll(() => gridRowNames(page)).toEqual(['grape']);
    await expect(viewsMenu(page)).toHaveText('Beta default');
    await selectView(page, 'Beta default');
    const menu = await openViewsMenu(page);
    await menu.getByRole('menuitem', { name: 'All rows (no view)' }).click();
    await expect.poll(() => gridRowNames(page)).toEqual(ALL);
  });

  test('closing a dialog opened from the views menu gives focus back to the views button', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx, 'alice');
    await applyListFilter(page, 'Stage', ['Alpha']);
    await saveViewAs(page, 'Alphas');
    for (const [item, title] of [['Save as new view…', 'Save as new view'], ['Rename…', 'Rename view'], ['Delete…', 'Delete view']] as const) {
      const menu = await openViewsMenu(page);
      await menu.getByRole('menuitem', { name: item }).click();
      const dialog = page.getByRole('dialog', { name: title });
      await expect(dialog).toBeVisible();
      // Wait for the closing menu to leave the page: until then its own focus restore hides a dialog that drops focus. By CSS: an open dialog hides the menu from getByRole.
      await expect(page.locator('[role="menu"]')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(viewsMenu(page), title).toBeFocused();
    }
  });

  test('a shared view saved by an admin is listed for a member, who cannot create shared views', async ({ page, browser }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    await openGrid(page, fx, 'alice');
    await applyListFilter(page, 'Stage', ['Alpha']);
    await saveViewAs(page, 'Team alphas', { scope: 'shared' });

    const ctx = await browser.newContext();
    const carolPage = await ctx.newPage();
    await openGrid(carolPage, fx, 'carol');
    const menu = await openViewsMenu(carolPage);
    await expect(menu.getByRole('menuitemradio', { name: /^Team alphas/ })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Save as new view…' }).click();
    const dialog = carolPage.getByRole('dialog', { name: 'Save as new view' });
    await expect(dialog.getByRole('radio', { name: /^Shared/ })).toBeDisabled();
    await carolPage.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await settleAfterOverlay(carolPage, { focusTrigger: true }); // Radix: dialog exit finished, body pointer-events restored, focus back on the trigger
    await selectView(carolPage, 'Team alphas');
    await expect.poll(() => gridRowNames(carolPage)).toEqual(['Apple pie', 'apple']);
    await ctx.close();
  });

  // The server prunes hidden-column clauses from every view it returns, so the client never holds one.
  // (Known gap, for Track B: a restricted viewer's Save changes overwrites the stored filter list.)
  test('[access] a view with a clause on a column the viewer cannot see is not "Unsaved", and Save changes sends only visible clauses', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    const hidden: FilterClause = { column: 'notes', op: 'is_empty' };
    const stage: FilterClause = { column: 'stage', op: 'in', value: ['a'] };
    const carolApi = await apiAs('carol');
    const view = await carolApi.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, { name: 'Mine', scope: 'personal', filters: [hidden, stage], sort: null, search: null, columns: [] });
    await grantColumns(fx, { role: 'member', notes: 'hidden' });
    await signIn(page, 'carol', 'ops');
    await page.goto(`${tableUrl(fx.itemsId)}?v=${view.id}`);
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect(viewsMenu(page)).toHaveText('Mine');
    await expect(page.getByText('Unsaved')).toHaveCount(0);
    await addBuilderRow(page, { column: 'Amount', op: 'is greater than', value: '15' });
    await expect(page.getByText('Unsaved')).toBeVisible();
    const menu = await openViewsMenu(page);
    await menu.getByRole('menuitem', { name: 'Save changes' }).click();
    await expect(page.getByText('Unsaved')).toHaveCount(0);
    await expect
      .poll(async () => (await carolApi.get<ViewDTO[]>(`/v1/tables/${fx.itemsId}/views`)).find((v) => v.id === view.id)?.filters)
      // TODO(Track B): this locks in the overwrite gap; once the server merges clauses the viewer cannot see, expect them here too.
      .toEqual([stage, { column: 'amount', op: 'gt', value: 15 }]);
  });

  test('[access] choosing a shared view with a clause on a hidden column shows only the visible clauses', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    const alice = await apiAs('alice');
    await alice.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, {
      name: 'Shared mixed',
      scope: 'shared',
      filters: [{ column: 'notes', op: 'is_empty' }, { column: 'stage', op: 'in', value: ['a'] }],
      sort: null,
      search: null,
      columns: [],
    });
    await grantColumns(fx, { role: 'member', notes: 'hidden' });
    await openGrid(page, fx, 'carol');
    await selectView(page, 'Shared mixed');
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
    await expect(page.getByText('Unsaved')).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('f')).not.toContain('notes');
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
  });

  test('a failing "Set as default" shows its error next to the menu', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const alice = await apiAs('alice');
    const view = await alice.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, { name: 'Plain', scope: 'personal', filters: [], sort: null, search: null, columns: [] });
    await page.route('**/v1/views/*', (route) =>
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'forbidden', message: 'You may not change this view' }) })
        : route.continue(),
    );
    await signIn(page, 'alice', 'ops');
    await page.goto(`${tableUrl(fx.itemsId)}?v=${view.id}`);
    await expect(viewsMenu(page)).toHaveText('Plain');
    const menu = await openViewsMenu(page);
    await menu.getByRole('menuitem', { name: 'Set as default' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'You may not change this view' })).toBeVisible();
  });

  test('[access] the server refuses to save a view with a clause on a column the caller cannot see', async () => {
    const fx = await makeEveryTypeTable();
    await grantMemberView(fx);
    const carolApi = await apiAs('carol');
    const view = await carolApi.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, { name: 'Mine', scope: 'personal', filters: [], sort: null, search: null, columns: [] });
    await grantColumns(fx, { role: 'member', notes: 'hidden' });
    const err = await carolApi
      .patch(`/v1/views/${view.id}`, { name: 'Mine', scope: 'personal', isDefault: false, filters: [{ column: 'notes', op: 'is_empty' }], sort: null, search: null, columns: [], groupBy: null })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformHttpError);
    expect((err as PlatformHttpError).code).toBe('hidden_column');
  });

  test('a failing "Save changes" offers "Save as new view", which opens the save dialog', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const alice = await apiAs('alice');
    const view = await alice.post<ViewDTO>(`/v1/tables/${fx.itemsId}/views`, { name: 'Shared one', scope: 'shared', filters: [], sort: null, search: null, columns: [] });
    await page.route('**/v1/views/*', (route) =>
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ code: 'hidden_column', message: 'A filter uses a column you cannot see' }) })
        : route.continue(),
    );
    await signIn(page, 'alice', 'ops');
    await page.goto(`${tableUrl(fx.itemsId)}?v=${view.id}`);
    await expect(viewsMenu(page)).toHaveText('Shared one');
    await applyListFilter(page, 'Stage', ['Alpha']);
    const menu = await openViewsMenu(page);
    await menu.getByRole('menuitem', { name: 'Save changes' }).click();
    const alert = page.getByRole('alert').filter({ hasText: 'A filter uses a column you cannot see' });
    await expect(alert).toBeVisible();
    await alert.getByRole('button', { name: 'Save as new view' }).click();
    const dialog = page.getByRole('dialog', { name: 'Save as new view' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('View name').fill('Copy');
    await dialog.getByRole('button', { name: 'Save view' }).click();
    await expect(viewsMenu(page)).toHaveText('Copy');
    await expect(chip(page, 'Stage is any of Alpha')).toBeVisible();
  });

  // S10: every form dialog has [Cancel] [Primary]; the save dialog used to offer only the corner close
  test('the "Save as new view" dialog has a Cancel button that closes it without saving', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    const menu = await openViewsMenu(page);
    await menu.getByRole('menuitem', { name: 'Save as new view…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Save as new view' });
    await dialog.getByLabel('View name').fill('Never saved');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    const reopened = await openViewsMenu(page);
    await expect(reopened.getByRole('menuitemradio', { name: /^Never saved/ })).toHaveCount(0);
  });
});
