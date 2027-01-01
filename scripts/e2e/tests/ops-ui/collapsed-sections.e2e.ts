import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { FormDefinition } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// ACT-T4: a form section with `collapsed: true` is drawn as one row, starts closed unless it holds a required empty field,
// opens by itself for an error, and its fields still count when it is closed. Driven through the new-row drawer's create form.
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const drawer = (page: Page) => page.getByRole('dialog', { name: 'New row' });
const toggle = (page: Page) => drawer(page).getByRole('button', { name: 'More options (2)' });

type ApiRow = { id: string; values: Record<string, unknown> };
const rowNamed = async (fx: EveryTypeTable, name: string): Promise<ApiRow | undefined> => {
  const api = await apiAs('alice');
  return (await api.get<{ rows: ApiRow[] }>(`/v1/tables/${fx.itemsId}/rows`, { limit: '100' })).rows.find((r) => r.values.name === name);
};

/** A table whose create form has `Basics` (a required Name) and a collapsed `More options` holding Notes and Amount. */
async function withCreateForm(opts: { notesRequired?: boolean; notesDefault?: string }): Promise<EveryTypeTable> {
  const fx = await makeEveryTypeTable();
  const api = await apiAs('alice');
  const form = await api.post<{ id: string }>(`/v1/workspaces/${WORKSPACE.slug}/forms`, { key: `collapsed_${randomUUID().replace(/-/g, '').slice(0, 8)}`, name: 'Create item', tableId: fx.itemsId });
  const draft = await api.post<{ id: string }>(`/v1/forms/${form.id}/draft`);
  const definition: FormDefinition = {
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Create', layout: 'single' },
    sections: [
      { id: 'main', title: 'Basics', description: null, columns: 1, visible_if: null, fields: [{ key: 'name', type: 'text', column: 'name', label: 'Name', required: true }] },
      {
        id: 'more', title: 'More options', description: null, columns: 1, visible_if: null, collapsed: true,
        fields: [
          { key: 'notes', type: 'textarea', column: 'notes', label: 'Notes', required: !!opts.notesRequired, ...(opts.notesDefault ? { default: opts.notesDefault } : {}) },
          { key: 'amount', type: 'number', column: 'amount', label: 'Amount' },
        ],
      },
    ],
    actions: [],
  } as FormDefinition;
  await api.put(`/v1/form-versions/${draft.id}`, { definition });
  await api.post(`/v1/form-versions/${draft.id}/publish`);
  await api.patch(`/v1/tables/${fx.itemsId}`, { settings: { createFormId: form.id } });
  return fx;
}

async function openDrawer(page: Page, fx: EveryTypeTable): Promise<void> {
  await signIn(page, 'alice', 'ops');
  await page.goto(tableUrl(fx.itemsId));
  await page.getByRole('button', { name: 'Add via form' }).click();
  await expect(drawer(page).getByText('Basics')).toBeVisible();
}

test.beforeEach(async () => {
  await requires('forms');
});
test.afterEach(archiveFixtures);

test.describe('[ops-ui] collapsed form sections @full', () => {
  test('a collapsed section starts closed, opens on click, and its defaults are still saved', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await withCreateForm({ notesDefault: 'n/a' });
    await openDrawer(page, fx);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(drawer(page).getByLabel('Notes')).toBeHidden();
    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer(page).getByLabel('Notes')).toBeVisible();
    await toggle(page).click();
    await expect(drawer(page).getByLabel('Notes')).toBeHidden();
    await drawer(page).getByLabel('Name').fill('First');
    await drawer(page).getByRole('button', { name: 'Create' }).click();
    await expect(drawer(page)).toHaveCount(0);
    // the row was created with the closed section's default
    await expect.poll(async () => (await rowNamed(fx, 'First'))?.values.notes).toBe('n/a');
  });

  test('it opens by itself for a required empty field', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await withCreateForm({ notesRequired: true });
    await openDrawer(page, fx);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer(page).getByLabel('Notes')).toBeVisible();
  });

  test('it opens by itself when the server rejects a field inside it', async ({ page }) => {
    test.setTimeout(120_000);
    // The form and the column leave Amount optional (a required column would start the section open), so only the
    // server's answer can refuse it: the create request is answered with an invalid_form error naming the field.
    const fx = await withCreateForm({});
    await page.route(new RegExp(`/v1/tables/${fx.itemsId}/rows$`), async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ code: 'invalid_form', message: 'The form has errors', details: { errors: { amount: 'Amount is not accepted here' } } }) });
    });
    await openDrawer(page, fx);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await drawer(page).getByLabel('Name').fill('Second');
    await drawer(page).getByRole('button', { name: 'Create' }).click();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer(page).getByLabel('Amount')).toBeVisible();
    await expect(drawer(page).getByText('Amount is not accepted here')).toBeVisible();
    // fixing the field clears its message at once, and the section stays open
    await drawer(page).getByLabel('Amount').fill('5');
    await expect(drawer(page).getByText('Amount is not accepted here')).toHaveCount(0);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  });
});
