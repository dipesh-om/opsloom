import { expect, test } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { cell, gridRowNames, header } from '../../support/grid';
import { ENTERABLE_TYPES, grantColumns, makeEveryTypeTable, SAMPLE_PDF, type EveryTypeTable } from '../../support/every-type-table';
import { archiveFixtures } from '../../support/cleanup';

// track-g Task 5: inline editors for every column type, per-cell errors, version conflicts.
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;

const rowValues = async (fx: EveryTypeTable, rowKey: string) => {
  const api = await apiAs('alice');
  return (await api.get<{ row: { values: Record<string, unknown>; version: number } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows[rowKey]}`)).row;
};

test.afterEach(archiveFixtures);

test.describe('[ops-ui] data entry: every column type saves inline and survives reload @full', () => {
  for (const t of ENTERABLE_TYPES) {
    test(`inline ${t.type} (${t.key})`, async ({ page }) => {
      test.setTimeout(120_000);
      const fx = await makeEveryTypeTable();
      await signIn(page, 'alice', 'ops');
      await page.goto(tableUrl(fx.itemsId));
      await t.enter(page, cell(page, 'banana', t.key), fx);
      const rowName = t.key === 'name' ? 'Widget' : 'banana';
      await expect(cell(page, rowName, t.key)).not.toHaveAttribute('data-pending', 'true');
      await expect(cell(page, rowName, t.key)).not.toHaveAttribute('data-error', /.+/);
      await page.reload();
      const expected = t.raw(fx);
      const saved = (await rowValues(fx, 'banana')).values[t.key];
      if (t.key === 'doc') {
        expect(saved).toMatchObject(expected as object[]);
        expect((saved as { path: string }[])[0]!.path).toMatch(new RegExp(`^${WORKSPACE.id}/${fx.itemsId}/${fx.rows.banana}/`));
        await expect(cell(page, rowName, t.key)).toContainText('sample.pdf');
      } else {
        expect(saved).toEqual(expected);
        await expect(cell(page, rowName, t.key)).toHaveAttribute('data-value', JSON.stringify(expected));
      }
    });
  }

  test.describe('in Los Angeles', () => {
    test.use({ timezoneId: 'America/Los_Angeles' });
    test('a date-only value does not shift', async ({ page }) => {
      const fx = await makeEveryTypeTable();
      await signIn(page, 'alice', 'ops');
      await page.goto(tableUrl(fx.itemsId));
      const due = ENTERABLE_TYPES.find((t) => t.key === 'due')!;
      await due.enter(page, cell(page, 'banana', 'due'), fx);
      await expect(cell(page, 'banana', 'due')).not.toHaveAttribute('data-pending', 'true');
      await page.reload();
      await expect(cell(page, 'banana', 'due')).toHaveAttribute('data-value', '"2026-09-27"');
      await expect(cell(page, 'banana', 'due')).toHaveText('27 Sep 2026');
      expect((await rowValues(fx, 'banana')).values.due).toBe('2026-09-27');
    });
  });

  test('a click-away while a file uploads does not leave the editor stuck', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    // hold the upload-url request so the upload is still running when we click away
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    await page.route('**/files/upload-url', async (route) => {
      await held;
      await route.continue();
    });
    await cell(page, 'banana', 'doc').dblclick();
    await page.locator('input[type=file]').setInputFiles(SAMPLE_PDF);
    await expect(page.getByRole('button', { name: 'Uploading…' })).toBeVisible();
    await page.getByRole('grid').click({ position: { x: 700, y: 450 } }); // empty grid area: a click away that cannot save yet
    release();
    await expect(page.getByText('sample.pdf')).toBeVisible();
    await page.keyboard.press('Escape'); // works again: the editor was not stuck
    await expect(page.locator('[data-slot=popover-content]')).toHaveCount(0);
  });

  test('invalid value shows a per-cell error and keeps the typed text; Esc reverts', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    const email = cell(page, 'apple', 'email');
    await email.dblclick();
    await page.getByLabel('Edit cell').fill('x@');
    await page.keyboard.press('Enter');
    await expect(email).toHaveAttribute('data-error', 'Invalid email');
    await expect(email).toContainText('x@');
    await email.hover();
    await expect(email).toHaveAttribute('title', 'Invalid email');
    await page.keyboard.press('Escape');
    await expect(email).not.toHaveAttribute('data-error', /.+/);
    await expect(email).toHaveText('apple@example.com');
    expect((await rowValues(fx, 'apple')).values.email).toBe('apple@example.com');
  });

  test('version conflict offers reload or overwrite', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    const bob = await apiAs('bob');
    const patchAsBob = async (name: string) => {
      const row = await rowValues(fx, 'apple');
      await bob.patch(`/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, { values: { name }, expectedVersion: row.version });
    };
    await patchAsBob('bobs apple');

    const name = cell(page, 'apple', 'name');
    await name.dblclick();
    await page.getByLabel('Edit cell').fill('alices apple');
    await page.keyboard.press('Enter');
    const conflict = page.getByRole('dialog', { name: 'Edit conflict' });
    await expect(conflict).toBeVisible();
    await expect(conflict).toContainText('bobs apple');
    await conflict.getByRole('button', { name: 'Reload cell' }).click();
    await expect(conflict).toHaveCount(0);
    await expect(cell(page, 'bobs apple', 'name')).toBeVisible();

    // and again, this time keeping ours
    await patchAsBob('bobs apple 2');
    const again = cell(page, 'bobs apple', 'name');
    await again.dblclick();
    await page.getByLabel('Edit cell').fill('alices apple');
    await page.keyboard.press('Enter');
    await expect(conflict).toBeVisible();
    await expect(conflict).toContainText('bobs apple 2');
    await conflict.getByRole('button', { name: 'Keep mine' }).click();
    await expect(cell(page, 'alices apple', 'name')).toBeVisible();
    await expect(cell(page, 'alices apple', 'name')).not.toHaveAttribute('data-pending', 'true');
    expect((await rowValues(fx, 'apple')).values.name).toBe('alices apple');
  });

  test('system columns open no editor', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    // created_at is hidden by default: show it through the saved layout. (A status column needs D's workflow, which
    // cannot be added through the columns API; status is excluded from editing by type and by the server.)
    const api = await apiAs('alice');
    const names = Object.keys(fx.columns);
    await api.put(`/v1/tables/${fx.itemsId}/user-state`, {
      filters: [], sort: null, search: null, groupBy: null, viewId: null,
      columns: [...names.map((key, position) => ({ key, position })), { key: 'created_at', position: names.length, hidden: false }],
    });
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    for (const key of ['row_no', 'created_at']) {
      const c = page.locator(`[role=row][data-row-id] [data-column="${key}"]`).first();
      await c.scrollIntoViewIfNeeded();
      await expect(c).toHaveAttribute('aria-readonly', 'true');
      await c.dblclick();
      await expect(page.getByLabel('Edit cell')).toHaveCount(0);
      await expect(page.locator('[data-slot=popover-content]')).toHaveCount(0);
      await page.goto(tableUrl(fx.itemsId)); // a double click on a read-only cell opens the record
    }
  });

  test('Escape cancels long_text and multi_select edits: no request, old value stays', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    const patches: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PATCH' && r.url().includes('/rows/')) patches.push(r.url());
    });
    const notes = cell(page, 'apple', 'notes');
    await notes.dblclick();
    await page.getByLabel('Edit cell').fill('should not be saved');
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
    await expect(notes).toHaveAttribute('data-value', '"red fruit"');

    const tags = cell(page, 'apple', 'tags');
    await tags.dblclick();
    await page.getByRole('option', { name: 'z', exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-slot=popover-content]')).toHaveCount(0);
    await expect(tags).toHaveAttribute('data-value', '["x","y"]');
    await page.waitForTimeout(500);
    expect(patches).toEqual([]);
    expect((await rowValues(fx, 'apple')).values.tags).toEqual(['x', 'y']);
  });

  test('keyboard: arrows and Enter pick a link row and toggle a tag; Ctrl+Enter saves the tags', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await cell(page, 'banana', 'vendor').dblclick();
    await expect(page.getByRole('option', { name: /V1 Acme/ })).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(cell(page, 'banana', 'vendor')).not.toHaveAttribute('data-pending', 'true');
    await expect
      .poll(async () => ((await rowValues(fx, 'banana')).values.vendor as { id: string } | null)?.id)
      .toBeTruthy();
    const vendor = (await rowValues(fx, 'banana')).values.vendor as { id: string; title: string } | null;
    expect(Object.values(fx.vendorRows)).toContain(vendor?.id);

    await cell(page, 'banana', 'tags').dblclick();
    await expect(page.getByRole('option', { name: 'x', exact: true })).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter'); // toggles the highlighted tag
    await page.keyboard.press('Control+Enter');
    await expect(cell(page, 'banana', 'tags')).not.toHaveAttribute('data-pending', 'true');
    await expect.poll(async () => ((await rowValues(fx, 'banana')).values.tags as string[] | null)?.length).toBe(1);
  });

  test('typing on a selected long_text cell opens the editor on the existing text; on a number it replaces', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await cell(page, 'apple', 'notes').click();
    await page.keyboard.press('x');
    await expect(page.getByLabel('Edit cell')).toHaveValue('red fruit');
    await page.keyboard.press('Escape');
    await cell(page, 'apple', 'amount').click();
    await page.keyboard.press('7');
    await expect(page.getByLabel('Edit cell')).toHaveValue('7');
    await page.keyboard.press('Escape');
  });

  test('numbers that are not plain numbers are refused locally', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    const patches: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'PATCH' && r.url().includes('/rows/')) patches.push(r.url());
    });
    const amount = cell(page, 'banana', 'amount');
    for (const bad of ['12,34', '0x1F', '1e5']) {
      await amount.dblclick();
      await page.getByLabel('Edit cell').fill(bad);
      await page.keyboard.press('Enter');
      const message = page.getByRole('alert').filter({ hasText: 'Not a number' });
      await expect(message).toBeVisible();
      // toBeVisible ignores stacking: the message must also be the topmost thing at its own centre (not under the next row)
      const covered = await message.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return !top || !el.contains(top);
      });
      expect(covered, 'the "Not a number" message is covered by another element').toBe(false);
      await expect(page.getByLabel('Edit cell')).toHaveValue(bad);
      await page.keyboard.press('Escape');
    }
    expect(patches).toEqual([]);
  });

  test('Space toggles an editable checkbox; typing does not', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    const done = cell(page, 'banana', 'done');
    await done.click();
    await page.keyboard.press('x');
    await page.waitForTimeout(300);
    await expect(done).not.toHaveAttribute('data-value', 'true');
    await page.keyboard.press('Space');
    await expect(done).toHaveAttribute('data-value', 'true');
    await expect(done).not.toHaveAttribute('data-pending', 'true');
    expect((await rowValues(fx, 'banana')).values.done).toBe(true);
  });

  test('an edit column opens an editor, a read column does not', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', amount: 'read', notes: 'edit' });
    const api = await apiAs('alice');
    await api.put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view', 'edit'], scopes: {} });
    await signIn(page, 'carol', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(header(page, 'Notes')).toBeVisible();
    await expect(cell(page, 'apple', 'amount')).toHaveAttribute('aria-readonly', 'true');
    await expect(cell(page, 'apple', 'notes')).not.toHaveAttribute('aria-readonly', 'true');
    await cell(page, 'apple', 'notes').dblclick();
    await expect(page.getByLabel('Edit cell')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
    // a click on a read-only cell opens the record instead of an editor
    await cell(page, 'apple', 'amount').dblclick();
    await expect(page).toHaveURL(/\/r\//);
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
  });
});

