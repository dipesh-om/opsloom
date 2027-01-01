import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { cell } from '../../support/grid';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// track-g Task 16: realtime refresh on private table channels, sequence guards, pending-cell protection.
// Transport: socket.io `RealtimeGateway` at `/v1/realtime` (apps/server/src/modules/realtime); one room per table, `ws:<ws>:table:<id>`.
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;

test.afterEach(archiveFixtures);

/** Edits `values` of a row through the API, as alice (what "another session" does). */
async function editRow(fx: EveryTypeTable, row: string, values: Record<string, unknown>) {
  const api = await apiAs('alice');
  const detail = await api.get<{ row: { version: number } }>(`/v1/tables/${fx.itemsId}/rows/${row}`);
  await api.patch(`/v1/tables/${fx.itemsId}/rows/${row}`, { values, expectedVersion: detail.row.version });
}

/** A socket.io packet read off the wire: `type` 0 connect, 2 event, 3 ack; `id` is the ack id (events emitted with an ack, and acks). */
type IoPacket = { type: number; id: number | null; data: unknown };

/**
 * Parses one engine.io text frame. Only `4` (message) frames carry socket.io packets: `4<type>[<attachments>-][/<nsp>,][<id>]<json>`,
 * e.g. `42["row_changed",{...}]`, `423["subscribe",{"topic":"..."}]` (sent with ack id 3) and `433[{"ok":true}]` (its ack).
 */
function parseIo(payload: string | Buffer): IoPacket | null {
  const text = typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8');
  const m = /^4(\d)(?:\d+-)?(?:\/[^,]*,)?(\d*)([\s\S]*)$/.exec(text);
  if (!m) return null;
  let data: unknown;
  try {
    data = m[3] ? JSON.parse(m[3]) : undefined;
  } catch {
    return null;
  }
  return { type: Number(m[1]), id: m[2] ? Number(m[2]) : null, data };
}

/**
 * socket.io packets of every realtime websocket (`/v1/realtime`, `RealtimeGateway`) the page opens, in both directions.
 * `ws` identifies the connection (ack ids are per connection).
 */
function onIo(page: Page, handler: (dir: 'sent' | 'received', packet: IoPacket, ws: object) => void) {
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/v1/realtime')) return;
    ws.on('framesent', ({ payload }) => {
      const p = parseIo(payload);
      if (p) handler('sent', p, ws);
    });
    ws.on('framereceived', ({ payload }) => {
      const p = parseIo(payload);
      if (p) handler('received', p, ws);
    });
  });
}

/**
 * Follows the page's membership of the room of table `tableId`: `joined` turns true when the gateway acks a
 * `subscribe {topic: ws:<ws>:table:<tableId>}` with `{ok:true}` (the socket is in the room from then on), and false
 * again when the page emits `unsubscribe` for it. `untilJoined()` resolves on the next ok ack (at once if joined).
 */
function trackTableRoom(page: Page, tableId: string) {
  const pending = new Map<object, Set<number>>();
  const waiters: (() => void)[] = [];
  const state = { joined: false };
  const isTopic = (body: unknown) => typeof (body as { topic?: unknown } | null)?.topic === 'string' && (body as { topic: string }).topic.endsWith(`:table:${tableId}`);
  onIo(page, (dir, p, ws) => {
    const data = Array.isArray(p.data) ? p.data : [];
    if (dir === 'sent' && p.type === 2 && data[0] === 'subscribe' && isTopic(data[1]) && p.id !== null) {
      if (!pending.has(ws)) pending.set(ws, new Set());
      pending.get(ws)!.add(p.id);
    } else if (dir === 'sent' && p.type === 2 && data[0] === 'unsubscribe' && isTopic(data[1])) {
      state.joined = false;
    } else if (dir === 'received' && p.type === 3 && p.id !== null && pending.get(ws)?.delete(p.id)) {
      if ((data[0] as { ok?: unknown } | undefined)?.ok === true) {
        state.joined = true;
        waiters.splice(0).forEach((w) => w());
      }
    }
  });
  return {
    get joined() {
      return state.joined;
    },
    untilJoined: () => (state.joined ? Promise.resolve() : new Promise<void>((r) => waiters.push(r))),
  };
}

