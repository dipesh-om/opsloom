import { expect, test, type Locator, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { createRow, createTable, createWorkflow, fire, publish, startRun, type FixtureTable } from '../../support/factory';
import { actionCell, cell, gridRowNames, header, rowByName, saveViewAs } from '../../support/grid';
import { readFile } from 'node:fs/promises';

/** The row names on screen, sorted: the grid lists newest first, these tests are about WHICH rows show, not their order. */
const shownRows = async (page: import('@playwright/test').Page): Promise<string[]> => [...(await gridRowNames(page))].sort();
import { requires } from '../../support/requires';

// The ops table shows and acts on the rows waiting on the signed-in user: the sidebar badge is its own link to the table with ?waiting=me,
// that filter lists the whole table's waiting rows ("2 of 4 rows"), and the actions are in the grid's own Action column (the last column; pinned at the right while the filter is on):
// a waiting row has its first action by name plus a "More actions" menu, a row with no state has Start, any other row is empty. The Status
// column is the pill only. Fixture: four rows of one table; two sit in "Submitted for mandate" (alice has tasks on them), one is approved
// (final) and one has no run, so A and B are waiting, C is finished (empty Action cell) and D is not started (Start).
const OPS = `/${WORKSPACE.slug}`;
const LONG = 'Submitted for mandate';

test.beforeEach(async () => {
  await requires('engine');
});
test.afterEach(archiveFixtures);

interface Fixture { table: FixtureTable; names: string[]; rowIds: string[] }

/** `waitingState` is the key of the state the waiting rows sit in (its name is the pill label). */
async function makeFixture(waitingState = 'submitted_for_mandate', extraColumns = 0, approveKey = 'approve_mandate'): Promise<Fixture> {
  const api = await apiAs('alice');
  const table = await createTable(api, { ws: WORKSPACE.slug, columns: [{ key: 'name', label: 'Name', type: 'text' }, ...Array.from({ length: extraColumns }, (_, i) => ({ key: `extra_${i}`, label: `Extra ${i}`, type: 'text' as const }))] });
  const wf = await createWorkflow(api, {
    tableId: table.id,
    name: 'mandate',
    statusColumn: { key: 'flow', label: 'Flow' },
    startPolicy: 'manual',
    states: ['draft', waitingState, 'mandate_approved', 'rejected'],
    finals: ['mandate_approved', 'rejected'],
    transitions: [
      { key: 'submit', from: 'draft', to: waitingState, roles: [] },
      { key: approveKey, from: waitingState, to: 'mandate_approved', roles: [] },
      { key: 'send_back', from: waitingState, to: 'draft', roles: [] },
      { key: 'reject', from: waitingState, to: 'rejected', roles: [] },
    ],
  });
  await publish(api, wf);
  const names = ['Mandate A', 'Mandate B', 'Mandate C', 'Mandate D'];
  const rows: string[] = [];
  for (const name of names) rows.push((await createRow(api, table.id, extraColumns ? { name, extra_0: 'North' } : { name })).id);
  for (const [i, rowId] of rows.slice(0, 3).entries()) {
    const { runId } = await startRun(api, { tableId: table.id, rowId, workflowId: wf.id });
    await fire(api, runId, 'submit');
    if (i === 2) await fire(api, runId, approveKey); // C is finished: nothing waits on it
  }
  return { table, names, rowIds: rows };
}

/** The sidebar badge of THIS table (a populated stack has one per table). */
const badgeOf = (fx: Fixture) => `[data-testid="table-waiting"][href*="${fx.table.id}"]`;

const tableUrl = (fx: Fixture, query = '') => `${OPS}/t/${fx.table.id}${query}`;
const status = (page: Page, row: string): Locator => cell(page, row, 'flow');
const named = (page: Page, row: string): Locator => actionCell(page, row).getByRole('button', { name: /^Approve mandate on / });
const more = (page: Page, row: string): Locator => actionCell(page, row).getByRole('button', { name: /^More actions on / });
const start = (page: Page, row: string): Locator => actionCell(page, row).getByRole('button', { name: /^Start( on |$)/ });

async function openTable(page: Page, fx: Fixture, query = '') {
  await signIn(page, 'alice', 'ops');
  await page.goto(tableUrl(fx, query));
}

test.describe('[ops-ui] waiting on me: the badge, the filter and the Action column @full', () => {
  test('the sidebar badge is its own link to the filtered table; the table name still opens the plain table', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    await openTable(page, fx);
    await expect(cell(page, 'Mandate A', 'name')).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Workspace' });
    const badge = nav.locator(badgeOf(fx));
    await expect(badge).toHaveText(/^2\+?$/);
    await expect(badge).toHaveAttribute('href', new RegExp(`/t/${fx.table.id}\\?waiting=me$`));
    // the badge is not inside the name link (no nested links)
    expect(await badge.evaluate((e) => !!e.parentElement?.closest('a'))).toBe(false);
    const nameLink = nav.locator(`[data-sidebar="menu-sub-button"][href$="/t/${fx.table.id}"]`);
    await expect(nameLink).toHaveAttribute('href', new RegExp(`/t/${fx.table.id}$`));
    await badge.click();
    await expect(page).toHaveURL(new RegExp(`/t/${fx.table.id}\\?waiting=me$`));
    await expect(page.getByTestId('waiting-chip')).toBeVisible();
  });

  test('the filter shows the chip and "2 of 4 rows"; each waiting row has the named button and a More menu in the Action column, the Status cell is the pill only; clearing restores all rows in order', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    await openTable(page, fx, '?waiting=me');
    const chip = page.getByTestId('waiting-chip');
    await expect(chip).toContainText('Waiting on me');
    await expect(page.getByText('2 of 4 rows')).toBeVisible();
    await expect.poll(() => shownRows(page)).toEqual(['Mandate A', 'Mandate B']);
    for (const row of ['Mandate A', 'Mandate B']) {
      await expect(status(page, row)).toContainText(LONG);
      await expect(status(page, row).getByRole('button')).toHaveCount(0); // the pill only: no named button, no More, no chevron
      await expect(named(page, row)).toBeVisible();
    }
    await more(page, 'Mandate A').click();
    await expect(page.getByRole('menuitem')).toHaveText(['Send back', 'Reject']);
    await page.keyboard.press('Escape');

    await chip.getByRole('button', { name: 'Clear Waiting on me filter' }).click();
    await expect(page).not.toHaveURL(/waiting=/);
    await expect(chip).toHaveCount(0);
    await expect.poll(() => shownRows(page)).toEqual([...fx.names].sort()); // all four rows again
    await expect(named(page, 'Mandate B')).toBeVisible();
    await expect(more(page, 'Mandate B')).toBeVisible();
    // finished (C): an empty Action cell, no chevron, no dash; not started (D): Start
    await expect(actionCell(page, 'Mandate C').getByRole('button')).toHaveCount(0);
    await expect(actionCell(page, 'Mandate C')).toHaveText('');
    await expect(start(page, 'Mandate D')).toBeVisible();
    await expect(actionCell(page, 'Mandate D').getByRole('button', { name: /^(Approve mandate|More actions)/ })).toHaveCount(0);
    for (const row of fx.names) await expect(status(page, row).getByRole('button')).toHaveCount(0);
  });

  // A long action name is cut with an ellipsis, never dropped for a lone menu: the full name is the title (only when cut) and the accessible name.
  test('a 35-letter action name: the named button is cut with an ellipsis, its title and accessible name are the full name, More actions stays in the cell, and the button opens that action', async ({ page }) => {
    test.setTimeout(120_000);
    const full = 'Confirm facility raise drawdown now';
    const fx = await makeFixture('submitted_for_mandate', 0, 'confirm_facility_raise_drawdown_now');
    await openTable(page, fx);
    const long = actionCell(page, 'Mandate A').getByRole('button', { name: new RegExp(`^${full} on `) });
    await expect(long).toBeVisible();
    await expect(long).toHaveAttribute('title', full);
    const label = long.locator('[data-action-label]');
    expect(await label.evaluate((e) => e.scrollWidth > e.clientWidth), 'the text is cut').toBe(true);
    // and clipped with an ellipsis (scrollWidth > clientWidth is also true for text that spills out): without `truncate` this fails
    const clip = await label.evaluate((e) => { const s = getComputedStyle(e); return { overflow: s.overflow, textOverflow: s.textOverflow }; });
    expect(clip, 'the label is clipped with an ellipsis').toEqual({ overflow: 'hidden', textOverflow: 'ellipsis' });
    const lb = (await label.boundingBox())!;
    const bb0 = (await long.boundingBox())!;
    expect(lb.x + lb.width, 'the cut text stays inside the button').toBeLessThanOrEqual(bb0.x + bb0.width + 0.5);
    const keep = more(page, 'Mandate A');
    await expect(keep).toBeVisible();
    const c = (await actionCell(page, 'Mandate A').boundingBox())!;
    const m = (await keep.boundingBox())!;
    const b = (await long.boundingBox())!;
    expect(m.x + m.width, 'More actions ends inside the cell').toBeLessThanOrEqual(c.x + c.width + 0.5);
    expect(b.x + b.width, 'the button ends before More actions').toBeLessThanOrEqual(m.x + 0.5);
    await keep.click(); // More actions holds the others, not the main action
    await expect(page.getByRole('menuitem', { name: 'Send back', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: full, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await long.click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  // at 180 px "Approve mandate" is cut by a few px (the human's choice, task point 5): a short name here is "Approve"
  test('a short action name has no title and is not cut', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture('submitted_for_mandate', 0, 'approve');
    await openTable(page, fx);
    const short = actionCell(page, 'Mandate A').getByRole('button', { name: /^Approve on / });
    await expect(short).toBeVisible();
    await expect(short).not.toHaveAttribute('title', /.+/);
    expect(await short.locator('[data-action-label]').evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(false);
  });

  test('a click on the button opens the dialog and not the row; taking the action makes the row leave the filtered list', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    await openTable(page, fx, '?waiting=me');
    await expect(named(page, 'Mandate A')).toBeVisible();
    await named(page, 'Mandate A').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`${OPS}/t/${fx.table.id}`); // still the table, not the record page
    await page.getByTestId('action-submit').click();
    await expect(dialog).toHaveCount(0);
    await expect(rowByName(page, 'Mandate A')).toHaveCount(0);
    await expect(page.getByText('1 of 4 rows')).toBeVisible();
    await expect(page.locator(badgeOf(fx))).toHaveText(/^1\+?$/);
  });

  test('nothing waiting: the empty state offers Show all rows', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    const api = await apiAs('alice');
    for (const t of (await api.get<{ items: { run: { id: string; rowId: string }; transitions: { key: string }[] }[] }>(`/v1/workspaces/${WORKSPACE.slug}/my-tasks?table=${fx.table.id}&limit=200`)).items) {
      await fire(api, t.run.id, 'reject');
    }
    await openTable(page, fx, '?waiting=me');
    const empty = page.getByTestId('nothing-waiting');
    await expect(empty).toContainText('Nothing is waiting on you here');
    await empty.getByRole('button', { name: 'Show all rows' }).click();
    await expect(page).not.toHaveURL(/waiting=/);
    await expect.poll(() => shownRows(page)).toEqual([...fx.names].sort());
  });

  test('a long state label in a narrow Status column: the pill is cut with its full text in a tooltip, and nothing else is in the cell', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    const api = await apiAs('alice');
    await api.put(`/v1/tables/${fx.table.id}/user-state`, {
      filters: [], sort: null, search: null, groupBy: null, viewId: null,
      columns: [{ key: 'name', position: 0 }, { key: 'flow', position: 1, width: 120 }],
    });
    await openTable(page, fx);
    await expect(named(page, 'Mandate A')).toBeVisible();
    const label = status(page, 'Mandate A').getByText(LONG);
    expect(await label.evaluate((e) => e.scrollWidth > e.clientWidth), 'the label is cut with an ellipsis').toBe(true);
    await expect(status(page, 'Mandate A').locator(`[title="${LONG}"]`)).toHaveCount(1);
    await expect(status(page, 'Mandate A').getByRole('button')).toHaveCount(0);
  });

  test('the Action column is not a data column: no menu, no drag, only its own resize handle; and a layout change saves nothing about it', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    await openTable(page, fx);
    await expect(named(page, 'Mandate A')).toBeVisible();
    const head = page.getByRole('columnheader', { name: 'Action', exact: true });
    await expect(head).toBeVisible();
    await expect(page.getByRole('button', { name: 'Action column menu' })).toHaveCount(0);
    await expect(page.getByRole('separator', { name: 'Resize Action' })).toHaveCount(1); // resizable (its width is the host's, see the width describe)
    expect(await head.getAttribute('draggable')).not.toBe('true');
    // resizing a real column saves a layout; the Action column is never in it
    const saved: unknown[] = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && /\/user-state$/.test(r.url())) saved.push(r.postDataJSON()); });
    const sep = page.getByRole('separator', { name: 'Resize Name' });
    const b = (await sep.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + 40, b.y + b.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => saved.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(JSON.stringify(saved)).not.toContain('__action');
  });

  // The wb#959 race, kept: the read the Action column takes its tasks from is held back (it will say the row has no task), Start is pressed
  // inside the hold, the app's refresh after the Start runs while the read is still held, and only then is the held answer released. The new
  // action must still be shown: the Start's refresh cancels the stale read. On a workspace with more than 200 tasks that read is the table's
  // (my-tasks?table=), sent after the shell's first page said there are more; it is the one held here, so the test goes red without the cancel
  // in invalidateMyTasks (the sidebar's first page is not what the Action column shows). Realtime is cut: a run_changed event would refetch fresh.
  test('Start pressed while the first my-tasks read is in flight ends with the new action shown', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let intercepted!: () => void;
    const caught = new Promise<void>((r) => { intercepted = r; });
    let first = true;
    await page.routeWebSocket(/\/v1\/realtime/, () => {});
    // The shell's first page (limit=200, no table) is answered as it is, plus a next cursor: that is what a workspace with more than 200 tasks
    // says, and it is the only thing that makes the table send its own my-tasks?table= read. The tasks themselves, the table read, the Start and the
    // refresh after it are all real; only the "there are more" flag is set, so the code under test (the cancel of the stale read) runs unchanged.
    await page.route(/\/v1\/workspaces\/[^/]+\/my-tasks\?(?!.*table=)(.*&)?limit=200(&|$)/, async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as { nextCursor?: string | null };
      await route.fulfill({ response: real, json: { ...body, nextCursor: body.nextCursor ?? 'more-than-200' } });
    });
    await page.route(/\/v1\/workspaces\/[^/]+\/my-tasks\?(.*&)?table=/, async (route) => {
      if (!first) return route.continue();
      first = false;
      const stale = await route.fetch(); // the answer as it is now: Mandate D has no task
      intercepted();
      await held;
      await route.fulfill({ response: stale });
    });
    await openTable(page, fx);
    await caught;
    await expect(start(page, 'Mandate D')).toBeVisible();
    const started = page.waitForResponse((r) => r.request().method() === 'POST' && /\/runs\//.test(r.url()));
    await start(page, 'Mandate D').click();
    await started;
    await page.waitForTimeout(1500); // the refresh after the Start runs while the stale read is still held
    release();
    await expect(actionCell(page, 'Mandate D').getByRole('button', { name: /^Submit on / })).toBeVisible({ timeout: 20_000 });
    await expect(start(page, 'Mandate D')).toHaveCount(0);
  });
});

