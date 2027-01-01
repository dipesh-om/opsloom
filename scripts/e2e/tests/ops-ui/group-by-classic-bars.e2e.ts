import { expect, test, type Page } from '@playwright/test';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable, seedManyRows, type EveryTypeTable } from '../../support/every-type-table';

// OPS-G-GUTTER: a grouped list on always-visible ("classic", 15 px) scrollbars, as on Windows and Linux. Headless Chromium hides the bars and the
// Mac's are overlay bars, so this file puts them back for every test in it (`test.use` must sit at the top of a file, not in a describe).
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--disable-features=OverlayScrollbar,OverlayScrollbars'] } });

const groupHeader = (page: Page, name: RegExp) => page.getByRole('rowheader', { name });
const grids = (page: Page) => page.locator('[data-group-view] [data-slot="data-grid"]');

async function openGrouped(page: Page, fx: EveryTypeTable) {
  await signIn(page, 'alice', 'ops');
  await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
  await page.getByRole('button', { name: /^Group by/ }).click();
  await page.getByRole('menu').getByRole('menuitemradio', { name: 'Stage', exact: true }).click();
  await expect(grids(page)).toHaveCount(5); // the strip and four groups
  // measure only once every group has drawn its rows: on a fast machine the grids are there a frame before their rows, at a placeholder height
  for (const g of await grids(page).all()) {
    if ((await g.getAttribute('aria-label'))?.endsWith(' columns')) continue; // the strip holds only the header row
    await expect(g.locator('[role=row][data-row-id]').first()).toBeVisible();
  }
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

/** Per grid: the width its cells can use, the up-and-down bar's width, whether its rows overflow, the sideways bar's height, its far-right scroll. */
const measure = (page: Page) =>
  grids(page).evaluateAll((els) =>
    els.map((el) => ({
      inner: el.clientWidth,
      across: (el as HTMLElement).offsetWidth - el.clientWidth,
      down: (el as HTMLElement).offsetHeight - el.clientHeight,
      overflows: el.scrollHeight > el.clientHeight,
      reach: el.scrollWidth - el.clientWidth,
    })),
  );

test.afterEach(archiveFixtures);

test.describe('[ops-ui] group by on classic scrollbars @full', () => {
  test('the probe is real: the browser draws 15 px bars here', async ({ page }) => {
    await page.goto('about:blank');
    const bar = await page.evaluate(() => {
      const d = document.createElement('div');
      d.style.cssText = 'width:100px;height:100px;overflow:scroll;position:absolute';
      document.body.append(d);
      return d.offsetWidth - d.clientWidth;
    });
    expect(bar).toBeGreaterThan(0);
  });

  test('no group scrolls: one inner width, no row hidden, no up-and-down bar, the last column reachable in every grid', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrouped(page, fx);
    const sizes = await measure(page);
    expect(new Set(sizes.map((m) => m.inner)).size).toBe(1);
    expect(sizes.map((m) => m.across)).toEqual(sizes.map(() => 0));
    expect(sizes.map((m) => m.overflows)).toEqual(sizes.map(() => false));
    expect(new Set(sizes.map((m) => m.reach)).size).toBe(1); // scrolled fully right, every grid ends on the same column edge: none is cut short
  });

  test('one group scrolls: it has the bar, every grid still has the same inner width', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await seedManyRows(fx, 20); // no stage: the (Empty) group grows past 12 rows
    await openGrouped(page, fx);
    await expect(groupHeader(page, /\(Empty\) · 21/)).toBeVisible();
    await expect.poll(async () => (await measure(page)).filter((m) => m.across > 0).length).toBe(1);
    const sizes = await measure(page);
    expect(new Set(sizes.map((m) => m.inner)).size).toBe(1);
    expect(new Set(sizes.map((m) => m.reach)).size).toBe(1);
    expect(sizes.filter((m) => m.overflows && m.across === 0)).toHaveLength(0);
  });

  test('dragging the window width in 1 px steps through the column total never changes the widths between two reads', async ({ page }) => {
    test.setTimeout(180_000); // 81 widths, each measured twice: past the default minute on a loaded runner
    const fx = await makeEveryTypeTable();
    await seedManyRows(fx, 20);
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await openGrouped(page, fx);
    const total = await grids(page).first().evaluate((el) => el.scrollWidth); // the columns' total width
    const gap = await page.evaluate(() => window.innerWidth - (document.querySelector('[data-group-view]') as HTMLElement).clientWidth);
    for (let w = total + gap - 40; w <= total + gap + 40; w++) {
      await page.setViewportSize({ width: Math.max(w, 800), height: 800 });
      const first = await measure(page);
      await page.waitForTimeout(60);
      const second = await measure(page);
      expect(second, `at ${w}px`).toEqual(first);
      expect(new Set(first.map((m) => m.inner)).size, `at ${w}px`).toBe(1);
    }
    expect(errors.filter((e) => /Maximum update depth/.test(e))).toEqual([]);
  });
});
