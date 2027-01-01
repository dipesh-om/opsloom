import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { TableDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { gridRowNames } from '../../support/grid';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { settled } from '../../support/axe-shot';

// CE-O5: collapsible card layout on the record page (ordered, one or two columns, per-role) and the count-pills strip on
// the list. Seed stages: Alpha 2 (apple, Apple pie), Beta 1 (grape), Gamma 1 (cherry), (Empty) 1 (banana).
const OPS = `/${WORKSPACE.slug}`;
const recordUrl = (fx: EveryTypeTable, name: string) => `${OPS}/t/${fx.itemsId}/r/${fx.rows[name]}`;
const section = (page: Page, id: string) => page.getByTestId(`record-section-${id}`);
const pillsGroup = (page: Page) => page.getByRole('group', { name: 'Filter by Stage' });
const pill = (page: Page, name: RegExp) => pillsGroup(page).getByRole('button', { name });

const LAYOUT = {
  sections: [
    { id: 'contact', title: 'Contact', columns: 2 as const, collapsed: true, fields: ['email', 'phone'] },
    { id: 'money', title: 'Money', columns: 1 as const, fields: ['amount', 'price'] },
    { id: 'finance', title: 'Finance only', columns: 1 as const, fields: ['done'], visibleToRoles: ['finance'] },
  ],
};

async function configure(fx: EveryTypeTable, settings: Record<string, unknown>) {
  const api = await apiAs('alice');
  await api.patch<TableDTO>(`/v1/tables/${fx.itemsId}`, { settings });
}

const axeSource = () => fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(axeSource());
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { target: unknown }[] }[] }> } }).axe;
    // the page content only: the app shell's sidebar is shared code outside this feature
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${JSON.stringify(v.nodes.map((n) => n.target)).slice(0, 200)}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} @${width} overflow`).toBeLessThanOrEqual(0);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`) });
  }
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] record layout (CE-O5) @full', () => {
  test('cards appear in order, fold open and shut, hide a role-only section, and keep unplaced fields under Other', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { recordLayout: LAYOUT });
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, 'apple'));
    const details = page.getByTestId('details-panel');
    await expect(section(page, 'contact')).toBeVisible();

    // order: Contact, Money, then Other (Finance only is for the finance role, which alice does not hold)
    await expect(details.locator('[data-testid^="record-section-"]')).toHaveCount(3);
    expect(await details.locator('[data-testid^="record-section-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))).toEqual([
      'record-section-contact',
      'record-section-money',
      'record-section-other',
    ]);
    await expect(section(page, 'finance')).toHaveCount(0);
    await expect(details.locator('[data-column="done"]')).toHaveCount(0); // its fields are not moved to Other

    // Contact starts collapsed; Money open; folding is a real toggle
    const contactBtn = section(page, 'contact').getByRole('button', { name: 'Contact' });
    const moneyBtn = section(page, 'money').getByRole('button', { name: 'Money' });
    await expect(contactBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(details.locator('[data-column="email"]')).toBeHidden();
    await expect(moneyBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(details.locator('[data-column="amount"]')).toBeVisible();
    await contactBtn.click();
    await expect(contactBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(details.locator('[data-column="email"]')).toBeVisible();
    await moneyBtn.click();
    await expect(details.locator('[data-column="amount"]')).toBeHidden();
    await moneyBtn.click();
    await expect(details.locator('[data-column="amount"]')).toBeVisible();

    // a field named in no section is still there (Other), e.g. Notes
    await expect(section(page, 'other').locator('[data-column="notes"]')).toBeVisible();

    // the layout is presentation: a column the access hides stays hidden (hide Price for members, alice is owner so it stays; check API shape instead)
    const api = await apiAs('alice');
    expect((await api.get<TableDTO>(`/v1/tables/${fx.itemsId}`)).settings.recordLayout?.sections.map((s) => s.id)).toEqual(['contact', 'money', 'finance']);

    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(recordUrl(fx, 'apple'));
      await expect(section(page, 'money')).toBeVisible();
      await axeAndShot(page, 'record-cards', width);
    }
  });

  test('without a layout the record page shows Details (open) and Record info (closed)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx, 'apple'));
    await expect(page.getByTestId('details-panel').locator('[data-column="email"]')).toBeVisible();
    const cards = page.locator('[data-testid^="record-section-"]');
    await expect(cards).toHaveCount(2);
    expect(await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))).toEqual(['record-section-details', 'record-section-record-info']);
    await expect(section(page, 'details').getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'true');
    await expect(section(page, 'record-info').getByRole('button', { name: 'Record info' })).toHaveAttribute('aria-expanded', 'false');
  });
});