// A wide table (many columns): the Action column is the last column and scrolls with the others, 180 px wide; it is pinned at the right edge
// only while the Waiting on me filter is on, and nothing scrolls when the filter toggles.
for (const width of [1440, 1024]) {
  test.describe(`[ops-ui] waiting on me: the Action column on a wide table at ${width}px @full`, () => {
    test.use({ viewport: { width, height: 800 } });
    const scroller = (page: Page) => page.locator('[data-slot="data-grid"]').first();
    const inside = async (page: Page, control: Locator) => {
      const g = (await scroller(page).boundingBox())!;
      const b = (await control.boundingBox())!;
      expect(b.x, 'the control starts inside the grid').toBeGreaterThanOrEqual(g.x - 0.5);
      expect(b.x + b.width, 'the control ends inside the grid').toBeLessThanOrEqual(g.x + g.width + 0.5);
    };
    const outsideRight = async (page: Page, control: Locator) => {
      const g = (await scroller(page).boundingBox())!;
      const b = (await control.boundingBox())!;
      expect(b.x, 'the control is past the grid\'s right edge until scrolled to').toBeGreaterThanOrEqual(g.x + g.width - 0.5);
    };
    /** The headers that stick (pinned columns), by label, in DOM order. */
    const sticky = (page: Page) => page.getByRole('columnheader').evaluateAll((hs) => hs.filter((h) => getComputedStyle(h).position === 'sticky').map((h) => h.getAttribute('aria-label')));

    test('filter off: Action is the last column, not sticky, 180 px; its buttons are past the edge until the grid is scrolled right, and nothing is pinned for it', async ({ page }) => {
      test.setTimeout(120_000);
      const fx = await makeFixture('submitted_for_mandate', 9);
      await openTable(page, fx);
      await expect(header(page, 'Action')).toBeVisible();
      const drawn = await page.getByRole('columnheader').evaluateAll((hs) => hs.filter((h) => h.getBoundingClientRect().height > 4).map((h) => h.getAttribute('aria-label')));
      expect(drawn.at(-1), 'the last column').toBe('Action');
      expect(await sticky(page)).not.toContain('Action');
      expect((await header(page, 'Action').boundingBox())!.width).toBeCloseTo(180, 0);
      await outsideRight(page, named(page, 'Mandate A'));
      await scroller(page).evaluate((e) => { e.scrollLeft = e.scrollWidth; });
      await expect(named(page, 'Mandate A')).toBeVisible();
      await inside(page, named(page, 'Mandate A'));
      await inside(page, more(page, 'Mandate A'));
      await inside(page, start(page, 'Mandate D'));
    });

    test('the filter on, from the badge link and from a fresh load: Action sticks at the grid\'s right edge, the buttons are in view, nothing scrolls, and clearing it lets the column scroll again', async ({ page }) => {
      test.setTimeout(120_000);
      const fx = await makeFixture('submitted_for_mandate', 9);
      await openTable(page, fx);
      await expect(named(page, 'Mandate A')).toBeAttached();
      expect(await sticky(page)).not.toContain('Action');
      await page.getByRole('navigation', { name: 'Workspace' }).locator(badgeOf(fx)).click();
      await expect(page.getByTestId('waiting-chip')).toBeVisible();
      await expect(named(page, 'Mandate A')).toBeVisible();
      expect(await sticky(page)).toContain('Action');
      await inside(page, named(page, 'Mandate A'));
      await inside(page, more(page, 'Mandate A'));
      const g = (await scroller(page).boundingBox())!;
      const h = (await header(page, 'Action').boundingBox())!;
      expect(h.x + h.width, 'the pinned header ends at the grid\'s right edge').toBeCloseTo(g.x + g.width, 0);
      expect(await scroller(page).evaluate((e) => e.scrollLeft), 'turning the filter on does not scroll the grid').toBe(0);
      await page.getByTestId('waiting-chip').getByRole('button', { name: 'Clear Waiting on me filter' }).click();
      await expect(page.getByTestId('waiting-chip')).toHaveCount(0);
      expect(await scroller(page).evaluate((e) => e.scrollLeft)).toBe(0);
      expect(await sticky(page)).not.toContain('Action');
      // a fresh load of the filtered link
      await page.goto(tableUrl(fx, '?waiting=me'));
      await expect(named(page, 'Mandate A')).toBeVisible();
      expect(await sticky(page)).toContain('Action');
      await inside(page, named(page, 'Mandate A'));
      await inside(page, more(page, 'Mandate A'));
    });
  });
}

