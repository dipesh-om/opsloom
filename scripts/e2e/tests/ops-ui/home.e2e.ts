import { expect, test } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// OPS-B3: the workspace address shows Home. Its four blocks load and fail on their own; the due-date tiles exist only when the workspace has a timed run.
const OPS = `/${WORKSPACE.slug}`;
const timed = (over: object = {}) => ({ runId: 'r1', runNo: 1, workflowId: 'w', workflowName: 'W', state: { key: 's', name: 'S' }, tableId: null, rowId: null, timerKey: 't', action: 'notify', dueAt: new Date(Date.now() + 864e5).toISOString(), remainingMinutes: 1440, status: 'ok', ...over });

test.afterEach(archiveFixtures);

test.describe('[ops-ui] home @core', () => {
  test('opening the workspace shows Home with its blocks', async ({ page }) => {
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(page).toHaveURL(OPS);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.getByText(/^Hello, /)).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('home-tile-waiting')).toHaveText(/^\d+\+?$/);
    await expect(page.getByRole('region', { name: 'Waiting on you' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Modules' })).toBeVisible();
  });


  test('with no timed run there are no due-date tiles or block', async ({ page }) => {
    await page.route('**/runs/sla**', (route) => route.fulfill({ json: { items: [], nextCursor: null } }));
    await signIn(page, 'alice', 'ops');
    const answered = page.waitForResponse((r) => r.url().includes('/runs/sla'));
    await page.goto(OPS);
    await answered;
    await expect(page.getByRole('region', { name: 'Waiting on you' })).toBeVisible();
    await expect(page.getByTestId('home-tile-waiting')).toBeVisible();
    await expect(page.getByTestId('home-tile-overdue')).toHaveCount(0);
    await expect(page.getByTestId('home-tile-at-risk')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Due soon and overdue' })).toHaveCount(0);
  });

  test('with timers but nothing late the tiles read zero', async ({ page }) => {
    await page.route('**/runs/sla**', (route) => {
      const status = new URL(route.request().url()).searchParams.get('status');
      return route.fulfill({ json: { items: status ? [] : [timed()], nextCursor: null } });
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(page.getByTestId('home-tile-overdue')).toHaveText(/^0$/);
    await expect(page.getByTestId('home-tile-at-risk')).toHaveText(/^0$/);
  });

  test('an overdue run is listed with how late it is', async ({ page }) => {
    await page.route('**/runs/sla**', (route) => {
      const status = new URL(route.request().url()).searchParams.get('status');
      const late = timed({ runId: 'late1', status: 'breached', remainingMinutes: -185, dueAt: new Date(Date.now() - 185 * 6e4).toISOString() });
      return route.fulfill({ json: { items: status === 'breached' || !status ? [late] : [], nextCursor: null } });
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(page.getByTestId('home-tile-overdue')).toHaveText(/^1$/);
    await expect(page.getByRole('region', { name: 'Due soon and overdue' })).toContainText('3 h late');
  });

  test('one failed block does not blank the page', async ({ page }) => {
    await page.route('**/recent-runs**', (route) => route.fulfill({ status: 500, json: { code: 'internal', message: 'boom' } }));
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(page.getByRole('region', { name: 'Waiting on you' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Recent activity' }).getByRole('button', { name: 'Retry' })).toBeVisible();
  });
});

// The take-action dialog from a Home row: needs the engine and the T2 users (erin has no stand-in on T1).
test.describe('[ops-ui] home take-action @full', () => {
  test.beforeEach(async () => {
    await requires('engine');
  });

  test('a waiting row acts through the same dialog as My tasks', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable({ withWorkflow: true });
    const api = await apiAs('alice');
    await api.post(`/v1/tables/${fx.itemsId}/rows/${fx.rows['apple']}/runs/${fx.columns.status!.id}`, { input: {} });
    await signIn(page, 'erin', 'ops');
    await page.goto(OPS);
    const row = page.getByRole('region', { name: 'Waiting on you' }).getByTestId('task-item').first();
    await row.getByRole('button').first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });
});

// OPS-B-HOME-POLISH: phone layout and touch. Written first; they fail on the Home of wb#766.
test.describe('[ops-ui] home phone @core', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('no back arrow to itself, and the blocks read Waiting, Due, Modules, Recent', async ({ page }) => {
    await page.route('**/runs/sla**', (route) => {
      const status = new URL(route.request().url()).searchParams.get('status');
      return route.fulfill({ json: { items: status === 'breached' || !status ? [timed({ runId: 'late1', status: 'breached', remainingMinutes: -90 })] : [], nextCursor: null } });
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(page.getByRole('region', { name: 'Due soon and overdue' })).toBeVisible();
    await expect(page.locator('header[data-slot="page-header"]').getByRole('link', { name: /^Back/ })).toHaveCount(0);
    const tops: number[] = [];
    for (const name of ['Waiting on you', 'Due soon and overdue', 'Modules', 'Recent activity']) {
      const region = page.getByRole('region', { name });
      if ((await region.count()) === 0) continue; // Recent is not rendered when there are no runs
      tops.push((await region.boundingBox())!.y);
    }
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
  });

  test('the Waiting on you tile reads 200+ from the first page, then the exact count from my-tasks/count (1,000+ when capped)', async ({ page }) => {
    const task = (i: number) => ({ run: { id: `r${i}`, runNo: i, workflowId: 'w', workflowName: 'Inspection', status: 'running', state: { key: 's', name: 'Open' }, tableId: null, rowId: null, statusColumnId: null, startedBy: null, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, row: null, transitions: [] });
    await page.route('**/my-tasks**', (route) => route.fulfill({ json: { items: Array.from({ length: 200 }, (_, i) => task(i + 1)), nextCursor: 'more' } }));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let answer = { total: 333, byTable: {}, capped: false };
    await page.route('**/my-tasks/count', async (route) => {
      await gate; // the first page is on screen before the count answers
      await route.fulfill({ json: answer });
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(page.getByTestId('home-tile-waiting')).toHaveText('200+');
    release();
    await expect(page.getByTestId('home-tile-waiting')).toHaveText('333');
    answer = { total: 1000, byTable: {}, capped: true };
    await page.reload();
    await expect(page.getByTestId('home-tile-waiting')).toHaveText('1,000+');
  });

  test('a task title link is 44px high on touch', async ({ page }) => {
    await page.route('**/my-tasks**', (route) => route.fulfill({ json: { items: [{ run: { id: 'r9', runNo: 9, workflowId: 'w', workflowName: 'Inspection', status: 'running', state: { key: 's', name: 'Open' }, tableId: null, rowId: null, statusColumnId: null, startedBy: null, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, row: null, transitions: [] }], nextCursor: null } }));
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    const link = page.getByTestId('task-item').first().getByRole('link').first();
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });
});

test.describe('[ops-ui] home focus @core', () => {
  test('the due block has room around its heading for the focus ring', async ({ page }) => {
    await page.route('**/runs/sla**', (route) => {
      const status = new URL(route.request().url()).searchParams.get('status');
      return route.fulfill({ json: { items: status === 'breached' || !status ? [timed({ runId: 'late1', status: 'breached', remainingMinutes: -90 })] : [], nextCursor: null } });
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    const due = page.getByRole('region', { name: 'Due soon and overdue' });
    await expect(due).toBeVisible();
    expect(await due.evaluate((el) => parseFloat(getComputedStyle(el).paddingTop))).toBeGreaterThanOrEqual(4);
  });

  test('a tile focused from the keyboard shows the opaque 3px ring, not the browser outline; a mouse press shows none', async ({ page }) => {
    await page.route('**/runs/sla**', (route) => {
      const status = new URL(route.request().url()).searchParams.get('status');
      return route.fulfill({ json: { items: status === 'breached' || !status ? [timed({ runId: 'late1', status: 'breached', remainingMinutes: -90 })] : [], nextCursor: null } });
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    for (const id of ['home-tile-waiting', 'home-tile-overdue']) {
      const tile = page.getByTestId(id).locator('xpath=ancestor::a[1]');
      await expect(tile).toBeVisible();
      // the tile is focused by script (no count of Tab stops to depend on); the single Tab is only a keyboard input before it, not what the checks below rest on:
      // they read the tile's computed ring, and the mouse-press check at the end is what proves a pointer shows none
      await page.locator('body').click({ position: { x: 1, y: 1 } });
      await page.keyboard.press('Tab');
      await tile.focus();
      await expect(tile).toBeFocused();
      const look = await tile.evaluate((el) => ({ shadow: getComputedStyle(el).boxShadow, outline: getComputedStyle(el).outlineStyle }));
      expect(look.shadow, id).toMatch(/\b3px\b/); // the ring: a 3px spread
      expect(look.outline, id).toBe('none');
      // the colour is the opaque ring token (ring-ring/50 would not equal it): same serialisation as a probe with var(--ring)
      const token = await page.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.boxShadow = '0 0 0 3px var(--ring)';
        document.body.appendChild(probe);
        const v = getComputedStyle(probe).boxShadow;
        probe.remove();
        return v;
      });
      expect(look.shadow.split(/,(?![^(]*\))/).map((x) => x.trim()), id).toContain(token);
    }
    // a mouse press on a tile focuses it without :focus-visible: no ring (released off the tile, so nothing navigates)
    const waiting = page.getByTestId('home-tile-waiting').locator('xpath=ancestor::a[1]');
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await waiting.hover();
    await page.mouse.down();
    expect(await waiting.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
    await page.mouse.move(1, 1);
    await page.mouse.up();
  });

  test('the tiles leave room for their ring: neighbours and the edges of the scrolling main area (which would clip it) are at least 3px away', async ({ page }) => {
    await page.route('**/runs/sla**', (route) => {
      const status = new URL(route.request().url()).searchParams.get('status');
      return route.fulfill({ json: { items: status === 'breached' || !status ? [timed({ runId: 'late1', status: 'breached', remainingMinutes: -90 })] : [], nextCursor: null } });
    });
    await signIn(page, 'alice', 'ops');
    for (const width of [390, 820, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(OPS);
      const boxes = [];
      for (const id of ['home-tile-waiting', 'home-tile-overdue', 'home-tile-at-risk']) boxes.push((await page.getByTestId(id).locator('xpath=ancestor::*[self::a or self::div][1]').boundingBox())!);
      const scroller = (await page.locator('#main').boundingBox())!; // overflow-y-auto: it clips what sticks out of it
      expect(boxes[0].x - scroller.x, `${width}: left edge`).toBeGreaterThanOrEqual(3);
      expect(scroller.x + scroller.width - (boxes[boxes.length - 1].x + boxes[boxes.length - 1].width), `${width}: right edge`).toBeGreaterThanOrEqual(3);
      for (let i = 1; i < boxes.length; i++) {
        const sideBySide = Math.abs(boxes[i].y - boxes[i - 1].y) < 1;
        const gap = sideBySide ? boxes[i].x - (boxes[i - 1].x + boxes[i - 1].width) : boxes[i].y - (boxes[i - 1].y + boxes[i - 1].height);
        expect(gap, `${width}: tile ${i}`).toBeGreaterThanOrEqual(6);
      }
    }
  });
});

// The desktop grid keeps main's spacing: the right column is as tall as its blocks (24px apart), and Modules sits 24px under the taller column.
test.describe('[ops-ui] home desktop spacing @core', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const now = new Date().toISOString();
  const task = (n: number) => ({ run: { id: `t${n}`, runNo: n, workflowId: 'w', workflowName: 'Inspection', status: 'running', state: { key: 's', name: 'Open' }, tableId: null, rowId: null, statusColumnId: null, startedBy: null, startedAt: now, updatedAt: now }, row: null, transitions: [] });
  const run = (n: number) => ({ id: `r${n}`, runNo: n, workflowId: 'w', workflowName: 'Inspection', status: 'running', state: { key: 's', name: 'Open' }, tableId: null, rowId: null, statusColumnId: null, startedBy: null, startedAt: now, updatedAt: now });
  const mock = async (page: import('@playwright/test').Page, tasks: number, overdue: boolean) => {
    await page.route('**/my-tasks**', (r) => r.fulfill({ json: { items: Array.from({ length: tasks }, (_, i) => task(i + 1)), nextCursor: null } }));
    await page.route('**/recent-runs**', (r) => r.fulfill({ json: { items: [1, 2, 3, 4, 5].map(run), nextCursor: null } }));
    await page.route('**/runs/sla**', (r) => {
      const status = new URL(r.request().url()).searchParams.get('status');
      const items = overdue && status !== 'at_risk' ? [timed({ runId: 'late1', status: 'breached', remainingMinutes: -90 })] : [];
      return r.fulfill({ json: { items, nextCursor: null } });
    });
  };
  const box = async (page: import('@playwright/test').Page, name: string) => (await page.getByRole('region', { name }).boundingBox())!;

  // Everything the layout depends on is on screen and the mocked requests are done, so the boxes are final.
  const settled = async (page: import('@playwright/test').Page, tasks: number) => {
    await expect(page.getByTestId('task-item')).toHaveCount(tasks);
    await expect(page.getByRole('region', { name: 'Recent activity' }).getByRole('listitem')).toHaveCount(5);
    await expect(page.getByRole('region', { name: 'Modules' })).toBeVisible();
    await page.waitForLoadState('networkidle');
  };

  // Bottom edge (page y) of a region's last child: the content, ignoring any stretch of the region's own box.
  const contentBottom = (page: import('@playwright/test').Page, name: string) =>
    page.getByRole('region', { name }).evaluate((el) => el.lastElementChild!.getBoundingClientRect().bottom + window.scrollY);

  test('Recent sits 24px under the Due content, however tall Waiting is', async ({ page }) => {
    await mock(page, 8, true);
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await settled(page, 8);
    const due = await box(page, 'Due soon and overdue');
    const recent = await box(page, 'Recent activity');
    const waiting = await box(page, 'Waiting on you');
    expect(waiting.height).toBeGreaterThan(due.height + recent.height); // the case that used to stretch the right column
    // The due block has p-2 -m-2 (room for its focus ring): its box ends 8px below its content. A stretched Due section (the old grid) ends further below.
    const pad = await page.getByRole('region', { name: 'Due soon and overdue' }).evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
    const dueContent = await contentBottom(page, 'Due soon and overdue');
    expect(Math.abs(due.y + due.height - pad - dueContent)).toBeLessThanOrEqual(1);
    expect(Math.abs(recent.y - dueContent - 24)).toBeLessThanOrEqual(1);
  });

  test('Modules sits 24px under Recent when Recent is the tallest block and Due is hidden', async ({ page }) => {
    await mock(page, 1, false);
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await settled(page, 1);
    const recent = await box(page, 'Recent activity');
    const modules = await box(page, 'Modules');
    // Waiting's box stretches to its grid row, so judge its content: one task row is shorter than five recent runs.
    expect(await contentBottom(page, 'Waiting on you')).toBeLessThan(recent.y + recent.height);
    expect(Math.abs(modules.y - (recent.y + recent.height) - 24)).toBeLessThanOrEqual(1); // the old grid left an empty row: +48
  });
});
