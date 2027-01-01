import { expect, test, type Page } from '@playwright/test';
import type { ColumnDTO, ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const WS = WORKSPACE.slug;

/** A fresh module with `n` tables, made through the API as alice. */
async function makeTables(names: string[]) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E cols ${uniqueKey('m').slice(-6)}` });
  const tables: TableDTO[] = [];
  for (const name of names) tables.push(await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name }));
  return { api, tables };
}

async function openDialog(page: Page) {
  await page.getByRole('button', { name: 'Add column' }).click();
  return page.getByRole('dialog');
}

async function pickType(dialog: ReturnType<Page['getByRole']>, label: string) {
  await dialog.getByRole('button', { name: label, exact: true }).click();
}

test.describe('[builder-ui] columns tab @core', () => {
  test('adds one column of every addable type with its settings', async ({ page }) => {
    const tag = uniqueKey('t').slice(-6);
    const { api, tables } = await makeTables([`Vendors ${tag}`, `Target ${tag}`]);
    const [table, target] = tables;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=columns`);

    const types: [string, string][] = [
      ['Text', 'c_text'], ['Long text', 'c_long_text'], ['Email', 'c_email'], ['URL', 'c_url'], ['Phone', 'c_phone'],
      ['Number', 'c_number'], ['Currency', 'c_currency'], ['Date', 'c_date'], ['Date and time', 'c_datetime'], ['Checkbox', 'c_checkbox'],
      ['Single select', 'c_single'], ['Multi select', 'c_multi'], ['Member', 'c_member'], ['Link', 'c_link'], ['File', 'c_file'],
    ];
    for (const [typeLabel, key] of types) {
      const dialog = await openDialog(page);
      await dialog.getByLabel('Label').fill(key);
      await dialog.getByLabel('Key').fill(key);
      await pickType(dialog, typeLabel);
      if (key === 'c_text') await dialog.getByLabel('Maximum length').fill('80');
      if (key === 'c_number') await dialog.getByLabel('Whole numbers only').check();
      if (key === 'c_currency') await dialog.getByLabel('Currency').fill('INR');
      if (key === 'c_single') {
        await dialog.getByRole('button', { name: 'Add option' }).click();
        await dialog.getByLabel('Option 1 label').fill('low');
        await dialog.getByRole('button', { name: 'Add option' }).click();
        await dialog.getByLabel('Option 2 label').fill('high');
      }
      if (key === 'c_multi') {
        await dialog.getByRole('button', { name: 'Add option' }).click();
        await dialog.getByLabel('Option 1 label').fill('a');
      }
      if (key === 'c_link') {
        await dialog.getByLabel('Linked table').click();
        await page.getByRole('option', { name: `Target ${tag}` }).click();
        await dialog.getByLabel('When the linked record is deleted').click();
        await page.getByRole('option', { name: 'Clear the link' }).click();
      }
      const added = page.waitForResponse((r) => r.url().endsWith(`/tables/${table.id}/columns`) && r.request().method() === 'POST');
      await dialog.getByRole('button', { name: 'Add column' }).click();
      expect((await added).status(), key).toBe(201);
      await expect(page.getByRole('dialog')).toBeHidden();
    }

    const got = await api.get<TableDTO>(`/v1/tables/${table.id}`);
    const cols = got.columns.filter((c: ColumnDTO) => !c.isSystem);
    expect(cols).toHaveLength(15);
    const by = (k: string) => cols.find((c) => c.key === k)!;
    expect(by('c_currency').options.currency).toBe('INR');
    expect(by('c_single').options.choices?.map((c) => c.value)).toEqual(['low', 'high']);
    expect(by('c_text').rules.maxLength).toBe(80);
    expect(by('c_number').rules.integer).toBe(true);
    expect(by('c_link').linkTableId).toBe(target.id);
    expect(by('c_link').linkOnDelete).toBe('set_null');
  });

  test('renaming a label keeps the key; hiding a column persists', async ({ page }) => {
    const { api, tables } = await makeTables(['Renames']);
    const [table] = tables;
    const col = await api.post<ColumnDTO>(`/v1/tables/${table.id}/columns`, { key: 'note', label: 'Note', type: 'text' });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=columns`);

    const row = page.getByTestId('column-row').filter({ hasText: 'note' });
    await row.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByLabel('Label').fill('Remark');
    await expect(page.getByRole('dialog').getByLabel('Key')).toBeDisabled();
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await page.getByTestId('column-row').filter({ hasText: 'note' }).getByRole('button', { name: 'Actions for' }).click();
    await page.getByRole('menuitem', { name: 'Hide' }).click();
    await expect(page.getByTestId('column-row').filter({ hasText: 'note' }).getByText('Hidden')).toBeVisible();

    await page.reload();
    await expect(page.getByTestId('column-row').filter({ hasText: 'Remark' })).toBeVisible();
    const got = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.id === col.id)!;
    expect(got.label).toBe('Remark');
    expect(got.key).toBe('note');
    expect(got.hidden).toBe(true);
  });

  test('select options edit refuses removing an option in use', async ({ page }) => {
    const { api, tables } = await makeTables(['Priorities']);
    const [table] = tables;
    const col = await api.post<ColumnDTO>(`/v1/tables/${table.id}/columns`, {
      key: 'priority',
      label: 'Priority',
      type: 'single_select',
      options: { choices: [{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }] },
    });
    await api.post(`/v1/tables/${table.id}/rows`, { values: { priority: 'high' } });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=columns`);

    await page.getByTestId('column-row').filter({ hasText: 'priority' }).getByRole('button', { name: 'Edit' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Remove option 2' }).click();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByText(/Some records still use these options/)).toBeVisible();
    await expect(dialog.getByLabel('Option 2 label')).toHaveValue('high');
    const got = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.id === col.id)!;
    expect(got.options.choices?.map((c) => c.value)).toEqual(['low', 'high']);
  });
});