// The width: 180 px to start, a handle on the Action header, kept per table in the person's browser, and in no saved layout, view, Columns chooser or export.
test.describe('[ops-ui] waiting on me: the Action column width @full', () => {
  test.use({ viewport: { width: 1440, height: 800 } });
  const widthOf = async (page: Page, label: string) => (await header(page, label).boundingBox())!.width;
  /** Drags a header's resize handle by `dx` px (positive: to the right). */
  const drag = async (page: Page, label: string, dx: number) => {
    const handle = page.getByRole('separator', { name: `Resize ${label}` });
    const b = (await handle.boundingBox())!;
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx / 2, y, { steps: 4 });
    await page.mouse.move(x + dx, y, { steps: 4 });
    await page.mouse.up();
  };

  test('not pinned: dragging the right-edge handle changes Action only, it is the same after a reload, and another table still has 180', async ({ page }) => {
    test.setTimeout(150_000);
    const fx = await makeFixture('submitted_for_mandate', 9);
    const other = await makeFixture('submitted_for_mandate', 9);
    await openTable(page, fx);
    await expect(header(page, 'Action')).toBeVisible();
    await page.getByRole('columnheader', { name: 'Extra 8' }).scrollIntoViewIfNeeded();
    const neighbour = await widthOf(page, 'Extra 8');
    await drag(page, 'Action', 70);
    await expect.poll(() => widthOf(page, 'Action')).toBeCloseTo(250, 0);
    expect(await widthOf(page, 'Extra 8'), 'the neighbour keeps its width').toBeCloseTo(neighbour, 0);
    await page.reload();
    await expect(header(page, 'Action')).toBeVisible();
    expect(await widthOf(page, 'Action'), 'the width is kept after a reload').toBeCloseTo(250, 0);
    await page.goto(tableUrl(other));
    await expect(header(page, 'Action')).toBeVisible();
    expect(await widthOf(page, 'Action'), 'another table is still 180').toBeCloseTo(180, 0);
  });

  test('pinned: the handle is on the left edge (drag left to widen), it beats the neighbour\'s handle at the same spot, and the neighbour does not change', async ({ page }) => {
    test.setTimeout(150_000);
    const fx = await makeFixture('submitted_for_mandate', 9);
    await openTable(page, fx, '?waiting=me');
    await expect(named(page, 'Mandate A')).toBeVisible();
    const handle = page.getByRole('separator', { name: 'Resize Action' });
    const hb = (await handle.boundingBox())!;
    const ab = (await header(page, 'Action').boundingBox())!;
    expect(hb.x + hb.width / 2, 'the handle is centred on the header\'s left edge').toBeCloseTo(ab.x, 0);
    // the element at the handle's centre is the Action handle, not the previous column's
    const top = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('aria-label'), { x: hb.x + hb.width / 2 + 1, y: hb.y + hb.height / 2 });
    expect(top).toBe('Resize Action');
    // scrolled fully right, the last data column (Flow) meets the pinned Action: only the Action handle may be at that edge
    const grid = page.locator('[data-slot="data-grid"]').first();
    await grid.evaluate((e) => { e.scrollLeft = e.scrollWidth; });
    await page.waitForTimeout(300);
    const hb2 = (await handle.boundingBox())!;
    const top2 = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('aria-label'), { x: hb2.x + hb2.width / 2, y: hb2.y + hb2.height / 2 });
    expect(top2, 'scrolled right: the Action handle wins').toBe('Resize Action');
    await expect(page.getByRole('separator', { name: 'Resize Flow' }), 'the last data column has no handle under the pinned Action').toHaveCount(0);
    await grid.evaluate((e) => { e.scrollLeft = 0; });
    await page.waitForTimeout(300);
    const neighbour = await widthOf(page, 'Extra 8').catch(() => null);
    await drag(page, 'Action', -60);
    await expect.poll(() => widthOf(page, 'Action')).toBeCloseTo(240, 0);
    if (neighbour !== null) expect(await widthOf(page, 'Extra 8')).toBeCloseTo(neighbour, 0);
    await drag(page, 'Action', 200); // narrower than the minimum: it stops at 129
    await expect.poll(() => widthOf(page, 'Action')).toBeCloseTo(129, 0);
    await expect(named(page, 'Mandate A')).toBeVisible(); // still the named button beside More, never the lone menu
    await expect(more(page, 'Mandate A')).toBeVisible();
    await page.reload();
    await expect(header(page, 'Action')).toBeVisible();
    expect(await widthOf(page, 'Action')).toBeCloseTo(129, 0);
  });

  test.describe('with a coarse pointer', () => {
    test.use({ hasTouch: true }); // Chromium reports (pointer: coarse)
    test('at the minimum width the named button is still shown beside More actions (44 px), never the lone menu', async ({ page }) => {
      test.setTimeout(150_000);
      const fx = await makeFixture('submitted_for_mandate', 9);
      await openTable(page, fx, '?waiting=me');
      await expect(named(page, 'Mandate A')).toBeVisible();
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      expect(await more(page, 'Mandate A').evaluate((e) => e.getBoundingClientRect().width), 'More is 44 px under a coarse pointer').toBeCloseTo(44, 0);
      await drag(page, 'Action', 400); // far narrower than the minimum
      await expect.poll(() => widthOf(page, 'Action')).toBeCloseTo(129, 0);
      await expect(named(page, 'Mandate A')).toBeVisible();
      await expect(more(page, 'Mandate A')).toBeVisible();
    });
  });

  /** The label of the resize handle on top at (x, y), or null when the element there is not inside a handle. */
  const handleAt = (page: Page, x: number, y: number) => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[role="separator"]')?.getAttribute('aria-label') ?? null, { x, y });

  test('pinned, a data column that ends on the Action column\'s left edge does not take its handle: the whole hit area is the Action handle, a drag changes only Action and saves nothing', async ({ page }) => {
    test.setTimeout(150_000);
    const fx = await makeFixture('submitted_for_mandate', 9);
    await openTable(page, fx, '?waiting=me');
    await expect(named(page, 'Mandate A')).toBeVisible();
    const grid = page.locator('[data-slot="data-grid"]').first();
    // scroll so that the right edge of a data column is exactly on the pinned Action column's left edge
    const edge = (await header(page, 'Action').boundingBox())!.x;
    const labels = await page.getByRole('columnheader').evaluateAll((hs) => hs.filter((h) => h.getBoundingClientRect().height > 4).map((h) => h.getAttribute('aria-label') ?? ''));
    const data = labels.filter((l) => /^Extra \d$/.test(l));
    let aligned: string | null = null;
    for (const label of data) {
      const b = (await header(page, label).boundingBox())!;
      const d = b.x + b.width - edge;
      if (d < 0) continue; // already left of the edge: scrolling right only moves it further left
      await grid.evaluate((e, by) => { e.scrollLeft += by; }, d);
      await page.waitForTimeout(200);
      const now = (await header(page, label).boundingBox())!;
      if (Math.abs(now.x + now.width - edge) <= 0.5) { aligned = label; break; }
      await grid.evaluate((e) => { e.scrollLeft = 0; });
    }
    expect(aligned, 'a data column whose right edge can be put on the Action edge').not.toBeNull();
    const hb = (await page.getByRole('separator', { name: 'Resize Action' }).boundingBox())!;
    const y = hb.y + hb.height / 2;
    for (let dx = -2.5; dx <= 2.5; dx += 1) expect(await handleAt(page, edge + dx, y), `at ${dx} px from the edge`).toBe('Resize Action');
    const other = await widthOf(page, aligned!);
    const before = await widthOf(page, 'Action');
    const writes: string[] = [];
    page.on('request', (r) => { if (r.method() !== 'GET' && /user-state/.test(r.url())) writes.push(r.method()); });
    await drag(page, 'Action', -40);
    await expect.poll(() => widthOf(page, 'Action')).toBeCloseTo(before + 40, 0);
    expect(await widthOf(page, aligned!), 'the other column keeps its width').toBeCloseTo(other, 0);
    await page.waitForTimeout(800);
    expect(writes, 'nothing is saved to user-state').toEqual([]);
  });

  test('pinned: across the whole Action header, at several scroll positions, no other column\'s resize handle is on top', async ({ page }) => {
    test.setTimeout(150_000);
    const fx = await makeFixture('submitted_for_mandate', 9);
    await openTable(page, fx, '?waiting=me');
    await expect(named(page, 'Mandate A')).toBeVisible();
    const grid = page.locator('[data-slot="data-grid"]').first();
    const max = await grid.evaluate((e) => e.scrollWidth - e.clientWidth);
    for (const at of [0, Math.round(max / 3), Math.round((2 * max) / 3), max]) {
      await grid.evaluate((e, v) => { e.scrollLeft = v; }, at);
      await page.waitForTimeout(250);
      const b = (await header(page, 'Action').boundingBox())!;
      const y = b.y + b.height / 2;
      for (let x = b.x + 1; x < b.x + b.width; x += 2) {
        const top = await handleAt(page, x, y);
        expect(top === null || top === 'Resize Action', `at x ${Math.round(x - b.x)} of the header, scrollLeft ${at}: ${top}`).toBe(true);
      }
    }
  });

  test('double-clicking the handle does nothing and does not throw', async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const fx = await makeFixture();
    await openTable(page, fx);
    await expect(header(page, 'Action')).toBeVisible();
    const before = await widthOf(page, 'Action');
    await page.getByRole('separator', { name: 'Resize Action' }).dblclick();
    expect(await widthOf(page, 'Action')).toBeCloseTo(before, 0);
    expect(errors).toEqual([]);
  });

  test('the width is in no saved state: not the person\'s layout, not a saved view, not the Columns chooser, not a CSV export', async ({ page }) => {
    test.setTimeout(150_000);
    const fx = await makeFixture();
    await openTable(page, fx);
    await expect(header(page, 'Action')).toBeVisible();
    await drag(page, 'Action', 40);
    await expect.poll(() => widthOf(page, 'Action')).toBeCloseTo(220, 0);
    await saveViewAs(page, 'Wide action', { scope: 'shared' });
    const api = await apiAs('alice');
    const state = JSON.stringify(await api.get<unknown>(`/v1/tables/${fx.table.id}/user-state`));
    const views = JSON.stringify(await api.get<unknown>(`/v1/tables/${fx.table.id}/views`));
    expect(state).not.toContain('__action');
    expect(views).not.toContain('__action');
    expect(views).not.toContain('220');
    await page.getByRole('group', { name: 'Table toolbar' }).getByRole('button', { name: 'Columns' }).click();
    await expect(page.getByRole('checkbox', { name: 'Name' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Action' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
    const csv = (await readFile(await download.path())).toString();
    expect(csv.split('\n')[0]).not.toMatch(/action/i);
  });

  test('the named button is filled (the primary colour), including Start; More actions is an outline button', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    await openTable(page, fx);
    const bg = (l: Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);
    const primary = await page.evaluate(() => { const d = document.createElement('div'); d.className = 'bg-primary'; document.body.append(d); const c = getComputedStyle(d).backgroundColor; d.remove(); return c; });
    await expect(named(page, 'Mandate A')).toBeVisible();
    expect(await bg(named(page, 'Mandate A'))).toBe(primary);
    expect(await bg(start(page, 'Mandate D')), 'Start is filled too').toBe(primary);
    expect(await bg(more(page, 'Mandate A'))).not.toBe(primary);
  });

  test('a long name is still cut with an ellipsis at 180 px, its full name is the title, and the column is as wide as the default', async ({ page }) => {
    test.setTimeout(120_000);
    const full = 'Confirm facility raise drawdown now';
    const fx = await makeFixture('submitted_for_mandate', 0, 'confirm_facility_raise_drawdown_now');
    await openTable(page, fx);
    const long = actionCell(page, 'Mandate A').getByRole('button', { name: new RegExp(`^${full} on `) });
    await expect(long).toBeVisible();
    await expect(long).toHaveAttribute('title', full);
    expect(await long.locator('[data-action-label]').evaluate((e) => getComputedStyle(e).textOverflow)).toBe('ellipsis');
    expect(await widthOf(page, 'Action')).toBeCloseTo(180, 0);
    await expect(more(page, 'Mandate A')).toBeVisible();
  });
});