/**
 * Signs in, opens `url` and waits until the gateway has acknowledged the page's `subscribe` to the room of
 * `fx.itemsId`, so a change made next is not missed. Returns the room tracker.
 */
async function openAndJoin(page: Page, fx: EveryTypeTable, url: string, ready: () => Promise<void>) {
  const room = trackTableRoom(page, fx.itemsId);
  const subscribed = room.untilJoined();
  await signIn(page, 'alice', 'ops');
  await page.goto(url);
  await ready();
  await subscribed;
  return room;
}

const openGrid = (page: Page, fx: EveryTypeTable) =>
  openAndJoin(page, fx, tableUrl(fx.itemsId), () => expect(cell(page, 'apple', 'name')).toBeVisible());

test.describe('[ops-ui] realtime @full', () => {
  test('an edit in one session appears in another within 3 s', async ({ page, browser }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx); // B
    const ctx = await browser.newContext({ locale: 'en-US', timezoneId: 'Asia/Kolkata' });
    try {
      const a = await ctx.newPage();
      await openGrid(a, fx);
      await cell(a, 'apple', 'amount').dblclick();
      await a.keyboard.press('ControlOrMeta+A');
      await a.keyboard.type('4321');
      await a.keyboard.press('Enter');
      await expect(cell(a, 'apple', 'amount')).not.toHaveAttribute('data-pending', 'true');
      await expect(cell(page, 'apple', 'amount')).toHaveAttribute('data-value', '4321', { timeout: 3_000 });
    } finally {
      await ctx.close();
    }
  });

  test('a remote change while a cell is being edited: the save is a conflict, nothing is overwritten silently', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx); // B
    await cell(page, 'apple', 'name').dblclick();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('draft');
    const editor = cell(page, 'apple', 'name').locator('input, textarea');
    await expect(editor).toHaveValue('draft');

    await editRow(fx, fx.rows.apple, { amount: 777 }); // A
    await expect(cell(page, 'apple', 'amount')).toHaveAttribute('data-value', '777', { timeout: 3_000 });
    await expect(editor).toHaveValue('draft');

    // B saves on top of a row that changed meanwhile: the save carries the version B opened the editor on, so the
    // server refuses it and B chooses (the remote version is never silently overwritten)
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Edit conflict' });
    await expect(dialog).toContainText('changed by someone else');
    const api = await apiAs('alice');
    const get = async () => (await api.get<{ row: { values: Record<string, unknown> } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`)).row.values;
    expect((await get()).name).not.toBe('draft'); // nothing was written yet
    expect((await get()).amount).toBe(777);

    await dialog.getByRole('button', { name: 'Keep mine' }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await get()).name).toBe('draft');
    expect((await get()).amount).toBe(777); // the remote change is kept too
  });

  test('Tab across a row while the first save is in flight is not a conflict with your own edit', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);
    await page.route(/\/v1\/tables\/[^/]+\/rows\/[^/?]+$/, async (route) => {
      if (route.request().method() === 'PATCH') await new Promise((r) => setTimeout(r, 1_200));
      await route.continue();
    });
    const patched = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.ok());
    await cell(page, 'apple', 'name').dblclick();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('tabbed');
    await page.keyboard.press('Tab'); // the save is in flight; the next cell (notes) becomes active
    await page.keyboard.press('ArrowRight'); // email
    await page.keyboard.press('Enter');
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('tab@example.com');
    // commit only after the first save has returned (the row is v+1), while this editor opened on the old version
    await patched;
    await page.waitForTimeout(200); // the app has stored the saved row
    await page.keyboard.press('Enter');
    await page.waitForTimeout(2_500);
    await expect(page.getByRole('dialog', { name: 'Edit conflict' })).toHaveCount(0);
    const api = await apiAs('alice');
    const saved = await api.get<{ row: { values: Record<string, unknown> } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`);
    expect(saved.row.values.name).toBe('tabbed');
    expect(saved.row.values.email).toBe('tab@example.com');
  });

  test('out-of-order refetch responses never show older data', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await openGrid(page, fx);

    let armed = false;
    let seen = 0;
    await page.route(/\/v1\/tables\/[^/]+\/rows\?/, async (route) => {
      if (!armed) return route.continue();
      const n = ++seen;
      const response = await route.fetch(); // what the server says right now
      if (n === 1) await new Promise((r) => setTimeout(r, 1_500)); // the first answer arrives last
      await route.fulfill({ response });
    });
    armed = true;

    await editRow(fx, fx.rows.apple, { amount: 111 });
    await expect.poll(() => seen, { timeout: 5_000 }).toBe(1); // the first refetch is on its way (and held)
    await editRow(fx, fx.rows.apple, { amount: 222 });
    await expect(cell(page, 'apple', 'amount')).toHaveAttribute('data-value', '222', { timeout: 3_000 });
    await page.waitForTimeout(2_000); // the held, older response has arrived by now
    await expect(cell(page, 'apple', 'amount')).toHaveAttribute('data-value', '222');
  });

  test('realtime carries ids only', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const payloads: Record<string, unknown>[] = [];
    // server broadcasts are socket.io events `42["row_changed",{table_id,row_id,op,lsn,topic}]` (RealtimeService.#send adds the room name as `topic`)
    onIo(page, (dir, p) => {
      const data = Array.isArray(p.data) ? p.data : [];
      if (dir === 'received' && p.type === 2 && data[0] === 'row_changed' && data[1] && typeof data[1] === 'object') payloads.push(data[1] as Record<string, unknown>);
    });
    await openGrid(page, fx);
    await editRow(fx, fx.rows.apple, { amount: 5 });
    await expect.poll(() => payloads.length, { timeout: 5_000 }).toBeGreaterThan(0);
    for (const p of payloads) {
      for (const key of Object.keys(p)) expect(['table_id', 'row_id', 'op', 'lsn', 'topic']).toContain(key);
      expect(p.table_id).toBe(fx.itemsId);
      expect(String(p.topic)).toMatch(new RegExp(`^ws:[0-9a-f-]+:table:${fx.itemsId}$`));
      expect(JSON.stringify(p)).not.toContain('amount'); // no row values travel over the socket
    }
  });

  test('an open record page shows a remote change', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const details = page.getByTestId('details-panel');
    await openAndJoin(page, fx, `${tableUrl(fx.itemsId)}/r/${fx.rows.apple}`, () => expect(details).toBeVisible());
    await editRow(fx, fx.rows.apple, { amount: 8642 });
    await expect(details.locator('[data-column="amount"]')).toHaveAttribute('data-value', '8642', { timeout: 3_000 });
  });

  test('a record page opened from the grid in the app still receives changes', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    const room = await openGrid(page, fx);
    // a read-only cell opens the row without a reload: the grid releases the room and the record page subscribes to the
    // same room (the client counts subscribers per topic: an `unsubscribe` may be sent, then a new `subscribe`)
    await page.locator(`[role=row][data-row-id="${fx.rows.apple}"] [aria-readonly=true]`).first().click();
    const details = page.getByTestId('details-panel');
    await expect(details).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/r/${fx.rows.apple}`));
    await page.waitForTimeout(1_500); // any `unsubscribe` from the grid has been sent by now
    await expect.poll(() => room.joined, { timeout: 5_000 }).toBe(true); // and the record page's `subscribe` was acked after it
    await editRow(fx, fx.rows.apple, { amount: 9753 });
    await expect(details.locator('[data-column="amount"]')).toHaveAttribute('data-value', '9753', { timeout: 5_000 });
  });
});
