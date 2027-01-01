import { expect, test, type Locator, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { createTable } from '../../support/factory';
import type { TableDTO } from '@wb/types';

// With a coarse pointer the sidebar's waiting-count badge is the same 20 px pill as with a mouse; only its hit area is larger (as high as
// the row, 48 px wide: what the name leaves free), so neighbouring rows' badges never overlap and a tap lands on the table it is on.
const OPS = `/${WORKSPACE.slug}`;
type Box = { x: number; y: number; width: number; height: number };
const box = async (l: Locator): Promise<Box> => {
  const b = await l.boundingBox();
  if (!b) throw new Error('no box');
  return b;
};
const apart = (a: Box, b: Box) => a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
const settled = (l: Locator) =>
  expect.poll(async () => { const a = await l.boundingBox(); await l.page().evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); const b = await l.boundingBox(); return !!a && !!b && a.x === b.x && a.y === b.y; }).toBe(true);

async function twoTables(page: Page) {
  const api = await apiAs('alice');
  const first = await createTable(api, { ws: WORKSPACE.slug, columns: [{ key: 'name', label: 'Name', type: 'text' }], name: 'touch-a' });
  const second = await api.post<TableDTO>(`/v1/modules/${first.moduleId}/tables`, { key: `${first.key}_b`, name: 'touch-b' });
  await page.route(/\/v1\/workspaces\/[^/]+\/my-tasks(\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [[first.id, 3], [second.id, 12]].flatMap(([tableId, n]) => Array.from({ length: n as number }, () => ({ run: { tableId }, transitions: [] }))), nextCursor: null } }),
  );
  return { moduleId: first.moduleId, a: first.id, b: second.id };
}

test.afterEach(archiveFixtures);

for (const [label, size] of [['phone 390, menu open', { width: 390, height: 800 }], ['tablet 1024', { width: 1024, height: 800 }]] as const) {
  test.describe(`[ops-ui] sidebar badges on touch: ${label} @full`, () => {
    test.use({ viewport: size, hasTouch: true });

    async function open(page: Page) {
      const t = await twoTables(page);
      await signIn(page, 'alice', 'ops');
      await page.goto(`${OPS}/m/${t.moduleId}`);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'the context has a coarse pointer').toBe(true);
      if (size.width < 768) await page.getByRole('button', { name: 'Open menu' }).first().click();
      const nav = page.getByRole('navigation', { name: 'Workspace' });
      const row = (id: string) => nav.locator(`[data-sidebar="menu-sub-button"][href$="/t/${id}"]`).locator('xpath=ancestor::li[1]');
      await expect(row(t.a)).toBeVisible();
      await row(t.b).scrollIntoViewIfNeeded(); // the fixture module comes last in a populated sidebar, below the fold: bring its rows into view before measuring or tapping
      await expect(row(t.a).getByTestId('table-waiting')).toBeVisible(); await expect(row(t.b).getByTestId('table-waiting')).toBeVisible(); // the badges only show once my-tasks has loaded
      await settled(row(t.a));
      return { ...t, row };
    }

    test('the badges are 20 px pills inside their rows and never touch each other or the name', async ({ page }) => {
      test.setTimeout(120_000);
      const { a, b, row } = await open(page);
      const [badgeA, badgeB] = [row(a).getByTestId('table-waiting'), row(b).getByTestId('table-waiting')];
      const [ba, bb] = [await box(badgeA), await box(badgeB)];
      expect(ba.height, 'a pill, as with a mouse').toBe(20);
      expect(bb.height).toBe(20);
      expect(ba.height).toBeLessThanOrEqual((await box(row(a))).height);
      expect(apart(ba, bb), 'neighbouring badges').toBe(true);
      for (const [r, badge] of [[a, badgeA], [b, badgeB]] as const) {
        const name = row(r).locator('span[title]');
        expect((await box(name)).x + (await box(name)).width, 'the name ends before its badge').toBeLessThanOrEqual((await box(badge)).x + 0.5);
      }
      // the tap target: as high as the row, the width the name leaves free
      const target = await badgeA.evaluate((e) => { const s = getComputedStyle(e, '::after'); return { w: parseFloat(s.width), h: parseFloat(s.height) }; });
      expect(target.h).toBe((await box(row(a))).height);
      expect(target.w).toBeGreaterThanOrEqual(44);
    });

    test('a tap on a badge opens that table with the waiting filter, at the top and bottom edge of its row too; a tap on the name opens it without', async ({ page }) => {
      test.setTimeout(120_000);
      const { a, b, row, moduleId } = await open(page);
      const tapAt = async (l: Locator, dx: number, dy: number) => { const r = await box(l); await page.touchscreen.tap(r.x + dx, r.y + dy); };
      const reopen = async () => { await page.goto(`${OPS}/m/${moduleId}`); if (size.width < 768) await page.getByRole('button', { name: 'Open menu' }).first().click(); await row(b).scrollIntoViewIfNeeded(); await expect(row(a).getByTestId('table-waiting')).toBeVisible(); await expect(row(b).getByTestId('table-waiting')).toBeVisible(); await settled(row(a)); }; // back on the module page each time, so a tap that opens /t/<id> is a real navigation

      // the neighbour's badge, tapped at the top edge of its row (right under the first row's bottom edge): the neighbour, not the first
      const rowB = await box(row(b));
      await page.touchscreen.tap(rowB.x + rowB.width - 20, rowB.y + 1);
      await expect(page).toHaveURL(new RegExp(`/t/${b}\\?.*waiting=me`));
      await reopen();
      const rowA = await box(row(a));
      await page.touchscreen.tap(rowA.x + rowA.width - 20, rowA.y + rowA.height - 1);
      await expect(page).toHaveURL(new RegExp(`/t/${a}\\?.*waiting=me`));
      await reopen();
      await tapAt(row(a).getByTestId('table-waiting'), 10, 10);
      await expect(page).toHaveURL(new RegExp(`/t/${a}\\?.*waiting=me`));

      // the name, close to the badge: no filter
      await reopen();
      const name = await box(row(a).locator('span[title]'));
      await page.touchscreen.tap(name.x + 4, name.y + name.height / 2);
      await expect(page).toHaveURL(new RegExp(`/t/${a}$`));
      await reopen();
      const badge = await box(row(a).getByTestId('table-waiting'));
      await page.touchscreen.tap(badge.x - 14, badge.y + 10); // left of the pill, still in the 48 px the row keeps for the count
      await expect(page).toHaveURL(new RegExp(`/t/${a}\\?.*waiting=me`));
      // just outside the 48 px target (52 px from the row's right edge, level with the badge): the name, so a wider target goes red
      for (const fromRight of [52, 60]) {
        await reopen();
        const r = await box(row(a)); // measured again: the page scrolled
        await page.touchscreen.tap(r.x + r.width - fromRight, r.y + r.height / 2);
        await expect(page).toHaveURL(new RegExp(`/t/${a}$`));
      }
    });
  });
}
