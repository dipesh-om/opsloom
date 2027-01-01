import { expect, test, type Locator } from '@playwright/test';
import type { PutUserTableStateRequest } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { cell } from '../../support/grid';
import { makeEveryTypeTable } from '../../support/every-type-table';

// OPS-LIST-TOOLBAR-820: between a tablet in portrait (768) and a laptop (1024) no control of the list toolbar may be clipped,
// scrolled out of its box or covered by the row count.

/** Every control of the toolbar, and the row count, must sit inside the toolbar's box, not under the count and not in a box that scrolls sideways. */
async function toolbarProblems(toolbar: Locator): Promise<string[]> {
  return toolbar.evaluate((bar) => {
    const box = bar.getBoundingClientRect();
    const countEl = bar.querySelector('[data-row-count]');
    const count = countEl?.getBoundingClientRect();
    const out: string[] = [];
    if (countEl && count) {
      if (count.right > box.right + 1 || count.left < box.left - 1) out.push(`row count: outside the toolbar (${Math.round(count.left)}..${Math.round(count.right)} of ${Math.round(box.left)}..${Math.round(box.right)})`);
      if (countEl.scrollWidth > countEl.clientWidth + 1) out.push(`row count: text cut (${countEl.scrollWidth} in ${countEl.clientWidth})`);
    }
    for (const b of bar.querySelectorAll('button')) {
      const r = b.getBoundingClientRect();
      if (!r.width) continue;
      const name = (b.getAttribute('aria-label') || b.textContent || '').trim();
      if (r.left < box.left - 1 || r.right > box.right + 1) out.push(`${name}: outside the toolbar (${Math.round(r.left)}..${Math.round(r.right)} of ${Math.round(box.left)}..${Math.round(box.right)})`);
      if (count && r.right > count.left + 1 && r.left < count.right && r.top < count.bottom && r.bottom > count.top) out.push(`${name}: under the row count`);
      for (let a = b.parentElement; a && a !== bar; a = a.parentElement) {
        if (a.scrollWidth > a.clientWidth + 1 && /auto|scroll|hidden/.test(getComputedStyle(a).overflowX)) { out.push(`${name}: in a box that scrolls sideways`); break; }
      }
    }
    return out;
  });
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] list toolbar widths @full', () => {
  for (const width of [768, 820, 900, 1024]) {
    test(`every toolbar control is fully visible at ${width} wide`, async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'ops');
      await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
      await expect(cell(page, 'apple', 'name')).toBeVisible();
      const toolbar = page.getByRole('group', { name: 'Table toolbar' });
      await expect(toolbar.getByRole('button').first()).toBeVisible();

      const problems = await toolbarProblems(toolbar);
      expect(problems).toEqual([]);
    });
  }

  // The Mac's look at wb#773: grouped by the longest label with a sort active, the bar needs more than it has at 768..820.
  for (const width of [768, 800, 820]) {
    test(`grouped by a long column name with a sort, nothing is clipped and the count stays inside at ${width} wide`, async ({ page }) => {
      const fx = await makeEveryTypeTable();
      const api = await apiAs('alice');
      await api.put(`/v1/tables/${fx.itemsId}/user-state`, { filters: [], sort: { column: 'amount', dir: 'desc' }, search: null, columns: [], groupBy: 'created_by', viewId: null } as PutUserTableStateRequest);
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'ops');
      await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
      const toolbar = page.getByRole('group', { name: 'Table toolbar' });
      const groupBy = toolbar.getByRole('button', { name: /^Group by/ });
      await expect(toolbar.locator('[data-row-count]')).toBeVisible();
      // geometry first: the count sits inside the toolbar's box, whole, and no control is under it or outside the bar
      const { count, box } = await toolbar.evaluate((bar) => ({ count: bar.querySelector('[data-row-count]')!.getBoundingClientRect().toJSON(), box: bar.getBoundingClientRect().toJSON() }));
      expect(count.left).toBeGreaterThanOrEqual(box.left - 1);
      expect(count.right).toBeLessThanOrEqual(box.right + 1);
      expect(count.bottom).toBeLessThanOrEqual(box.bottom + 1);
      expect(await toolbarProblems(toolbar)).toEqual([]);
      await expect(groupBy).toContainText('Created by'); // the fixture really is grouped by the longest label
    });
  }
  // wb#773 reviewer B: the bar must grow with its second row (not spill onto the filter row below), and every control must be clickable.
  for (const width of [768, 800, 820]) {
    test(`search, a filter, group and sort together: the bar does not overlap the filter row and More is clickable at ${width} wide`, async ({ page }) => {
      const fx = await makeEveryTypeTable();
      const api = await apiAs('alice');
      await api.put(`/v1/tables/${fx.itemsId}/user-state`, { filters: [{ column: 'notes', op: 'is_empty' }], sort: { column: 'amount', dir: 'desc' }, search: 'app', columns: [], groupBy: 'created_by', viewId: null } as PutUserTableStateRequest);
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'ops');
      await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
      const toolbar = page.getByRole('group', { name: 'Table toolbar' });
      await expect(toolbar.locator('[data-row-count]')).toBeVisible();
      const filterBar = page.locator('[data-filter-bar]');
      await expect(filterBar).toBeVisible();
      const { barBottom, filterTop } = await page.evaluate(() => ({
        barBottom: document.querySelector('[data-slot=toolbar]')!.getBoundingClientRect().bottom,
        filterTop: document.querySelector('[data-filter-bar]')!.getBoundingClientRect().top,
      }));
      expect(barBottom).toBeLessThanOrEqual(filterTop + 1);
      expect(await toolbarProblems(toolbar)).toEqual([]);
      const more = toolbar.getByTestId('toolbar-more');
      if (await more.count()) {
        await more.click({ timeout: 3000 }); // a mouse click, which fails when another element sits over the button
        await page.keyboard.press('Escape');
      }
    });
  }

  test('typing in the search never makes the bar shorter at any frame (no unwrap while the rows reload) at 768 wide', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 768, height: 900 });
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const toolbar = page.getByRole('group', { name: 'Table toolbar' });
    await expect(toolbar.locator('[data-row-count]')).toBeVisible();
    const search = toolbar.getByRole('searchbox');
    // every frame, not the settled height: the count disappears while the search reloads
    await page.evaluate(() => {
      const w = window as unknown as { __h: number[] };
      w.__h = [];
      const bar = document.querySelector('[data-slot=toolbar]')!;
      const tick = () => { w.__h.push(Math.round(bar.getBoundingClientRect().height)); requestAnimationFrame(tick); };
      tick();
    });
    await page.route('**/rows**', async (route) => { await new Promise((r) => setTimeout(r, 400)); await route.continue(); }); // the reload is slow: the count stays absent for a while
    await search.pressSequentially('apple banana', { delay: 60 });
    await page.waitForTimeout(1200);
    const heights = await page.evaluate(() => (window as unknown as { __h: number[] }).__h);
    expect(heights.length).toBeGreaterThan(30);
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
  });

  // OPS-LIST-TOOLBAR-COUNT-JUMP: the bar's height must not depend on how long the count text is ("11 rows" / "80 rows" / "1,280 rows").
  test('the bar is the same height at every width from 768 to 1023 whatever the count says', async ({ page }) => {
    // 3 x 256 widths, four browser calls each: about 1 min on a quiet machine, past 4 min on a loaded nightly runner
    test.setTimeout(480_000);
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 1100, height: 900 });
    await signIn(page, 'alice', 'ops');
    let total = 80;
    await page.route(/\/rows(\?|$)/, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      if (body && typeof body === 'object' && 'total' in body) body.total = total;
      await route.fulfill({ response: res, json: body });
    });
    const toolbar = page.getByRole('group', { name: 'Table toolbar' });
    const byCount: Record<number, number[]> = {};
    for (const n of [80, 11, 1280]) {
      total = n;
      await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
      await expect(toolbar.locator('[data-row-count]')).toHaveText(n === 1280 ? '1,280 rows' : `${n} rows`);
      const heights: number[] = [];
      for (let w = 768; w <= 1023; w++) {
        await page.setViewportSize({ width: w, height: 900 });
        await expect(toolbar.locator('[data-row-count]')).toBeVisible();
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        heights.push(Math.round((await toolbar.boundingBox())!.height));
      }
      byCount[n] = heights;
    }
    const differ: string[] = [];
    for (let k = 0; k < 256; k++) {
      const hs = [byCount[80][k], byCount[11][k], byCount[1280][k]];
      if (new Set(hs).size > 1) differ.push(`${768 + k}px: 80 rows ${hs[0]}, 11 rows ${hs[1]}, 1,280 rows ${hs[2]}`);
    }
    expect(differ, 'bar height differs with the count text').toEqual([]);
    // and the reserved width must not make a bar wrap that fits on main: an iPad in portrait (820) keeps the one-line 40 px bar for all three counts
    for (const n of [80, 11, 1280]) expect(byCount[n][820 - 768], `${n} rows at 820 wide`).toBe(40);

  });
  // OPS-LIST-TOOLBAR-TOUCH-HEIGHT: on a coarse pointer the 44 px controls need a row that grows with them (6 px of air each side, as 28 in 40 on a mouse).
  test('on touch the toolbar row is taller than its 44 px controls, nothing touches or crosses its lines', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const toolbar = page.getByRole('group', { name: 'Table toolbar' });
    await expect(toolbar.getByRole('button').first()).toBeVisible();
    const bar = (await toolbar.boundingBox())!;
    const search = (await toolbar.getByRole('searchbox').boundingBox())!;
    expect(search.height).toBeGreaterThanOrEqual(44);
    const buttons = toolbar.getByRole('button');
    for (const b of await buttons.all()) {
      const r = await b.boundingBox();
      if (!r) continue;
      expect(r.height, 'a button is 44 px').toBeGreaterThanOrEqual(44);
      expect(r.y, 'air above').toBeGreaterThanOrEqual(bar.y + 4);
      expect(r.y + r.height, 'air below').toBeLessThanOrEqual(bar.y + bar.height - 4);
    }
    expect(search.y).toBeGreaterThanOrEqual(bar.y + 4);
    expect(search.y + search.height).toBeLessThanOrEqual(bar.y + bar.height - 4);
    await toolbar.screenshot({ path: test.info().outputPath('ops-toolbar-touch-1180.png') });
    await ctx.close();
  });

  test('with a mouse the toolbar row stays 40 px and the search 28 px', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 1280, height: 900 });
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const toolbar = page.getByRole('group', { name: 'Table toolbar' });
    await expect(toolbar.getByRole('button').first()).toBeVisible();
    expect(Math.round((await toolbar.boundingBox())!.height)).toBe(40);
    expect(Math.round((await toolbar.getByRole('searchbox').boundingBox())!.height)).toBe(28);
  });

  // The remembered room belongs to one bar width: after a resize the box is measured again, so "3 rows" is not held at the width "12,800 rows" needed.
  test('after a resize the count box forgets the room it held at the old bar width', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 1200, height: 900 });
    await signIn(page, 'alice', 'ops');
    await page.route(new RegExp(`/v1/tables/${fx.itemsId}/rows\\?`), async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.total = new URL(route.request().url()).searchParams.has('search') ? 3 : 12800;
      await route.fulfill({ response: res, json: body });
    });
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const toolbar = page.getByRole('group', { name: 'Table toolbar' });
    const count = toolbar.locator('[data-row-count]');
    await expect(count).toHaveText('12,800 rows');
    const box = async () => Math.round((await count.locator('xpath=..').boundingBox())!.width);
    expect(await box(), 'the box holds "12,800 rows"').toBeGreaterThan(66);
    await toolbar.getByRole('searchbox').fill('grape');
    await expect(count).toHaveText('3 rows');
    expect(await box(), 'the room is kept at the same bar width').toBeGreaterThan(66);
    await page.setViewportSize({ width: 820, height: 900 });
    await expect.poll(box, { message: 'at another bar width the box is only as wide as "3 rows" needs' }).toBeLessThanOrEqual(64);
  });

  // Reviewer of wb#849: a resize by a few px while the WIDE count is still showing lost the reserve (the old room was cleared by hand and React never wrote it back), so the next narrowing moved the count again.
  test('a resize by a few px with the wide count showing keeps the room for the next narrowing', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'alice', 'ops');
    await page.route(new RegExp(`/v1/tables/${fx.itemsId}/rows\\?`), async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.total = new URL(route.request().url()).searchParams.has('search') ? 3 : 12800;
      await route.fulfill({ response: res, json: body });
    });
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const toolbar = page.getByRole('group', { name: 'Table toolbar' });
    const count = toolbar.locator('[data-row-count]');
    await expect(count).toHaveText('12,800 rows');
    const box = async () => Math.round((await count.locator('xpath=..').boundingBox())!.width);
    const before = await box();
    expect(before, 'the box holds "12,800 rows"').toBeGreaterThan(66);
    for (const width of [1441, 1300, 1200]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(300); // let the observer measure the new bar width
    }
    // the room is held by the box itself (the wide count alone would fill it, so the box's own min-width is what tells)
    const held = await count.locator('xpath=..').evaluate((el) => parseFloat(getComputedStyle(el as HTMLElement).minWidth));
    expect(Math.round(held), 'the reserve is still on the box after the resizes').toBe(before);
    await toolbar.getByRole('searchbox').fill('grape');
    await expect(count).toHaveText('3 rows');
    expect(await box(), 'the room for "12,800 rows" is still held after the resize').toBe(before);
  });

  // wb#849 follow-up: the reserve must stay under the box's own cap (max-w-2/5 of the PADDED bar), however long the count is.
  test('an 80-character count never makes the count box wider than its max-w-2/5 cap', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await page.setViewportSize({ width: 820, height: 900 });
    await signIn(page, 'alice', 'ops');
    await page.route(new RegExp(`/v1/tables/${fx.itemsId}/rows\\?`), async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.total = 10 ** 59; // "1,000,…,000 rows": about 80 characters
      await route.fulfill({ response: res, json: body });
    });
    await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
    const toolbar = page.getByRole('group', { name: 'Table toolbar' });
    const count = toolbar.locator('[data-row-count]');
    await expect(count).toHaveText(/^100(,000){19} rows$/);
    expect((await count.textContent())!.length, 'the count is about 80 characters').toBeGreaterThanOrEqual(75);
    const cap = async () => {
      const bar = await toolbar.evaluate((el) => el.clientWidth);
      return (bar - 24) * 0.4 + 0.5;
    };
    await expect.poll(async () => (await count.locator('xpath=..').boundingBox())!.width, { message: 'the box stays within its cap' }).toBeLessThanOrEqual(await cap());
    for (const width of [900, 820]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(300);
      expect((await count.locator('xpath=..').boundingBox())!.width, `box at ${width} wide`).toBeLessThanOrEqual(await cap());
    }
  });
});

