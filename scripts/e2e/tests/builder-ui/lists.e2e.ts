import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import type { ModuleDTO, RuleDTO, WorkspaceDTO } from '@wb/types';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;
const BUILDER = `${process.env.BUILDER_URL}/w/${WS}`;

// BLD-A2/A3: the builder's lists share one layout: header, a "List toolbar" with search, filters and a count, then the rows.
test.describe('[builder-ui] lists @core', () => {
  test('Workflows has search, a status filter and a count, and keeps its actions', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/workflows`);
    const bar = page.getByRole('group', { name: 'List toolbar' });
    await expect(bar.getByRole('status')).toHaveText(/^\d+ workflows?$/);
    for (const name of ['Import', 'From template', 'New workflow']) await expect(page.getByRole('button', { name })).toBeVisible();
    await expect(page.getByTestId('workflow-row').first()).toBeVisible();
    const total = await page.getByTestId('workflow-row').count();
    const search = bar.getByRole('searchbox', { name: 'Search workflows' });
    await search.fill('zzz-no-such');
    await expect(bar.getByRole('status')).toHaveText(/^0 of \d+ workflows$/);
    await expect(page.getByTestId('workflow-row')).toHaveCount(0);
    await expect(page.getByText('No workflows match')).toBeVisible();
    await search.fill('');
    await expect(page.getByTestId('workflow-row')).toHaveCount(total);
    // each status shows only rows that carry that badge (or the "No workflows match" state when none does)
    for (const [option, badge] of [['Published', /^Published$/], ['Draft', /^Draft$/], ['Not published', /^Not published$/]] as const) {
      await bar.getByRole('button', { name: /^Status/ }).click();
      await page.getByRole('menuitemradio', { name: option, exact: true }).click();
      await expect(bar.getByRole('button', { name: `Status: ${option}` })).toBeVisible();
      const rows = page.getByTestId('workflow-row');
      const n = await rows.count();
      if (n === 0) await expect(page.getByText('No workflows match')).toBeVisible();
      for (let i = 0; i < n; i++) await expect(rows.nth(i).getByText(badge)).toBeVisible();
    }
  });

  // BLD-LIST-REPORTS-EMPTY-ROW-390: a list with a search and a count but no filters (Reports) on a phone is ONE line: the count sits beside the search, not alone on a second row under it.
  for (const [label, touch, barHeight] of [['mouse', false, 40], ['touch', true, 56]] as const) {
    test(`the Reports list bar is one line at 390 px (${label})`, async ({ browser }) => {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: touch, isMobile: touch });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER}/reports`);
        const bar = page.getByRole('group', { name: 'List toolbar' });
        await expect(bar.getByRole('status')).toHaveText(/^\d+( of \d+)? reports?$/);
        const box = (await bar.boundingBox())!;
        const search = (await bar.getByRole('searchbox').boundingBox())!;
        const count = (await bar.getByRole('status').boundingBox())!;
        expect(box.height, 'one line: no empty second row').toBe(barHeight);
        expect(count.y + count.height / 2, 'the count is level with the search').toBeLessThan(search.y + search.height);
        expect(count.x, 'the count is beside the search').toBeGreaterThan(search.x + 112);
      } finally {
        await ctx.close();
      }
    });
  }

  // UI-COUNT-NOF-WIDTH: typing in a list search turns "2 reports" into "0 of 2 reports"; the count box must already be as wide as that
  // form, or the search box beside it gives way and its right edge moves under the finger.
  test('typing in the Reports search does not move the search box at 390 touch', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'builder');
      // two reports, answered by a stub: the demo workspace has none and building real ones is a heavy fixture this test does not need
      const summary = (n: number) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, key: `stub_${n}`, name: `Stub report ${n}`, source: 'table', status: 'ready', lastRefreshAt: null, nextRefreshAt: null, rows: 3 });
      await page.route(/\/v1\/workspaces\/[^/]+\/reports(\?.*)?$/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: [summary(1), summary(2)] }) : route.fallback()));
      await page.goto(`${BUILDER}/reports`);
      const bar = page.getByRole('group', { name: 'List toolbar' });
      const search = bar.getByRole('searchbox');
      await expect(bar.getByRole('status')).toHaveText('2 reports');
      const right = async () => { const b = (await search.boundingBox())!; return Math.round((b.x + b.width) * 10) / 10; };
      const before = await right();
      await search.fill('zzz-no-such-report');
      await expect(bar.getByRole('status')).toHaveText(/^0 of \d+ reports?$/);
      expect(await right(), 'the search right edge after the count became "0 of N reports"').toBe(before);
    } finally {
      await ctx.close();
    }
  });

  // Reports answered by a stub (the demo workspace has none): n of them, named "Stub report 1" .. "Stub report n".
  const stubReports = async (page: import('@playwright/test').Page, n: number) => {
    const summary = (i: number) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, key: `stub_${i}`, name: `Stub report ${i}`, source: 'table', status: 'ready', lastRefreshAt: null, nextRefreshAt: null, rows: 3 });
    await page.route(/\/v1\/workspaces\/[^/]+\/reports(\?.*)?$/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: Array.from({ length: n }, (_, i) => summary(i + 1)) }) : route.fallback()));
  };

  // The count box reserves the "N of N" form built from its own digits; "11 of 50" is one pixel wider than "50 of 50" in some fonts, which moved the box.
  test('the count box and the search do not move between "50 reports", "11 of 50 reports" and "50 of 50 reports" at 390 touch', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'builder');
      await stubReports(page, 50);
      await page.goto(`${BUILDER}/reports`);
      const bar = page.getByRole('group', { name: 'List toolbar' });
      const search = bar.getByRole('searchbox');
      const status = bar.getByRole('status');
      await expect(status).toHaveText('50 reports');
      const edges = async () => { const s = (await search.boundingBox())!; const c = (await status.locator('xpath=ancestor::div[1]').boundingBox())!; return [s.x + s.width, c.x, c.width].map((n) => Math.round(n * 100) / 100); };
      const idle = await edges();
      await search.fill('Stub report 1'); // "Stub report 1" and 10..19: 11 of 50
      await expect(status).toHaveText('11 of 50 reports');
      expect(await edges(), 'search right edge, count box left and width at "11 of 50"').toEqual(idle);
      await search.fill('Stub report');
      await expect(status).toHaveText('50 reports');
      expect(await edges()).toEqual(idle);
    } finally {
      await ctx.close();
    }
  });

  // At 320 the Toolbar caps the count box at 40% of the bar: a clipped count must end in an ellipsis, never lose a letter.
  test('a long count at 320 touch is whole or ends in an ellipsis, and the search does not move', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'builder');
      await stubReports(page, 1234);
      await page.goto(`${BUILDER}/reports`);
      const bar = page.getByRole('group', { name: 'List toolbar' });
      const search = bar.getByRole('searchbox');
      const status = bar.getByRole('status');
      await expect(status).toHaveText('1234 reports');
      const right = async () => { const b = (await search.boundingBox())!; return Math.round((b.x + b.width) * 10) / 10; };
      const wholeOrEllipsis = () => status.evaluate((el) => {
        const box = el.closest('[data-slot=toolbar] > div:last-child') as HTMLElement | null ?? (el.parentElement!.parentElement as HTMLElement);
        const whole = el.getBoundingClientRect().right <= box.getBoundingClientRect().right + 0.5;
        return whole || getComputedStyle(el).textOverflow === 'ellipsis';
      });
      expect(await wholeOrEllipsis(), '"1234 reports" is whole or ends in an ellipsis').toBe(true);
      const before = await right();
      await search.fill('zzz-no-such-report');
      await expect(status).toHaveText('0 of 1234 reports');
      expect(await wholeOrEllipsis(), '"0 of 1234 reports" is whole or ends in an ellipsis').toBe(true);
      expect(await right(), 'the search right edge').toBe(before);
    } finally {
      await ctx.close();
    }
  });

  // The reserved "N of N" width must not make the lists wrap at an iPad-portrait width (820, mouse): Reports (two stubbed reports) and Workflows stay one line.
  for (const path of ['reports', 'workflows'] as const) {
    test(`the ${path} list bar is still one line at 820 px with the count width reserved`, async ({ browser }) => {
      const ctx = await browser.newContext({ viewport: { width: 820, height: 1180 } });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'builder');
        if (path === 'reports') {
          const summary = (n: number) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, key: `stub_${n}`, name: `Stub report ${n}`, source: 'table', status: 'ready', lastRefreshAt: null, nextRefreshAt: null, rows: 3 });
          await page.route(/\/v1\/workspaces\/[^/]+\/reports(\?.*)?$/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: [summary(1), summary(2)] }) : route.fallback()));
        }
        await page.goto(`${BUILDER}/${path}`);
        const bar = page.getByRole('group', { name: 'List toolbar' });
        await expect(bar.getByRole('status')).toHaveText(/^\d+ \w+$/);
        expect((await bar.boundingBox())!.height, `${path} bar height at 820 (40 = one line)`).toBe(40);
      } finally {
        await ctx.close();
      }
    });
  }

  for (const [path, noun] of [['forms', 'form'], ['functions', 'function'], ['rules', 'rule'], ['reports', 'report']] as const) {
    test(`${path} shows a count in the shared toolbar`, async ({ page }) => {
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER}/${path}`);
      await expect(page.getByRole('group', { name: 'List toolbar' }).getByRole('status')).toHaveText(new RegExp(`^\\d+( of \\d+)? ${noun}s?$`));
    });
  }

  test('on a phone the Workflows actions fold into More and New workflow stays on screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/workflows`);
    await expect(page.getByRole('button', { name: 'New workflow' })).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('toolbar-more').first()).toBeInViewport({ ratio: 1 });
  });

  test('the Rules count says what the Kind filter and Show archived leave out of the whole', async ({ page }) => {
    const api = await platformAs('alice');
    const ws = await api.post<WorkspaceDTO>('/v1/workspaces', { name: `Rules ${uniqueKey('w').slice(-6)}` });
    const add = (key: string, kind: string) => api.post<{ rule: RuleDTO }>(`/v1/workspaces/${ws.id}/rules`, { key, name: key, kind });
    await add('fee_formula', 'expression');
    await add('tax_terms', 'term_list');
    const old = await add('old_formula', 'expression');
    await api.post(`/v1/workspaces/${ws.id}/rules/${old.rule.id}/archive`, {});
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/rules`);
    const count = page.getByRole('group', { name: 'List toolbar' }).getByRole('status');
    await expect(count).toHaveText('2 rules');
    await page.getByRole('combobox', { name: 'Kind' }).click();
    await page.getByRole('option', { name: 'Term list' }).click();
    await expect(count).toHaveText('1 of 2 rules');
    await page.getByRole('combobox', { name: 'Kind' }).click();
    await page.getByRole('option', { name: 'Code' }).click();
    await expect(count).toHaveText('0 of 2 rules');
    await expect(page.getByText('No rules match')).toBeVisible();
    await page.getByRole('combobox', { name: 'Kind' }).click();
    await page.getByRole('option', { name: 'Formula' }).click();
    await expect(count).toHaveText('1 of 2 rules');
    await page.getByRole('checkbox', { name: 'Show archived' }).click();
    await expect(count).toHaveText('2 of 3 rules'); // the archived rule is in the whole once it is shown
  });

  // BLD-LISTS-RULES-COUNT-THIRD-LINE-BAND: the Rules list on a 380-410 px phone with 10 or more rules put the count alone on a third line (the reserve for "88 of 88 rules" did not fit beside Kind and Show archived).
  for (const width of [360, 380, 390, 410]) {
    test(`the Rules count sits beside Kind and Show archived, not on a third line, with 10 rules at ${width} touch`, async ({ browser }) => {
      const api = await platformAs('alice');
      const ws = await api.post<WorkspaceDTO>('/v1/workspaces', { name: `Rules ${uniqueKey('w').slice(-6)}` });
      for (let i = 0; i < 10; i++) await api.post(`/v1/workspaces/${ws.id}/rules`, { key: `rule_${i}`, name: `rule_${i}`, kind: 'expression' });
      const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'builder');
        await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/rules`);
        const bar = page.getByRole('group', { name: 'List toolbar' });
        await expect(bar.getByRole('status')).toHaveText('10 rules');
        const kind = (await bar.getByRole('combobox', { name: 'Kind' }).boundingBox())!;
        const count = (await bar.getByRole('status').boundingBox())!;
        expect(count.y + count.height / 2, 'the count is level with the Kind filter (no third line)').toBeLessThan(kind.y + kind.height);
        expect(count.x, 'the count is right of the Kind filter').toBeGreaterThan(kind.x + kind.width);
      } finally {
        await ctx.close();
      }
    });
  }

  // BLD-LISTS-RULES-COUNT-SPACING: the count text has a space ("100 rules"), but the app font's space is 2 px at 12 px, which read as "100rules". The gap between the
  // number and the word must be at least 3 px (a real, rendered measurement of the characters, not of the text) at a phone, a tablet and a desktop width.
  test('the count has a visible gap between the number and the word', async ({ browser }) => {
    const api = await platformAs('alice');
    const ws = await api.post<WorkspaceDTO>('/v1/workspaces', { name: `Gap ${uniqueKey('w').slice(-6)}` });
    for (let i = 0; i < 2; i++) await api.post(`/v1/workspaces/${ws.id}/rules`, { key: `rule_${i}`, name: `rule_${i}`, kind: 'expression' });
    for (const width of [320, 390, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'builder');
        await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/rules`);
        const status = page.getByRole('group', { name: 'List toolbar' }).getByRole('status');
        await expect(status).toHaveText('2 rules');
        await page.evaluate(() => document.fonts.ready);
        const gap = await status.evaluate((el) => {
          const t = el.firstChild as Text;
          const at = (a: number, b: number) => { const r = document.createRange(); r.setStart(t, a); r.setEnd(t, b); return r.getBoundingClientRect(); };
          const i = t.data.indexOf(' ');
          return at(i + 1, i + 2).left - at(i - 1, i).right;
        });
        expect(gap, `the gap between "2" and "rules" at ${width} px`).toBeGreaterThanOrEqual(3);
      } finally {
        await ctx.close();
      }
    }
  });

  // BLD-LISTS-RULES-COUNT-320-360: the same at 100 or more rules ("100 of 100 rules" is wider), across the whole 320-400 band, touch and mouse. Below 400 px the visible label reads
  // "archived" (never hidden: a bare checkbox is not a labelled filter), Kind keeps its 144 px so "Decision table" is whole, and the count is either level with Kind or wrapped
  // cleanly on its own line below (when the row cannot hold it), never overlapping.
  test('the Rules count is level with Kind or cleanly below it with 100 rules from 320 to 400, "archived" stays visible, and Kind is not cut', async ({ browser }) => {
    test.setTimeout(420_000);
    const api = await platformAs('alice');
    const ws = await api.post<WorkspaceDTO>('/v1/workspaces', { name: `Rules ${uniqueKey('w').slice(-6)}` });
    for (let i = 0; i < 100; i++) await api.post(`/v1/workspaces/${ws.id}/rules`, { key: `rule_${i}`, name: `rule_${i}`, kind: 'expression' });
    for (const [width, touch] of [320, 340, 341, 350, 359, 360, 380, 400].flatMap((w) => [[w, true], [w, false]] as const)) {
      const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch });
      const page = await ctx.newPage();
      const what = `${width} ${touch ? 'touch' : 'mouse'}`;
      try {
        await signIn(page, 'alice', 'builder');
        await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/rules`);
        const bar = page.getByRole('group', { name: 'List toolbar' });
        await expect(bar.getByRole('status')).toHaveText('100 rules');
        await expect(bar.getByRole('checkbox', { name: 'Show archived' }), `one checkbox named Show archived at ${what}`).toHaveCount(1);
        const word = bar.locator('label', { has: page.getByRole('checkbox', { name: 'Show archived' }) }).getByText('archived');
        await expect(word, `the word "archived" is visible at ${what}`).toBeVisible();
        const readable = async (label: string) => {
          const kind = (await bar.getByRole('combobox', { name: 'Kind' }).boundingBox())!;
          const arch = (await word.boundingBox())!;
          const count = (await bar.getByRole('status').boundingBox())!;
          const level = count.y + count.height / 2 < kind.y + kind.height && count.x > arch.x + arch.width;
          const below = count.y >= Math.max(kind.y + kind.height, arch.y + arch.height) - 1;
          expect(level || below, `${label}: the count is level with Kind or on its own line below at ${what} (kind ${JSON.stringify(kind)}, count ${JSON.stringify(count)})`).toBe(true);
          const overlaps = (r: { x: number; y: number; width: number; height: number }) => count.x < r.x + r.width && r.x < count.x + count.width && count.y < r.y + r.height && r.y < count.y + count.height;
          expect(overlaps(kind) || overlaps(arch), `${label}: the count overlaps nothing at ${what}`).toBe(false);
        };
        await readable('100 rules');
        // the longest Kind label, which also makes the count "0 of 100 rules"
        await bar.getByRole('combobox', { name: 'Kind' }).click();
        await page.getByRole('option', { name: 'Decision table' }).click();
        await expect(bar.getByRole('status')).toHaveText('0 of 100 rules');
        const cut = await bar.getByRole('combobox', { name: 'Kind' }).evaluate((el) => {
          const v = el.querySelector('[data-slot=select-value]') ?? el;
          return { text: v.textContent, over: v.scrollWidth - v.clientWidth };
        });
        expect(cut.text).toBe('Decision table');
        expect(cut.over, `Kind shows "Decision table" whole at ${what}`).toBeLessThanOrEqual(0);
        await expect(word, `the word "archived" is still visible at ${what}`).toBeVisible();
        await readable('0 of 100 rules');
        const doc = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(doc, `the page does not scroll sideways at ${what}`).toBeLessThanOrEqual(0);
      } finally {
        await ctx.close();
      }
    }
  });

  test('Show archived on Functions is the same 24 px checkbox as on Forms and Rules, not a native input', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/functions`);
    const bar = page.getByRole('group', { name: 'List toolbar' });
    await expect(bar.locator('input[type=checkbox]')).toHaveCount(0);
    const box = await bar.getByRole('checkbox', { name: 'Show archived' }).boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(24);
    expect(box!.height).toBeGreaterThanOrEqual(24);
    await bar.getByRole('checkbox', { name: 'Show archived' }).click();
    await expect(bar.getByRole('checkbox', { name: 'Show archived' })).toBeChecked();
  });

  test('Show more starts again at the first page when the search or the status changes', async ({ page }) => {
    test.setTimeout(240_000);
    const api = await platformAs('alice');
    const ws = await api.post<WorkspaceDTO>('/v1/workspaces', { name: `Many ${uniqueKey('w').slice(-6)}` });
    for (let i = 0; i < 51; i += 1) await api.post(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey(`wf${i}`), name: `Flow ${String(i).padStart(2, '0')}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/workflows`);
    const rows = page.getByTestId('workflow-row');
    await expect(rows).toHaveCount(50);
    await page.getByTestId('workflows-more').click();
    await expect(rows).toHaveCount(51);
    const bar = page.getByRole('group', { name: 'List toolbar' });
    await bar.getByRole('searchbox', { name: 'Search workflows' }).fill('Flow');
    await bar.getByRole('searchbox', { name: 'Search workflows' }).fill('');
    await expect(rows).toHaveCount(50); // search reset the page size
    await page.getByTestId('workflows-more').click();
    await expect(rows).toHaveCount(51);
    await bar.getByRole('button', { name: /^Status/ }).click();
    await page.getByRole('menuitemradio', { name: 'Not published', exact: true }).click();
    await bar.getByRole('button', { name: /^Status/ }).click();
    await page.getByRole('menuitemradio', { name: 'Any', exact: true }).click();
    await expect(rows).toHaveCount(50); // so did the status filter
  });

  test.describe('on a touch tablet (1180 wide)', () => {
    test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
    for (const path of ['rules', 'workflows', 'forms', 'functions', 'reports']) {
      test(`the ${path} search box and filters are as tall as the buttons beside them, and the toolbar row grows with them`, async ({ page }) => {
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER}/${path}`);
        const bar = page.getByRole('group', { name: 'List toolbar' });
        await expect(bar.getByRole('searchbox')).toBeVisible();
        const m = await bar.evaluate((el) => {
          const r = (e: Element) => {
            const b = e.getBoundingClientRect();
            return { top: b.top, bottom: b.bottom, height: Math.round(b.height) };
          };
          const row = r(el);
          const controls = [...el.querySelectorAll('input[type=search], [role=combobox], button')].filter((e) => e.getBoundingClientRect().height > 0).map((e) => ({ name: (e.getAttribute('aria-label') ?? e.textContent ?? e.tagName).trim().slice(0, 20), ...r(e) }));
          return { row, controls };
        });
        const search = m.controls.find((c) => /^search/i.test(c.name));
        expect(search!.height).toBeGreaterThanOrEqual(44);
        for (const c of m.controls.filter((c) => /^(Status|Kind)/.test(c.name))) expect(c.height, `${c.name} is a 44 px control`).toBeGreaterThanOrEqual(44);
        // the row keeps the space a 28 px control has in the 40 px row (6 px): nothing touches or crosses its lines (4 px at least)
        for (const c of m.controls) {
          expect(m.row.top, `${c.name}: row top ${m.row.top} vs control top ${c.top}`).toBeLessThanOrEqual(c.top - 4);
          expect(m.row.bottom, `${c.name}: row bottom ${m.row.bottom} vs control bottom ${c.bottom}`).toBeGreaterThanOrEqual(c.bottom + 4);
        }
      });
    }
  });

  test('Show archived on Functions draws a focus ring when it is reached by the keyboard', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/functions`);
    const box = page.getByRole('checkbox', { name: 'Show archived' });
    const ring = () => box.evaluate((el) => {
      const inner = el.querySelector('[data-slot=checkbox-box]')!;
      const cs = getComputedStyle(inner);
      return { shadow: cs.boxShadow, border: cs.borderColor };
    });
    const before = await ring();
    await page.getByRole('searchbox').focus();
    for (let i = 0; i < 12 && !(await box.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
    await expect(box).toBeFocused();
    const after = await ring();
    expect(after.shadow, 'a 3 px ring is drawn around the box').not.toBe('none');
    expect(after.shadow).not.toBe(before.shadow);
    expect(after.border, 'the border takes the ring colour').not.toBe(before.border);
  });

  test('the New module dialog scrolls on a phone, so Create module stays reachable', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/modules`);
    await page.getByRole('button', { name: 'New module' }).click();
    const dialog = page.getByRole('dialog', { name: 'New module' });
    const box = await dialog.boundingBox();
    expect(box!.height).toBeLessThanOrEqual(844);
    await dialog.getByRole('button', { name: 'Create module' }).scrollIntoViewIfNeeded();
    await expect(dialog.getByRole('button', { name: 'Create module' })).toBeInViewport({ ratio: 1 });
  });

  for (const [width, height] of [[1024, 768], [1440, 900]] as const) {
    test(`the module dialog keeps its buttons in view at ${width}x${height}, also after the last icon is chosen`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER}/modules`);
      await page.getByRole('button', { name: 'New module' }).first().click();
      const dialog = page.getByRole('dialog', { name: 'New module' });
      const create = dialog.getByRole('button', { name: 'Create module' });
      await expect(create).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
      await dialog.getByRole('radio', { name: 'Default' }).first().focus();
      const icons = dialog.getByRole('radiogroup', { name: 'Icon' }).getByRole('radio');
      await icons.last().check();
      await expect(icons.last()).toBeChecked();
      await expect(create).toBeInViewport({ ratio: 1 });
      expect((await dialog.boundingBox())!.height).toBeLessThanOrEqual(height);
    });
  }

  test('a module can be given an icon and a colour, and a save that does not touch them keeps them', async ({ page }) => {
    const api = await platformAs('alice');
    const name = `E2E look ${uniqueKey('m').slice(-6)}`;
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name, icon: '🚚', color: '#ff00aa' });
    const moduleNow = async () => (await api.get<ModuleDTO[]>(`/v1/workspaces/${WS}/modules`)).find((m) => m.id === mod.id)!;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/modules`);
    const row = page.getByTestId('module-row').filter({ hasText: name });
    const open = async () => {
      await row.getByRole('button', { name: 'Actions for' }).click();
      await page.getByRole('menuitem', { name: 'Edit' }).click();
      return page.getByRole('dialog', { name: 'Edit module' });
    };

    // a stored emoji and custom colour are shown as custom, and survive a rename that leaves them alone
    let dialog = await open();
    await expect(dialog.getByText('Current: custom')).toHaveCount(2);
    await dialog.getByLabel('Name').fill(`${name} 2`);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect.poll(async () => (await moduleNow()).name).toBe(`${name} 2`);
    expect(await moduleNow()).toMatchObject({ icon: '🚚', color: '#ff00aa' });

    // choosing an icon and a colour saves both
    dialog = await page.getByTestId('module-row').filter({ hasText: `${name} 2` }).getByRole('button', { name: 'Actions for' }).click().then(async () => {
      await page.getByRole('menuitem', { name: 'Edit' }).click();
      return page.getByRole('dialog', { name: 'Edit module' });
    });
    await dialog.getByRole('radio', { name: 'Wrench' }).check();
    await dialog.getByRole('radio', { name: 'Category 2' }).check();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect.poll(async () => (await moduleNow()).icon).toBe('wrench');
    await expect.poll(async () => (await moduleNow()).color).toBe('var(--category-2)');
    // the module's own icon is drawn in its colour (the row, the sidebar and the palette share ModuleIcon)
    await expect(page.getByTestId('module-row').filter({ hasText: `${name} 2` }).locator('svg[style*="--category-2"]').first()).toBeVisible();
  });

  test('a new module is created with the icon and colour chosen in the dialog', async ({ page }) => {
    const api = await platformAs('alice');
    const name = `E2E new ${uniqueKey('m').slice(-6)}`;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/modules`);
    await page.getByRole('button', { name: 'New module' }).click();
    const dialog = page.getByRole('dialog', { name: 'New module' });
    await dialog.getByLabel('Name').fill(name);
    await dialog.getByRole('radio', { name: 'Truck' }).check();
    await dialog.getByRole('radio', { name: 'Category 3' }).check();
    await dialog.getByRole('button', { name: 'Create module' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect.poll(async () => (await api.get<ModuleDTO[]>(`/v1/workspaces/${WS}/modules`)).find((m) => m.name === name)).toMatchObject({ icon: 'truck', color: 'var(--category-3)' });
  });
});

// Menu rows are touch targets: 44 px on a coarse pointer, unchanged (32 px) for mouse and keyboard, and a menu taller than the screen scrolls inside it.
test.describe('[builder-ui] list menus on touch @core', () => {
  // The row heights of the open menu, measured once its open animation (zoom/fade) has finished: a row read mid-animation is scaled (31.76 for 32, 43.98 for 44).
  // Deterministic, no timeouts: a frame so the animation has started, then wait on every animation of the menu until none is left.
  // Layout heights (Playwright boundingBox), as the other touch specs measure; getBoundingClientRect is scaled on an isMobile viewport.
  const rowHeights = async (page: import('@playwright/test').Page, role: 'menuitemradio' | 'menuitem') => {
    await page.getByRole('menu').evaluate(async (el) => {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      for (let a = el.getAnimations({ subtree: true }); a.length; a = el.getAnimations({ subtree: true })) await Promise.all(a.map((x) => x.finished.catch(() => undefined)));
    });
    return Promise.all((await page.getByRole(role).all()).map(async (r) => (await r.boundingBox())!.height));
  };

  test('Status menu rows are 44 px on touch', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/workflows`);
    await page.getByRole('group', { name: 'List toolbar' }).getByRole('button', { name: /^Status/ }).click();
    const heights = await rowHeights(page, 'menuitemradio');
    expect(heights.length).toBeGreaterThan(2);
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);
    await ctx.close();
  });

  test('Status menu rows stay 32 px for a mouse', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/workflows`);
    await page.getByRole('group', { name: 'List toolbar' }).getByRole('button', { name: /^Status/ }).click();
    for (const h of await rowHeights(page, 'menuitemradio')) expect(h).toBe(32);
  });

  test('a menu taller than a short phone screen scrolls inside it instead of running off', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 260 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER}/workflows`);
    // opened from the keyboard: on a 260 px screen the page's own blocks can sit over the button, and a click would wait on that hit-test
    await page.getByRole('group', { name: 'List toolbar' }).getByRole('button', { name: /^Status/ }).focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu');
    const m = await menu.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { bottom: r.bottom, top: r.top, scrolls: el.scrollHeight > el.clientHeight, overflowY: getComputedStyle(el).overflowY };
    });
    expect(m.top).toBeGreaterThanOrEqual(0);
    expect(m.bottom).toBeLessThanOrEqual(260);
    expect(m.overflowY).toBe('auto');
    expect(m.scrolls).toBe(true);
    await page.keyboard.press('Escape');
    await ctx.close();
  });
});

