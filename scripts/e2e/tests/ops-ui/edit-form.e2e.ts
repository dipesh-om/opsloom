import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { FormDefinition } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { requires } from '../../support/requires';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';

// An edit form (TableSettings.editFormId) on the record page: one renderer per section, each with its own Save, every
// Save sending the whole form. Track G review S1/S2: what is typed while a Save is in flight survives it.
const recordUrl = (tableId: string, rowId: string) => `/${WORKSPACE.slug}/t/${tableId}/r/${rowId}`;
const section = (page: Page, title: string) => page.getByRole('region', { name: title });
const bar = (page: Page) => page.getByRole('group', { name: 'Save changes' });

async function withEditForm(fx: EveryTypeTable, extraContactFields: FormDefinition['sections'][number]['fields'] = []): Promise<void> {
  const api = await apiAs('alice');
  const form = await api.post<{ id: string }>(`/v1/workspaces/${WORKSPACE.slug}/forms`, { key: `edit_${randomUUID().replace(/-/g, '').slice(0, 8)}`, name: 'Edit item', tableId: fx.itemsId });
  const draft = await api.post<{ id: string }>(`/v1/forms/${form.id}/draft`);
  const definition: FormDefinition = {
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Save', layout: 'single' },
    sections: [
      { id: 's1', title: 'Basics', description: null, columns: 1, visible_if: null, fields: [{ key: 'name', type: 'text', column: 'name', label: 'Name', required: true }] },
      { id: 's2', title: 'Contact', description: null, columns: 1, visible_if: null, fields: [{ key: 'email', type: 'email', column: 'email', label: 'Email', required: true }, ...extraContactFields] },
    ],
    actions: [],
  };
  await api.put(`/v1/form-versions/${draft.id}`, { definition });
  await api.post(`/v1/form-versions/${draft.id}/publish`);
  await api.patch(`/v1/tables/${fx.itemsId}`, { settings: { editFormId: form.id } });
}

const valuesOf = async (fx: EveryTypeTable, name: string) =>
  (await (await apiAs('alice')).get<{ row: { values: Record<string, unknown> } }>(`/v1/tables/${fx.itemsId}/rows/${fx.rows[name]}`)).row.values;

test.afterEach(archiveFixtures);

test.describe('[ops-ui] edit form @full', () => {
  test('one Save sends every section\'s edits', async ({ page }) => {
    await requires('forms');
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await withEditForm(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple!));
    await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);
    await section(page, 'Basics').getByLabel('Name').fill('apple renamed');
    await section(page, 'Contact').getByLabel('Email').fill('new@example.com');
    await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(1);
    await bar(page).getByRole('button', { name: 'Save' }).click();
    await expect(bar(page)).toContainText('Saved');
    await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toHaveCount(1); // announced by the always-mounted live region
    const v = await valuesOf(fx, 'apple');
    expect(v.name).toBe('apple renamed');
    expect(v.email).toBe('new@example.com');
    await expect(bar(page).getByRole('button', { name: 'Save' })).toHaveCount(0);
  });

  test('Discard drops the unsaved edits', async ({ page }) => {
    await requires('forms');
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await withEditForm(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple!));
    await section(page, 'Basics').getByLabel('Name').fill('apple unsaved');
    await bar(page).getByRole('button', { name: 'Discard' }).click();
    await expect(section(page, 'Basics').getByLabel('Name')).toHaveValue('apple');
    await expect(bar(page)).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false); // the bar went away with the focused button
  });

  test('unsaved edits are marked and guarded against leaving', async ({ page }) => {
    await requires('forms');
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await withEditForm(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple!));
    await expect(page.getByText('Unsaved changes')).toHaveCount(0);
    await section(page, 'Basics').getByLabel('Name').fill('apple unsaved');
    await expect(bar(page).getByText('Unsaved changes')).toBeVisible();
    // an in-app link asks first; declining keeps the page, accepting leaves
    const asked: string[] = [];
    page.once('dialog', (d) => { asked.push(d.message()); void d.dismiss(); });
    await page.getByRole('link', { name: 'My tasks' }).click();
    expect(asked).toHaveLength(1);
    await expect(page).toHaveURL(new RegExp(`/r/${fx.rows.apple}$`));
    // closing the tab / reloading shows the browser's own prompt (a handler that cancels beforeunload)
    expect(await page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })).toBe(true);
    page.once('dialog', (d) => void d.accept());
    await page.getByRole('link', { name: 'My tasks' }).click();
    await expect(page).not.toHaveURL(new RegExp(`/r/${fx.rows.apple}$`));
  });

  test('a required field in another section blocks the one Save and shows its error', async ({ page }) => {
    await requires('forms');
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await withEditForm(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple!));
    await section(page, 'Contact').getByLabel('Email').fill(''); // required, unsaved, in the other section
    await section(page, 'Basics').getByLabel('Name').fill('apple renamed');
    await bar(page).getByRole('button', { name: 'Save' }).click();
    await expect(bar(page).getByRole('alert')).toHaveText('Fix the highlighted fields');
    expect((await valuesOf(fx, 'apple')).name).toBe('apple'); // nothing was saved
    // Discard clears the failed-save note along with the edits
    await bar(page).getByRole('button', { name: 'Discard' }).click();
    await expect(bar(page)).toHaveCount(0);
  });

  test('a server error on a field that is not shown names its section and label, not a raw path', async ({ page }) => {
    await requires('forms');
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await withEditForm(fx, [{ key: 'notes', type: 'text', column: 'notes', label: 'Internal notes', hidden: true }]);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple!));
    await page.route(`**/v1/tables/${fx.itemsId}/rows/${fx.rows.apple!}`, (route) =>
      route.request().method() === 'PATCH'
        ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ code: 'invalid_form', message: 'The form is invalid', details: { errors: { notes: 'Too long' } } }) })
        : route.fallback());
    await section(page, 'Basics').getByLabel('Name').fill('apple renamed');
    await bar(page).getByRole('button', { name: 'Save' }).click();
    await expect(bar(page).getByRole('alert')).toContainText('Contact › Internal notes: Too long');
    await expect(bar(page).getByRole('alert')).not.toHaveText(/(^|\. )notes: /); // the raw path is gone
  });

  test('what is typed while a Save is in flight survives it', async ({ page }) => {
    await requires('forms');
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await withEditForm(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(recordUrl(fx.itemsId, fx.rows.apple!));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await page.route(`**/v1/tables/${fx.itemsId}/rows/${fx.rows.apple}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      await gate; // the PATCH waits here until the test has typed
      await route.fallback();
    });
    await section(page, 'Basics').getByLabel('Name').fill('apple renamed');
    await bar(page).getByRole('button', { name: /Save|Saving/ }).click();
    await expect(bar(page).getByRole('button', { name: 'Saving…' })).toBeVisible();
    await section(page, 'Contact').getByLabel('Email').fill('typed.meanwhile@example.com');
    release();
    await expect(bar(page)).toContainText('Saved');
    await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toHaveCount(1); // announced by the always-mounted live region
    await expect(section(page, 'Contact').getByLabel('Email')).toHaveValue('typed.meanwhile@example.com');
    // it is still an unsaved edit: the next Save sends it
    await bar(page).getByRole('button', { name: 'Save' }).click();
    await expect.poll(async () => (await valuesOf(fx, 'apple')).email).toBe('typed.meanwhile@example.com');
  });
});