// Its own describe: the one above is @full (nightly); this test is what PR CI (@core) runs for the count box.
test.describe('[ops-ui] list toolbar count @core', () => {
  // UI-COUNT-NOF-WIDTH part 2: a count that gets narrower as a search narrows the list ("12,800 rows" -> "3 rows") must not give the
  // room back to the search box: its right edge moves under the finger. The total is patched (a real 12,800-row table is a heavy fixture).
  test('narrowing a 12,800-row list with the search does not move the search box or the count at 820 touch', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    const ctx = await browser.newContext({ viewport: { width: 820, height: 1000 }, hasTouch: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'ops');
      await page.route(new RegExp(`/v1/tables/${fx.itemsId}/rows\\?`), async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        body.total = new URL(route.request().url()).searchParams.has('search') ? 3 : 12800;
        await route.fulfill({ response: res, json: body });
      });
      await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
      const toolbar = page.getByRole('group', { name: 'Table toolbar' });
      const count = toolbar.locator('[data-row-count]');
      await expect(count).toHaveText('12,800 rows');
      const search = toolbar.getByRole('searchbox');
      const edges = async () => {
        const s = (await search.boundingBox())!;
        const c = (await count.locator('xpath=..').boundingBox())!;
        return [s.x + s.width, c.x, c.width].map((n) => Math.round(n * 10) / 10);
      };
      const before = await edges();
      await search.fill('grape');
      await expect(count).toHaveText('3 rows');
      expect(await edges(), 'search right edge, count box left and width after "12,800 rows" became "3 rows"').toEqual(before);
    } finally {
      await ctx.close();
    }
  });
});
