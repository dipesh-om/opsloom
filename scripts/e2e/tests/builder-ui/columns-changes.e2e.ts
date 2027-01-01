import { expect, test } from '@playwright/test';
import type { ChangeColumnTypeRequest, ColumnDTO, ModuleDTO, RowDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

/** A fresh module and table, made through the API as alice. */
async function makeTable(name: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E chg ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name });
  return { api, table };
}

const openTab = (page: import('@playwright/test').Page, id: string) =>
  page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${id}?tab=columns`);

test.describe('[builder-ui] column changes @core', () => {
  test('type-change preview lists non-convertible rows and converts only after confirmation', async ({ page }) => {
    const { api, table } = await makeTable('Qty');
    await api.post(`/v1/tables/${table.id}/columns`, { key: 'qty', label: 'Qty', type: 'text' });
    const good = await api.post<RowDTO>(`/v1/tables/${table.id}/rows`, { values: { qty: '12' } });
    const bad = await api.post<RowDTO>(`/v1/tables/${table.id}/rows`, { values: { qty: 'abc' } });
    const bodies: ChangeColumnTypeRequest[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/change-type') && r.method() === 'POST') bodies.push(r.postDataJSON());
    });
    await signIn(page, 'alice', 'builder');
    await openTab(page, table.id);

    await page.getByTestId('column-row').filter({ hasText: 'qty' }).getByRole('button', { name: 'Actions for' }).click();
    await page.getByRole('menuitem', { name: 'Change type' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Number', exact: true }).click();
    await expect(dialog.getByText("1 row can't be converted")).toBeVisible();
    await expect(dialog.getByText('abc')).toBeVisible();
    expect(bodies[0].dryRun).toBe(true);
    await expect(dialog.getByRole('button', { name: 'Convert' })).toBeDisabled();

    await dialog.getByLabel("Clear values that can't be converted").check();
    await dialog.getByRole('button', { name: 'Convert' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    expect(bodies.at(-1)).toMatchObject({ dryRun: false, forceNull: true, type: 'number' });

    const got = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'qty')!;
    expect(got.type).toBe('number');
    const rows = await Promise.all([good, bad].map((r) => api.get<{ row: RowDTO }>(`/v1/tables/${table.id}/rows/${r.id}`)));
    expect(rows[0].row.values.qty).toBe(12);
    expect(rows[1].row.values.qty).toBeNull();
  });

  test('making a column required shows violators and leaves it optional', async ({ page }) => {
    const { api, table } = await makeTable('Req');
    await api.post(`/v1/tables/${table.id}/columns`, { key: 'note', label: 'Note', type: 'text' });
    const empty = await api.post<RowDTO>(`/v1/tables/${table.id}/rows`, { values: {} });
    await signIn(page, 'alice', 'builder');
    await openTab(page, table.id);

    await page.getByTestId('column-row').filter({ hasText: 'note' }).getByRole('button', { name: 'Actions for' }).click();
    await page.getByRole('menuitem', { name: 'Constraints' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Required' }).click();
    await expect(dialog.getByText('1 record has no value')).toBeVisible();
    await expect(dialog.getByText(empty.displayId)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Apply' })).toBeDisabled();
    const col = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'note')!;
    expect(col.required).toBe(false);
  });

  test('unique on a column with duplicates is refused with the duplicate rows', async ({ page }) => {
    const { api, table } = await makeTable('Uniq');
    await api.post(`/v1/tables/${table.id}/columns`, { key: 'code', label: 'Code', type: 'text' });
    const dupes: RowDTO[] = [];
    for (let i = 0; i < 2; i++) dupes.push(await api.post<RowDTO>(`/v1/tables/${table.id}/rows`, { values: { code: 'x' } }));
    await signIn(page, 'alice', 'builder');
    await openTab(page, table.id);

    await page.getByTestId('column-row').filter({ hasText: 'code' }).getByRole('button', { name: 'Actions for' }).click();
    await page.getByRole('menuitem', { name: 'Constraints' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Unique' }).click();
    await expect(dialog.getByText('2 records share a value')).toBeVisible();
    for (const d of dupes) await expect(dialog.getByRole('listitem').filter({ hasText: d.displayId })).toContainText(': x');
    await expect(dialog.getByRole('button', { name: 'Apply' })).toBeDisabled();
    const col = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'code')!;
    expect(col.unique).toBe(false);
  });

  test('deleting a column hides it from the designer and from GET /v1/tables/:id', async ({ page }) => {
    const { api, table } = await makeTable('Del');
    await api.post(`/v1/tables/${table.id}/columns`, { key: 'gone', label: 'Gone', type: 'text' });
    await signIn(page, 'alice', 'builder');
    await openTab(page, table.id);

    await page.getByTestId('column-row').filter({ hasText: 'gone' }).getByRole('button', { name: 'Actions for' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByTestId('column-row').filter({ hasText: 'gone' })).toHaveCount(0);
    const cols = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns;
    expect(cols.some((c: ColumnDTO) => c.key === 'gone' && !c.deletedAt)).toBe(false);
  });

  test('drag reorder persists after reload', async ({ page }) => {
    const { api, table } = await makeTable('Ord');
    for (const k of ['first', 'second']) await api.post(`/v1/tables/${table.id}/columns`, { key: k, label: k, type: 'text' });
    await signIn(page, 'alice', 'builder');
    await openTab(page, table.id);

    const reordered = page.waitForResponse((r) => r.url().endsWith(`/tables/${table.id}/columns/reorder`) && r.request().method() === 'POST');
    const handle = page.getByTestId('column-row').filter({ hasText: 'second' }).getByRole('button', { name: 'Reorder' });
    // dnd-kit's keyboard sensor listens for the arrows a tick after the pick-up, and a drop before the move
    // registers does nothing; so each key waits for the announcement the previous one produced.
    const announced = page.locator('[id^="DndLiveRegion"]');
    await handle.focus();
    await page.keyboard.press('Space');
    await expect(announced).toContainText('Picked up second');
    await page.keyboard.press('ArrowUp');
    await expect(announced).toContainText('second is over first');
    await page.keyboard.press('Space');
    expect((await reordered).status()).toBe(204);
    await page.reload();

    const live = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.filter((c) => !c.deletedAt).sort((a, b) => a.position - b.position);
    const keys = live.map((c) => c.key);
    expect(keys.indexOf('second')).toBeLessThan(keys.indexOf('first'));
    await expect(page.getByTestId('column-row').filter({ hasText: 'second' })).toBeVisible();
    const shown = await page.getByTestId('column-row').locator('p.font-mono').allTextContents();
    expect(shown.indexOf('second')).toBeLessThan(shown.indexOf('first'));
  });
});