// UI-MENU-ITEMS-TOUCH-CMD: the rows of the comboboxes and pickers (CommandItem, also the command palettes' rows) are touch targets too.
// Measured on the Invite dialog's role picker; the palette dialogs add their own row padding, so they are not the subject.
test.describe('[builder-ui] command items on touch @core', () => {
  // Open the role picker, wait until its popover animations have finished (no timeouts), then read the layout height of every option.
  const optionHeights = async (page: import('@playwright/test').Page) => {
    await page.goto(`${BUILDER}/settings/members`);
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    await page.getByRole('dialog').locator('#invite-roles').click();
    const list = page.getByRole('listbox');
    await expect(list.getByRole('option').first()).toBeVisible();
    await list.evaluate(async (el) => {
      const root = el.closest('[data-slot=popover-content]') ?? el;
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      for (let a = root.getAnimations({ subtree: true }); a.length; a = root.getAnimations({ subtree: true })) await Promise.all(a.map((x) => x.finished.catch(() => undefined)));
    });
    return Promise.all((await list.getByRole('option').all()).map(async (o) => (await o.boundingBox())!.height));
  };
  for (const [label, viewport] of [['touch 1180x820', { width: 1180, height: 820 }], ['touch 390x844', { width: 390, height: 844 }]] as const) {
    test(`the role picker rows are 44 px on ${label}`, async ({ browser }) => {
      const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      try {
        await signIn(page, 'alice', 'builder');
        const heights = await optionHeights(page);
        expect(heights.length).toBeGreaterThan(1);
        for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);
      } finally {
        await ctx.close();
      }
    });
  }
  // UI-POPOVER-AVAILABLE-HEIGHT: on a short phone screen the popover must not grow past the room it has; the list scrolls inside it.
  test('the role picker search box stays on screen at 390x500 touch', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 500 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER}/settings/members`);
      await page.getByRole('button', { name: 'Invite', exact: true }).click();
      await page.getByRole('dialog').locator('#invite-roles').click();
      const list = page.getByRole('listbox');
      await expect(list.getByRole('option').first()).toBeVisible();
      const search = page.locator('[data-slot=popover-content] input').first();
      await expect(search).toBeVisible();
      const m = await page.locator('[data-slot=popover-content]').first().evaluate((el) => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, h: innerHeight }));
      const box = (await search.boundingBox())!;
      expect(box.y, `search top (popover ${m.top}..${m.bottom} of ${m.h})`).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(500);
      // arrowing through the list never scrolls the search box (or the popover itself) out of view: only the list scrolls
      const content = page.locator('[data-slot=popover-content]').first();
      for (let step = 1; step <= 9; step++) {
        await page.keyboard.press('ArrowDown');
        const at = await search.boundingBox();
        expect(at && at.y >= 0 && at.y + at.height <= 500, `search box on screen after arrow ${step}`).toBe(true);
      }
      expect(await content.evaluate((el) => el.scrollTop), 'the popover itself did not scroll').toBe(0);
    } finally {
      await ctx.close();
    }
  });
  test('the role picker rows stay 32 px with a mouse', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page, 'alice', 'builder');
    const heights = await optionHeights(page);
    expect(heights.length).toBeGreaterThan(1);
    for (const h of heights) expect(h).toBe(32);
  });
});