// Group by on: each group's grid has the Action column; the header strip and the group grids scroll together.
test.describe('[ops-ui] waiting on me: the Action column with Group by on, on a wide table @full', () => {
  test.use({ viewport: { width: 1440, height: 800 } });
  const group = async (fx: Fixture) => {
    const api = await apiAs('alice');
    await api.put(`/v1/tables/${fx.table.id}/user-state`, { filters: [], sort: null, search: null, columns: [], groupBy: 'flow', viewId: null }); // the workflow's status column: a text column cannot be grouped (list-kind types only)
  };
  const insideGrid = async (page: Page, control: Locator) => {
    const g = (await page.locator('[data-slot="data-grid"]').first().boundingBox())!;
    const b = (await control.boundingBox())!;
    expect(b.x, 'the control starts inside the grid').toBeGreaterThanOrEqual(g.x - 0.5);
    expect(b.x + b.width, 'the control ends inside the grid').toBeLessThanOrEqual(g.x + g.width + 0.5);
  };

  test('grouped: the plain table has the named button past the right edge until scrolled to; with the filter on it is pinned and in view', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture('submitted_for_mandate', 9);
    await group(fx);
    await openTable(page, fx);
    const waiting = page.getByRole('rowheader', { name: /submitted/i });
    await expect(waiting).toBeVisible();
    await expect(waiting).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-group-view]')).toBeVisible();
    await expect(named(page, 'Mandate A')).toBeAttached();
    const g = (await page.locator('[data-slot="data-grid"]').first().boundingBox())!;
    expect((await named(page, 'Mandate A').boundingBox())!.x, 'not pinned: past the edge').toBeGreaterThanOrEqual(g.x + g.width - 0.5);
    await page.goto(tableUrl(fx, '?waiting=me'));
    await expect(named(page, 'Mandate A')).toBeVisible();
    await expect(page.locator('[data-group-view]')).toBeVisible(); // grouped, with the filter on (only the waiting group is left)
    await insideGrid(page, named(page, 'Mandate A'));
    await insideGrid(page, more(page, 'Mandate A'));
  });
});

test.describe('[ops-ui] waiting on me on a phone @full', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the filter applies to the cards; cards keep their pill and show no named buttons', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeFixture();
    await openTable(page, fx, '?waiting=me');
    await expect(page.getByTestId('waiting-chip')).toBeVisible();
    await expect(page.getByText('Mandate A')).toBeVisible();
    await expect(page.getByText('Mandate B')).toBeVisible();
    await expect(page.getByText('Mandate C')).toHaveCount(0);
    await expect(page.getByText('Mandate D')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Approve mandate|More actions|Start) / })).toHaveCount(0);
    await page.getByTestId('waiting-chip').getByRole('button', { name: 'Clear Waiting on me filter' }).click();
    await expect(page.getByText('Mandate D')).toBeVisible();
  });
});
