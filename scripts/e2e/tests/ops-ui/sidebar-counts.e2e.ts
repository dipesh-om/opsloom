import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { createTable } from '../../support/factory';

// The ops sidebar with a long name and a three-digit waiting count: the name truncates on one line, and the count never sits on the chevron
// or the name. A fixture module and table are given long names and My tasks a count for the table (My tasks is stubbed in the browser; the module and table are a fixture the teardown removes).
const OPS = `/${WORKSPACE.slug}`;
const LONG = 'Quarterly reconciliation of pending items';
const PER_TABLE = 120;
const REPORT_ID = '00000000-0000-4000-8000-000000000686';

type Box = { x: number; y: number; width: number; height: number };
const box = async (l: import('@playwright/test').Locator): Promise<Box> => {
  const b = await l.boundingBox();
  if (!b) throw new Error('no box');
  return b;
};
/** Resolves once the box has the same position on two animation frames in a row (a polled check, no fixed wait). */
const settled = (l: import('@playwright/test').Locator) =>
  expect.poll(async () => { const a = await l.boundingBox(); await l.page().evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); const b = await l.boundingBox(); return !!a && !!b && a.x === b.x && a.y === b.y; }).toBe(true);
const right = (b: Box) => b.x + b.width;
const apart = (a: Box, b: Box) => right(a) <= b.x + 0.5 || right(b) <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;

/** Long, and unique to the fixture: the header is found by it once it is collapsed (its Overview link is gone). */
const moduleName = (moduleId: string) => `${LONG} module ${moduleId.slice(-6)}`;

async function stub(page: Page): Promise<{ moduleId: string; tableId: string }> {
  const api = await apiAs('alice');
  const t = await createTable(api, { ws: WORKSPACE.slug, columns: [{ key: 'name', label: 'Name', type: 'text' }] });
  await api.patch(`/v1/modules/${t.moduleId}`, { name: moduleName(t.moduleId) });
  await api.patch(`/v1/tables/${t.id}`, { name: LONG });
  await page.route(/\/v1\/workspaces\/[^/]+\/my-tasks(\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [t.id].flatMap((tableId) => Array.from({ length: PER_TABLE }, () => ({ run: { tableId }, transitions: [] }))), nextCursor: null } }),
  );
  // A plain `SidebarNavItem` (the shared builder/admin/ops row) with a long title: a report of the workspace, stubbed in the browser.
  await page.route(/\/v1\/workspaces\/[^/]+\/my-reports(\?.*)?$/, (route) =>
    route.fulfill({ json: [{ id: REPORT_ID, key: 'long_report', name: `${LONG} report`, refreshedAt: null }] }),
  );
  return { moduleId: t.moduleId, tableId: t.id };
}

test.afterEach(archiveFixtures);

for (const [label, size] of [['desktop', { width: 1280, height: 800 }], ['mobile', { width: 375, height: 800 }]] as const) {
  test.describe(`[ops-ui] sidebar counts @${label} @core`, () => {
    test.use({ viewport: size });

    test('a long table name truncates on one line before its count; a collapsed module keeps its count off the chevron and the name', async ({ page }) => {
      const { moduleId, tableId } = await stub(page);
      await signIn(page, 'alice', 'ops');
      await page.goto(`${OPS}/m/${moduleId}`); // a page that shows no tasks of its own: only the sidebar reads the stubbed counts
      if (size.width < 768) await page.getByRole('button', { name: 'Open menu' }).first().click();
      const nav = page.getByRole('navigation', { name: 'Workspace' });

      const link = nav.locator(`[data-sidebar="menu-sub-button"][href$="/t/${tableId}"]`);
      await expect(link).toBeVisible();
      await settled(link); // the mobile sheet slides in: measure once its box stops moving
      const name = link.locator('span[title]');
      const item = link.locator('xpath=ancestor::li[1]'); // the count is its own link beside the name link, both inside the row
      const count = item.getByTestId('table-waiting');
      await expect(count).toHaveText(String(PER_TABLE));
      expect(await name.evaluate((e) => e.scrollWidth > e.clientWidth), 'the name is cut with an ellipsis').toBe(true);
      expect(await name.evaluate((e) => getComputedStyle(e).whiteSpace)).toBe('nowrap');
      expect(await name.evaluate((e) => getComputedStyle(e).textOverflow)).toBe('ellipsis');
      expect(right(await box(name)), 'name ends before the count').toBeLessThanOrEqual((await box(count)).x + 0.5);
      expect(right(await box(count)), 'count stays inside the row').toBeLessThanOrEqual(right(await box(link)) + 0.5);

      // the shared nav row: one line, cut with an ellipsis
      const plain = nav.locator(`a[href$="/reports/${REPORT_ID}"] > span`);
      await expect(plain).toHaveText(`${LONG} report`);
      expect(await plain.evaluate((e) => e.scrollWidth > e.clientWidth), 'a plain nav item title is cut').toBe(true);
      expect(await plain.evaluate((e) => { const c = getComputedStyle(e); return [c.whiteSpace, c.textOverflow]; })).toEqual(['nowrap', 'ellipsis']);

      const header = nav.locator('[data-sidebar="menu-button"]', { hasText: moduleName(moduleId) });
      await header.click(); // collapse: the module's own count shows
      await expect(header).toHaveAttribute('aria-expanded', 'false');
      const moduleCount = header.getByTestId('module-waiting');
      await expect(moduleCount).toBeVisible();
      await expect(moduleCount).toHaveText(/^\d{3,}$/);
      const modName = header.locator('span[title]');
      const chevron = header.locator('svg').last();
      const [n, c, v, h] = [await box(modName), await box(moduleCount), await box(chevron), await box(header)];
      expect(apart(c, v), 'count and chevron do not overlap').toBe(true);
      expect(apart(n, c), 'name and count do not overlap').toBe(true);
      expect(right(n)).toBeLessThanOrEqual(c.x + 0.5);
      expect(right(c)).toBeLessThanOrEqual(v.x + 0.5);
      expect(right(v)).toBeLessThanOrEqual(right(h) + 0.5);
      expect(await modName.evaluate((e) => e.scrollWidth > e.clientWidth), 'the module name is cut').toBe(true);
      await expect(header).toContainText(/\d+ waiting/); // the screen reader text stays
    });
  });
}