// UI-POPOVER-AVAILABLE-HEIGHT (M1's look on wb#819): capping a popover to the room on its own side meant a list that LOADS after the popover opens
// never overflowed, so the editor stayed below in a 90 px sliver instead of flipping up. A cell editor in the last visible rows, first open, options held.
test.describe('[ops-ui] a link cell editor near the bottom flips to the roomier side on its first open @full', () => {
  for (const [width, height] of [[1440, 900], [820, 600]] as const) {
    test(`the editor stays whole and on screen at ${width}x${height} with the options held until it is open`, async ({ page }) => {
      test.setTimeout(120_000);
      const fx = await makeEveryTypeTable();
      const api = await apiAs('alice');
      for (let n = 1; n <= 12; n++) await api.post(`/v1/tables/${fx.vendorsId}/rows`, { values: { name: `Vendor ${String(n).padStart(2, '0')}` } });
      await signIn(page, 'alice', 'ops');
      await page.setViewportSize({ width, height });
      await page.goto(tableUrl(fx.itemsId));
      await expect(page.locator('[role=row][data-row-id]').first()).toBeVisible();
      const names = await gridRowNames(page);
      const last = cell(page, names[names.length - 1]!, 'vendor');
      await expect(last).toBeVisible();
      // the window ends 95 px under that row: too little for the list, plenty above
      const box = (await last.boundingBox())!;
      const shortHeight = Math.round(box.y + box.height + 95);
      await page.setViewportSize({ width, height: shortHeight });
      await expect.poll(async () => Math.round((await last.boundingBox())!.y + (await last.boundingBox())!.height)).toBe(Math.round(box.y + box.height));
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      await page.route(new RegExp(`/v1/tables/${fx.vendorsId}/rows\\?`), async (route) => {
        await held;
        await route.continue();
      });
      await last.dblclick();
      const editor = page.locator('[data-slot=popover-content]');
      await expect(editor.getByPlaceholder('Search records…')).toBeVisible();
      release();
      await expect(editor.getByRole('option', { name: /Vendor 12/ })).toBeVisible();
      await page.waitForTimeout(400); // the flip and the open animation settle
      const ed = (await editor.boundingBox())!;
      expect(ed.height, 'the editor is not squeezed').toBeGreaterThanOrEqual(200);
      expect(ed.y, 'inside the window (top)').toBeGreaterThanOrEqual(0);
      expect(ed.y + ed.height, 'inside the window (bottom)').toBeLessThanOrEqual(shortHeight);
      expect(await editor.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), 'the popover itself does not scroll (only its list does)').toBe(true);
    });
  }
});