test.describe('[ops-ui] count pills (CE-O5) @full', () => {
  test('pills show the server counts, choosing one filters the list, a second click clears it, other filters survive', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/t/${fx.itemsId}`);
    await expect(pillsGroup(page)).toBeVisible();
    const texts = async () => (await pillsGroup(page).getByRole('button').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
    await expect.poll(texts).toEqual(['All 5', 'Alpha 2', 'Beta 1', 'Gamma 1', 'No value 1']);
    await expect(pill(page, /^All/)).toHaveAttribute('aria-pressed', 'true');

    await pill(page, /^Alpha/).click();
    await expect(pill(page, /^Alpha/)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => gridRowNames(page)).toEqual(['Apple pie', 'apple']);
    expect(new URL(page.url()).searchParams.get('f')).toBeTruthy(); // the same filter state the filter bar and the URL use
    await expect.poll(texts).toEqual(['All 5', 'Alpha 2', 'Beta 1', 'Gamma 1', 'No value 1']); // the other pills keep their counts

    await pill(page, /^No value/).click(); // another pill replaces it
    await expect.poll(() => gridRowNames(page)).toEqual(['banana']);
    await pill(page, /^No value/).click(); // the chosen pill again: cleared
    await expect(pill(page, /^All/)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await gridRowNames(page)).length).toBe(5);

    await pill(page, /^Beta/).click();
    await pill(page, /^All/).click();
    await expect.poll(async () => (await gridRowNames(page)).length).toBe(5);

    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${OPS}/t/${fx.itemsId}`);
      await expect(pillsGroup(page)).toBeVisible();
      // the chosen filter may be remembered for the table: click only when Alpha is not already chosen
      if ((await pill(page, /^Alpha/).getAttribute('aria-pressed')) !== 'true') await pill(page, /^Alpha/).click();
      await expect(pill(page, /^Alpha/)).toHaveAttribute('aria-pressed', 'true');
      await axeAndShot(page, 'count-pills', width);
    }
  });

  test('a pill with no rows is muted next to the pills that have rows, and can still be chosen', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/t/${fx.itemsId}?q=grape`); // only "grape" (Beta) matches: Alpha and Gamma show 0
    await expect(pillsGroup(page)).toBeVisible();
    await expect(pill(page, /^Alpha 0/)).toBeVisible();
    await expect(pill(page, /^Beta 1/)).toBeVisible();
    const colour = (name: RegExp) => pill(page, name).evaluate((el) => getComputedStyle(el).color);
    const [zero, some] = [await colour(/^Alpha 0/), await colour(/^Beta 1/)];
    expect(zero, 'a pill with 0 rows has a different (muted) text colour from one with rows').not.toBe(some);
    await expect(pill(page, /^Alpha 0/)).toBeEnabled(); // muted, not disabled: it still filters (and shows the empty list)
  });

  // OPS-PILLS-ZERO-MUTED-CHOSEN-TEST: the muted colour is for a pill nobody chose; a chosen pill with no rows keeps the filled "on" colours (it must stay readable on its fill).
  test('a chosen pill with no rows is not muted: it keeps the colour of a chosen pill', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/t/${fx.itemsId}?q=grape`); // Alpha has 0 rows here
    const alpha = pill(page, /^Alpha 0/);
    await expect(alpha).toBeVisible();
    const colour = () => alpha.evaluate((el) => getComputedStyle(el).color);
    const muted = await colour();
    await alpha.click();
    await expect(alpha).toHaveAttribute('aria-pressed', 'true');
    expect(await colour(), 'the chosen zero pill is not in the muted colour').not.toBe(muted);
    const beta = pill(page, /^Beta 1/);
    await expect(beta).toHaveAttribute('aria-pressed', 'false');
  });

  test('a column that is not a status or select (or is gone) shows no strip', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'name' } });
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/t/${fx.itemsId}`);
    await expect(page.getByRole('searchbox', { name: 'Search rows' })).toBeVisible();
    await expect(page.getByTestId('count-pills')).toHaveCount(0);
  });

  // OPS-PILLS-VIEWAS-COUNTS (closed as not-a-bug): the strip is the page's own filter state, so a "View as" preview never shows it
  // (its counts would be the caller's, not the subject's). Red if the strip were ever rendered in the preview.
  test('no count pills while viewing as another role', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/t/${fx.itemsId}`);
    await expect(pillsGroup(page)).toBeVisible(); // the strip is there for the caller's own view
    await page.getByRole('button', { name: 'View as' }).click();
    await page.getByLabel('View as').getByRole('button').first().click();
    const banner = page.getByTestId('view-as-banner');
    await expect(banner).toContainText('Viewing as');
    await expect(page.getByRole('grid')).toBeVisible(); // the preview grid has rendered
    await settled(page);
    await expect(page.getByTestId('count-pills')).toHaveCount(0);
    await banner.getByRole('button', { name: 'Exit' }).click();
    await expect(pillsGroup(page)).toBeVisible(); // and it is back on the caller's own view
  });

  // OPS-COUNT-PILLS-TOUCH-44: a pill is a touch target: 44 px on a coarse pointer at any width (it was 44 only below sm), 32 px with a mouse.
  for (const [label, touch, viewport, min] of [['touch 1180x820', true, { width: 1180, height: 820 }, 44], ['mouse 1280x800', false, { width: 1280, height: 800 }, 32]] as const) {
    test(`count pills are ${min} px tall on ${label}`, async ({ browser }) => {
      const fx = await makeEveryTypeTable();
      await configure(fx, { countPills: { column: 'stage' } });
      const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'ops');
        await page.goto(`${OPS}/t/${fx.itemsId}`);
        await expect(pillsGroup(page)).toBeVisible();
        const heights = await Promise.all((await pillsGroup(page).getByRole('button').all()).map(async (b) => (await b.boundingBox())!.height));
        expect(heights.length).toBe(5);
        for (const h of heights) touch ? expect(h).toBeGreaterThanOrEqual(min) : expect(h).toBe(min);
      } finally {
        await ctx.close();
      }
    });
  }

  // OPS-LIST-PILLS-REFLOW: typing in the search shrinks the counts; the pills must not get narrower, wrap onto one line less and pull the toolbar up under the cursor.
  test('typing in the search never moves the toolbar when the count pills would wrap to one line less', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    await signIn(page, 'alice', 'ops');
    // big numbers while the search is empty (a busy table), the real small ones once something is typed
    await page.route(/\/group-counts\//, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      if (!new URL(route.request().url()).searchParams.get('search')) for (const v of body.values) v.count = (v.count + 1) * 100_000_000;
      await route.fulfill({ response: res, json: body });
    });
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto(`${OPS}/t/${fx.itemsId}`);
    await expect(pillsGroup(page)).toBeVisible();
    // the strip's natural width with the big numbers, then a window in which they wrap to two lines but the small ones would fit on one
    const need = await pillsGroup(page).evaluate((el) => {
      const kids = [...el.children].map((c) => c.getBoundingClientRect().width);
      return kids.reduce((a, b) => a + b, 0) + 8 * (kids.length - 1) + 24;
    });
    const strip = (await pillsGroup(page).boundingBox())!;
    const width = Math.round(1400 - (strip.width - (need - 40)));
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => (await pillsGroup(page).boundingBox())!.height, { message: 'two lines with the big numbers' }).toBeGreaterThan(60);
    const before = (await page.locator('[data-slot=toolbar]').first().boundingBox())!.y;
    await page.evaluate(() => {
      const w = window as unknown as { __tops: number[] };
      w.__tops = [];
      const el = document.querySelector('[data-slot=toolbar]')!;
      const tick = () => { w.__tops.push(Math.round(el.getBoundingClientRect().top)); requestAnimationFrame(tick); };
      tick();
    });
    await page.getByRole('searchbox', { name: 'Search rows' }).pressSequentially('apple', { delay: 120 });
    await expect.poll(async () => (await pillsGroup(page).innerText()).includes('00000000')).toBe(false); // the small counts arrived
    await page.waitForTimeout(300);
    const tops = await page.evaluate(() => (window as unknown as { __tops: number[] }).__tops);
    expect(tops.length).toBeGreaterThan(10);
    expect([...new Set(tops)], `toolbar top moved from ${Math.round(before)}`).toEqual([Math.round(before)]);
  });

  // UI-PILLS-SAVED-SEARCH: a list that opens with a saved search (?q=) gets a strip of only the matching pills; clearing the search
  // must not bring the others in and move the toolbar down (same family as the typing case, on the load path).
  test('opening a list with a saved search then clearing it does not move the toolbar', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    await signIn(page, 'alice', 'ops');
    // wide numbers so five pills need about 800 px (a laptop-size window, not the phone layout)
    await page.route(/\/group-counts\//, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      for (const v of body.values) v.count = (v.count + 1) * 100_000_000;
      await route.fulfill({ response: res, json: body });
    });
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto(`${OPS}/t/${fx.itemsId}`);
    await expect(pillsGroup(page).getByRole('button')).toHaveCount(5);
    // a window where all five pills wrap to two lines but the matching two fit on one
    const need = await pillsGroup(page).evaluate((el) => [...el.children].reduce((n, c) => n + c.getBoundingClientRect().width, 0) + 8 * (el.children.length - 1) + 24);
    const full = (await pillsGroup(page).boundingBox())!;
    await page.setViewportSize({ width: Math.round(1400 - (full.width - (need - 40))), height: 900 });
    await page.goto(`${OPS}/t/${fx.itemsId}?q=apple`);
    await expect(pillsGroup(page)).toBeVisible();
    await expect(pillsGroup(page).getByRole('button').first()).toBeVisible();
    const toolbar = page.locator('[data-slot=toolbar]').first();
    await expect(toolbar).toBeVisible();
    await page.evaluate(() => {
      const w = window as unknown as { __tops: number[] };
      w.__tops = [];
      const el = document.querySelector('[data-slot=toolbar]')!;
      const tick = () => { w.__tops.push(Math.round(el.getBoundingClientRect().top)); requestAnimationFrame(tick); };
      tick();
    });
    const before = Math.round((await toolbar.boundingBox())!.y);
    await page.getByRole('searchbox', { name: 'Search rows' }).fill('');
    await expect(pillsGroup(page).getByRole('button')).toHaveCount(5);
    await page.waitForTimeout(300);
    const tops = await page.evaluate(() => (window as unknown as { __tops: number[] }).__tops);
    expect([...new Set(tops)], `toolbar top moved from ${before}`).toEqual([before]);
  });
  // OPS-PILLS-PHONE-ONE-LINE: ten or more statuses are ONE line that scrolls sideways on a phone or a coarse pointer (44 px pills), the loading
  // placeholder is that line's height, and the chosen pill is scrolled into view. With a mouse from the sm width up the pills WRAP, as before,
  // so nothing is hidden on a desktop (a plain wheel cannot scroll a strip that shows no scrollbar).
  for (const [label, width, touch] of [['390 touch', 390, true], ['820 touch', 820, true]] as const) {
    test(`thirteen count pills are one line, hold the placeholder's height and scroll the chosen one into view at ${label}`, async ({ browser }) => {
      const fx = await makeEveryTypeTable();
      await configure(fx, { countPills: { column: 'stage' } });
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: touch, isMobile: touch });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'ops');
        // eight more statuses than the seed has (13 pills with All); the answer is held back so the placeholder is on screen first
        await page.route(/\/group-counts\//, async (route) => {
          const res = await route.fetch();
          const body = await res.json();
          for (let n = 1; n <= 8; n++) body.values.push({ value: `extra-${n}`, label: `Extra status ${n}`, count: n });
          await new Promise((r) => setTimeout(r, 1200));
          await route.fulfill({ response: res, json: body });
        });
        await page.goto(`${OPS}/t/${fx.itemsId}`);
        const search = page.getByRole('searchbox', { name: 'Search rows' });
        await expect(search).toBeVisible();
        const placeholderTop = Math.round((await search.boundingBox())!.y);
        await expect(pillsGroup(page).getByRole('button')).toHaveCount(13);
        expect(Math.round((await search.boundingBox())!.y), 'the search box moved when the strip replaced the placeholder').toBe(placeholderTop);
        const group = (await pillsGroup(page).boundingBox())!;
        const tops = await pillsGroup(page).getByRole('button').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
        expect([...new Set(tops)], 'every pill on one row').toHaveLength(1);
        expect(group.height, 'one line (pill + padding)').toBeLessThanOrEqual(touch ? 61 : 49);
        // the last pill chosen, then the page opened again: it is scrolled into the strip's visible box
        await pill(page, /^Extra status 8/).click();
        await expect(pill(page, /^Extra status 8/)).toHaveAttribute('aria-pressed', 'true');
        await page.reload();
        await expect(pill(page, /^Extra status 8/)).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(async () => {
          const g = (await pillsGroup(page).boundingBox())!;
          const b = (await pill(page, /^Extra status 8/).boundingBox())!;
          return b.x >= g.x - 1 && b.x + b.width <= g.x + g.width + 1;
        }, { message: 'the chosen pill is inside the strip' }).toBe(true);
      } finally {
        await ctx.close();
      }
    });
  }

  // OPS-PILLS-MOUSE-LOAD-JUMP-PLACEHOLDER: with a mouse the pills are 32 px tall, so a strip of one line is 49 px (32 + 16 padding + 1 border) and the
  // loading placeholder has to be that high too; at 48 px the list under it jumped down 1 px when the pills arrived.
  test('with a mouse the list does not move when the pills replace the loading placeholder', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'ops');
      await page.route(/\/group-counts\//, async (route) => {
        const res = await route.fetch();
        await new Promise((r) => setTimeout(r, 1200));
        await route.fulfill({ response: res });
      });
      await page.goto(`${OPS}/t/${fx.itemsId}`);
      const search = page.getByRole('searchbox', { name: 'Search rows' });
      await expect(search).toBeVisible();
      await expect(pillsGroup(page)).toHaveCount(0);
      const placeholderTop = Math.round((await search.boundingBox())!.y);
      await expect(pillsGroup(page).getByRole('button').first()).toBeVisible();
      const tops = await pillsGroup(page).getByRole('button').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
      expect([...new Set(tops)], 'the pills fit on one line here').toHaveLength(1);
      expect(Math.round((await search.boundingBox())!.y), 'the search box moved when the strip replaced the placeholder').toBe(placeholderTop);
    } finally {
      await ctx.close();
    }
  });

  // OPS-PILLS-REMEMBER-WRAPPED-HEIGHT: with a mouse in a narrow window thirteen pills WRAP onto several lines; the placeholder is one line, so on every visit
  // everything below the strip dropped by the extra lines when the pills arrived. The strip's last wrapped height is remembered per table: the second visit reserves it.
  test('with a mouse a strip that wraps is reserved at its last height on the next visit: the list does not drop when the pills arrive', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    const ctx = await browser.newContext({ viewport: { width: 800, height: 900 } });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'ops');
      await page.route(/\/group-counts\//, async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        for (let n = 1; n <= 8; n++) body.values.push({ value: `extra-${n}`, label: `Extra status ${n}`, count: n });
        await new Promise((r) => setTimeout(r, 1200));
        await route.fulfill({ response: res, json: body });
      });
      const gridTop = async () => Math.round((await page.getByRole('grid').boundingBox())!.y);
      // the first visit has nothing remembered: it shifts once
      await page.goto(`${OPS}/t/${fx.itemsId}`);
      await expect(pillsGroup(page).getByRole('button')).toHaveCount(13);
      const tops = await pillsGroup(page).getByRole('button').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
      expect(new Set(tops).size, 'the pills wrap onto more than one line here').toBeGreaterThan(1);
      await page.waitForTimeout(300); // the height is written once the read has settled
      // the second visit: the placeholder already has the wrapped height
      await page.goto(`${OPS}/t/${fx.itemsId}`);
      await expect(page.getByRole('grid')).toBeVisible();
      await expect(pillsGroup(page)).toHaveCount(0);
      const placeholderTop = await gridTop();
      await expect(pillsGroup(page).getByRole('button')).toHaveCount(13);
      expect(await gridTop(), 'the list moved when the wrapped strip replaced the placeholder').toBe(placeholderTop);
    } finally {
      await ctx.close();
    }
  });

  const open13 = async (page: Page, fx: Awaited<ReturnType<typeof makeEveryTypeTable>>) => {
    await page.route(/\/group-counts\//, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      for (let n = 1; n <= 8; n++) body.values.push({ value: `extra-${n}`, label: `Extra status ${n}`, count: n });
      await route.fulfill({ response: res, json: body });
    });
    await page.goto(`${OPS}/t/${fx.itemsId}`);
    await expect(pillsGroup(page).getByRole('button')).toHaveCount(13);
  };

  // OPS-PILLS-NARROW-MOUSE-WHEEL: a narrow window with a mouse (below sm) scrolls the strip sideways but shows no scrollbar, and a plain wheel only scrolls vertically: the pills past the edge were out of reach.
  test('with a mouse in a narrow window the wheel over the pills strip scrolls it sideways', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    const ctx = await browser.newContext({ viewport: { width: 500, height: 900 } });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'ops');
      await open13(page, fx);
      const strip = pillsGroup(page);
      const scrollLeft = () => strip.evaluate((el) => Math.round(el.scrollLeft));
      expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth), 'the strip overflows at 500 wide').toBe(true);
      expect(await scrollLeft()).toBe(0);
      const box = (await strip.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 200);
      await expect.poll(scrollLeft, { message: 'a vertical wheel turn scrolled the strip sideways' }).toBeGreaterThan(100);
      await page.mouse.wheel(0, -400);
      await expect.poll(scrollLeft, { message: 'and back' }).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  // The wheel turns into a sideways scroll only when it moves the strip: at an end, with Ctrl/Meta (browser zoom, trackpad pinch) and for a
  // sideways-dominant turn the browser keeps its own behaviour. Synthetic events, because Playwright cannot tell whether a wheel was prevented.
  test('the wheel over the pills strip is only taken when it moves the strip, and a line-mode notch moves a line', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    const ctx = await browser.newContext({ viewport: { width: 500, height: 900 } });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'ops');
      await open13(page, fx);
      const strip = pillsGroup(page);
      // returns [not prevented, scrollLeft after]
      const wheel = (init: WheelEventInit) => strip.evaluate((el, i) => {
        const taken = !el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...i }));
        return [taken, Math.round(el.scrollLeft)] as const;
      }, init);
      expect(await wheel({ deltaY: -100 }), 'up at the start is left to the page').toEqual([false, 0]);
      expect(await wheel({ deltaY: 100 }), 'down at the start moves the strip and is taken').toEqual([true, 100]);
      expect(await wheel({ deltaY: 100, ctrlKey: true }), 'Ctrl+wheel (zoom) is left alone').toEqual([false, 100]);
      expect(await wheel({ deltaY: 100, metaKey: true }), 'Meta+wheel is left alone').toEqual([false, 100]);
      expect(await wheel({ deltaY: 1, deltaMode: 1 }), 'one notch in line mode (Firefox) moves a line, not 1 px').toEqual([true, 116]);
      await strip.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
      expect((await wheel({ deltaY: 100 }))[0], 'down at the end is left to the page').toBe(false);
    } finally {
      await ctx.close();
    }
  });

  // OPS-PILLS-PHONE-CUT-EDGE-FADE: a strip that scrolls sideways shows no scrollbar, so the edge that has more pills behind it fades out (and only that edge).
  test('on a touch phone the pills strip fades the edge that has more pills behind it, and only that edge', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 900 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'ops');
      await open13(page, fx);
      const strip = pillsGroup(page);
      const state = () => strip.evaluate((el) => ({ fade: el.getAttribute('data-fade'), mask: getComputedStyle(el).maskImage, left: el.scrollLeft }));
      await expect.poll(async () => (await state()).fade, { message: 'at the start only the right edge fades' }).toBe('end');
      expect((await state()).mask, 'the fade is a real mask').not.toBe('none');
      // only the pills fade: the divider under the strip keeps its full width (4 px columns at the faded right end and in the middle look the same: padding and the line, no pill)
      const box = (await strip.boundingBox())!;
      const column = (x: number) => page.screenshot({ clip: { x: Math.round(x), y: Math.round(box.y + box.height) - 2, width: 4, height: 4 } });
      expect((await column(box.x + box.width - 6)).equals(await column(box.x + box.width / 2)), 'the divider line fades out with the pills at the right end').toBe(true);
      await strip.evaluate((el) => { el.scrollLeft = Math.round((el.scrollWidth - el.clientWidth) / 2); });
      await expect.poll(async () => (await state()).fade, { message: 'in the middle both edges fade' }).toBe('both');
      await strip.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
      await expect.poll(async () => (await state()).fade, { message: 'at the end only the left edge fades' }).toBe('start');
      expect((await state()).mask).not.toBe('none');
      // a strip that fits (the seed's five pills at 820 wide) fades nothing
      await page.unroute(/\/group-counts\//);
      await page.setViewportSize({ width: 820, height: 900 });
      await page.goto(`${OPS}/t/${fx.itemsId}`);
      await expect(strip.getByRole('button').first()).toBeVisible();
      await expect.poll(async () => (await state()).fade, { message: 'nothing is cut: nothing fades' }).toBe('none');
      expect((await state()).mask).toBe('none');
    } finally {
      await ctx.close();
    }
  });

  // The strip fades 28 px at an edge that has more pills behind it: a pill the strip scrolls into view (Tab) must sit clear of that fade, or it is half see-through.
  const expectClearOfFade = async (page: Page, b: { x: number; width: number }, g: { x: number; width: number }, what: string) => {
    const fade = await pillsGroup(page).getAttribute('data-fade');
    if (fade === 'start' || fade === 'both') expect(b.x, `${what} is under the left fade`).toBeGreaterThanOrEqual(g.x + 28 - 1);
    if (fade === 'end' || fade === 'both') expect(b.x + b.width, `${what} is under the right fade`).toBeLessThanOrEqual(g.x + g.width - 28 + 1);
  };

  // M1's look on wb#823, point 1: a pill that Tab focuses while it is only PARTLY visible must be brought fully into view (its focus ring too).
  for (const [label, width] of [['390', 390], ['820', 820]] as const) {
    test(`a pill focused with Tab is scrolled fully into the strip on touch ${label}`, async ({ browser }) => {
      const fx = await makeEveryTypeTable();
      await configure(fx, { countPills: { column: 'stage' } });
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'ops');
        await open13(page, fx);
        await pill(page, /^All/).focus();
        for (let step = 1; step <= 12; step++) {
          await page.keyboard.press('Tab');
          await page.waitForTimeout(60);
          const g = (await pillsGroup(page).boundingBox())!;
          const b = (await page.locator(':focus').boundingBox())!;
          await expectClearOfFade(page, b, g, `pill ${step}`);
          expect(b.x >= g.x - 1 && b.x + b.width <= g.x + g.width + 1, `pill ${step} fully inside the strip (pill ${Math.round(b.x)}..${Math.round(b.x + b.width)}, strip ${Math.round(g.x)}..${Math.round(g.x + g.width)})`).toBe(true);
        }
        for (let step = 1; step <= 12; step++) {
          await page.keyboard.press('Shift+Tab');
          await page.waitForTimeout(60);
          const g = (await pillsGroup(page).boundingBox())!;
          const b = (await page.locator(':focus').boundingBox())!;
          await expectClearOfFade(page, b, g, `going back: pill ${step}`);
          expect(b.x >= g.x - 1 && b.x + b.width <= g.x + g.width + 1, `going back: pill ${step} fully inside the strip`).toBe(true);
        }
      } finally {
        await ctx.close();
      }
    });
  }

  // A count that gets wider (more digits) makes every pill wider without adding one: a strip that fitted now overflows and must start to fade.
  test('on a touch phone the fade appears when wider counts make a strip that fitted overflow', async ({ browser }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    const ctx = await browser.newContext({ viewport: { width: 820, height: 900 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'ops');
      let wide = false;
      await page.route(/\/group-counts\//, async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        if (wide) for (const v of body.values) v.count = (v.count + 1) * 100_000_000;
        await route.fulfill({ response: res, json: body });
      });
      await page.goto(`${OPS}/t/${fx.itemsId}`);
      const strip = pillsGroup(page);
      await expect(strip.getByRole('button').first()).toBeVisible();
      // a window that holds the strip with ~10 px to spare
      const { sw, cw } = await strip.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
      await page.setViewportSize({ width: 820 - (cw - (sw + 10)), height: 900 });
      await expect.poll(() => strip.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(strip).toHaveAttribute('data-fade', 'none');
      wide = true;
      await page.getByRole('searchbox', { name: 'Search rows' }).pressSequentially('apple', { delay: 120 });
      await expect.poll(() => strip.evaluate((el) => el.scrollWidth > el.clientWidth), { message: 'wider counts made the strip overflow' }).toBe(true);
      await expect(strip, 'the strip now overflows: its right edge fades').toHaveAttribute('data-fade', 'end');
    } finally {
      await ctx.close();
    }
  });

  // M1's look, point 2: with a mouse a one-line strip would hide statuses with no way to reach them: from the sm width up the pills wrap as on main.
  test('thirteen count pills are all visible with a mouse at 1440 (they wrap, none is hidden behind a scroll)', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await configure(fx, { countPills: { column: 'stage' } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await signIn(page, 'alice', 'ops');
    await open13(page, fx);
    const g = (await pillsGroup(page).boundingBox())!;
    for (const b of await pillsGroup(page).getByRole('button').all()) {
      const box = (await b.boundingBox())!;
      expect(box.x >= g.x - 1 && box.x + box.width <= g.x + g.width + 1, `a pill is cut or hidden: ${await b.innerText()}`).toBe(true);
    }
    expect(await pillsGroup(page).evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'the strip does not scroll sideways').toBe(true);
  });
});
