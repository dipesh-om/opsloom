import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { uuidv7, type FormDefinition } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { cell, draftCell, draftRow } from '../../support/grid';
import { ENTERABLE_TYPES, grantColumns, makeEveryTypeTable, type EveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// track-g Task 6: new row inline (draft row) and in a drawer (auto form or the table's chosen form).
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;

type ApiRow = { id: string; values: Record<string, unknown> };
const rowsOf = async (fx: EveryTypeTable): Promise<ApiRow[]> => {
  const api = await apiAs('alice');
  return (await api.get<{ rows: ApiRow[] }>(`/v1/tables/${fx.itemsId}/rows`, { limit: '100' })).rows;
};
const rowNamed = async (fx: EveryTypeTable, name: string) => (await rowsOf(fx)).find((r) => r.values.name === name);

const requireName = async (fx: EveryTypeTable) => {
  const api = await apiAs('alice');
  await api.put(`/v1/columns/${fx.columns.name!.id}/required`, { value: true });
};

const drawer = (page: Page) => page.getByRole('dialog', { name: 'New row' });

test.afterEach(archiveFixtures);

test.describe('[ops-ui] new rows @full', () => {
  test('inline draft row creates a row; a required column error stays on the draft', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await requireName(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    const before = (await rowsOf(fx)).length;

    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await expect(draftRow(page)).toBeVisible();

    // amount only: the server says name is required, and the error stays on the draft cell with what was typed
    await draftCell(page, 'amount').dblclick();
    await page.getByLabel('Edit cell').fill('42');
    await page.keyboard.press('Enter');
    await expect(draftCell(page, 'name')).toHaveAttribute('data-error', 'Required');
    await expect(draftCell(page, 'amount')).toHaveAttribute('data-value', '42');
    expect((await rowsOf(fx)).length).toBe(before);

    await draftCell(page, 'name').dblclick();
    await page.getByLabel('Edit cell').fill('Gadget');
    await page.keyboard.press('Enter');
    await expect(draftRow(page)).toHaveCount(0);
    await expect(cell(page, 'Gadget', 'name')).toBeVisible();
    await expect(cell(page, 'Gadget', 'amount')).toHaveAttribute('data-value', '42');
    await expect(page.getByRole('status').filter({ hasText: 'Created' })).toBeVisible();
    const created = await rowNamed(fx, 'Gadget');
    expect(created?.values.amount).toBe(42);
    expect((await rowsOf(fx)).length).toBe(before + 1);
  });

  test('a draft with a committed value is not a row until it is finished: Discard undoes it, leaving the row creates it', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    const before = (await rowsOf(fx)).length;

    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await expect(draftRow(page)).toBeVisible();
    // Tab commits without finishing the row
    await draftCell(page, 'name').dblclick();
    await page.getByLabel('Edit cell').fill('Half done');
    await page.keyboard.press('Tab');
    await expect(draftCell(page, 'name')).toHaveAttribute('data-value', '"Half done"');
    await page.waitForTimeout(800);
    expect((await rowsOf(fx)).length).toBe(before); // nothing sent yet
    await page.getByRole('button', { name: 'Discard draft' }).click();
    await expect(draftRow(page)).toHaveCount(0);
    await page.waitForTimeout(500);
    expect((await rowsOf(fx)).length).toBe(before);

    // a second draft: clicking away from the row finishes it
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await draftCell(page, 'name').dblclick();
    await page.getByLabel('Edit cell').fill('Finished');
    await page.keyboard.press('Tab');
    await page.getByRole('grid').click({ position: { x: 700, y: 450 } });
    await expect(draftRow(page)).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Created' })).toBeVisible();
    await expect.poll(async () => (await rowsOf(fx)).length).toBe(before + 1);
    expect(await rowNamed(fx, 'Finished')).toBeTruthy();
  });

  test('New row puts the keyboard on the draft: Enter opens the first editor', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await expect(page.getByRole('grid')).toBeFocused(); // the grid moves the keyboard to the draft one animation frame after it mounts
    await page.keyboard.press('Enter');
    await expect(draftCell(page, 'name').getByLabel('Edit cell')).toBeVisible();
  });

  test('creating again with the same id updates the row, never a duplicate (a retry after a lost response)', async () => {
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const id = uuidv7();
    await api.post(`/v1/tables/${fx.itemsId}/rows`, { id, values: { name: 'Once', amount: 1 } });
    // the retry must succeed as an update (a swallowed error would also leave one row, but with the old values)
    const second = await api.post<{ id: string; values: Record<string, unknown> }>(`/v1/tables/${fx.itemsId}/rows`, { id, values: { name: 'Once', amount: 2 } });
    expect(second.id).toBe(id);
    const once = (await rowsOf(fx)).filter((r) => r.values.name === 'Once');
    expect(once).toHaveLength(1);
    expect(once[0]!.values.amount).toBe(2);
  });

  test('keyboard only: Enter on an unchanged draft cell creates the row', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    const before = (await rowsOf(fx)).length;
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await expect(page.getByRole('grid')).toBeFocused(); // the grid moves the keyboard to the draft one animation frame after it mounts
    await page.keyboard.press('Enter');
    await page.getByLabel('Edit cell').fill('Keys only');
    await page.keyboard.press('Tab'); // commits and leaves; the row is not created
    await expect(draftCell(page, 'name')).toHaveAttribute('data-value', '"Keys only"');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter'); // open the editor on the value that is already there
    await expect(page.getByLabel('Edit cell')).toHaveValue('Keys only');
    await page.keyboard.press('Enter'); // unchanged: still finishes the draft
    await expect(draftRow(page)).toHaveCount(0);
    await expect(cell(page, 'Keys only', 'name')).toBeVisible();
    expect((await rowsOf(fx)).length).toBe(before + 1);
  });

  test('keyboard only: the Create row button finishes a draft and retries after a server error', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    const before = (await rowsOf(fx)).length;
    let failures = 1;
    await page.route(`**/v1/tables/${fx.itemsId}/rows`, async (route) => {
      if (route.request().method() === 'POST' && failures-- > 0) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'Server exploded' } }) });
      } else await route.continue();
    });
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    const create = page.locator('[data-new-row-toolbar]').getByRole('button', { name: 'Create row' });
    await expect(create).toBeDisabled(); // nothing entered yet
    await page.keyboard.press('Enter');
    await page.getByLabel('Edit cell').fill('Retried');
    await page.keyboard.press('Tab');
    await expect(create).toBeEnabled();
    await create.focus();
    await page.keyboard.press('Enter'); // fails
    await expect(page.locator('[data-new-row-toolbar]').getByRole('alert')).toBeVisible();
    await expect(draftRow(page)).toBeVisible();
    expect((await rowsOf(fx)).length).toBe(before);
    await expect(create).toBeEnabled();
    await create.focus();
    await page.keyboard.press('Enter'); // retry succeeds
    await expect(draftRow(page)).toHaveCount(0);
    await expect(cell(page, 'Retried', 'name')).toBeVisible();
    expect((await rowsOf(fx)).length).toBe(before + 1);
  });

  test('opening Add via form or a header menu does not create a half-typed row', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    const before = (await rowsOf(fx)).length;
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await draftCell(page, 'name').dblclick();
    await page.getByLabel('Edit cell').fill('Half typed');
    await page.keyboard.press('Tab');
    await page.locator('button[aria-label$="column menu"]').first().click({ force: true }); // a header menu
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(draftRow(page)).toBeVisible();
    await page.getByRole('button', { name: 'Add via form' }).click();
    await expect(drawer(page)).toBeVisible();
    await drawer(page).locator('[data-column="name"] button').click(); // a click inside the sheet
    await page.keyboard.press('Escape');
    await page.waitForTimeout(800);
    expect((await rowsOf(fx)).length).toBe(before);
  });

  test('inline draft: a file uploaded before the row exists is stored under the new row id', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await requireName(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    const doc = ENTERABLE_TYPES.find((t) => t.key === 'doc')!;
    await doc.enter(page, draftCell(page, 'doc'), fx);
    await expect(draftCell(page, 'name')).toHaveAttribute('data-error', 'Required'); // the row does not exist yet
    await draftCell(page, 'name').dblclick();
    await page.getByLabel('Edit cell').fill('With doc');
    // the first create is refused (422), the retry returns 201: read the API only after that answer
    const createdResponse = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/v1/tables/${fx.itemsId}/rows`) && r.status() === 201);
    await page.keyboard.press('Enter');
    await createdResponse;
    await expect(cell(page, 'With doc', 'name')).toBeVisible();
    const created = await rowNamed(fx, 'With doc');
    const files = created!.values.doc as { path: string; name: string }[];
    expect(files[0]!.name).toBe('sample.pdf');
    expect(files[0]!.path).toMatch(new RegExp(`^${WORKSPACE.id}/${fx.itemsId}/${created!.id}/`));
  });

  test('drawer auto form: every enterable type saves and survives reload', async ({ page }) => {
    test.setTimeout(180_000);
    const fx = await makeEveryTypeTable();
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await page.getByRole('button', { name: 'Add via form' }).click();
    await expect(drawer(page)).toBeVisible();
    for (const t of ENTERABLE_TYPES) {
      const field = drawer(page).locator(`[data-column="${t.key}"]`);
      await expect(field).toBeVisible();
      await t.enter(page, field, fx, 'click');
      await expect(page.getByLabel('Edit cell')).toHaveCount(0);
      await expect(page.locator('[data-slot=popover-content]')).toHaveCount(0);
    }
    await drawer(page).getByRole('button', { name: 'Create row' }).click();
    await expect(drawer(page)).toHaveCount(0);

    const created = await rowNamed(fx, 'Widget');
    expect(created, 'the row was created').toBeTruthy();
    for (const t of ENTERABLE_TYPES) {
      const saved = created!.values[t.key];
      if (t.key === 'doc') {
        expect(saved).toMatchObject(t.raw(fx) as object[]);
        expect((saved as { path: string }[])[0]!.path).toMatch(new RegExp(`^${WORKSPACE.id}/${fx.itemsId}/${created!.id}/`));
      } else expect(saved, t.key).toEqual(t.raw(fx));
    }
    await page.reload();
    for (const t of ENTERABLE_TYPES) {
      if (t.key === 'doc') continue;
      await expect(cell(page, 'Widget', t.key)).toHaveAttribute('data-value', JSON.stringify(t.raw(fx)));
    }
  });

  test('drawer shows server errors under the fields and keeps what was typed', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await requireName(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await page.getByRole('button', { name: 'Add via form' }).click();
    const amount = ENTERABLE_TYPES.find((t) => t.key === 'amount')!;
    await amount.enter(page, drawer(page).locator('[data-column="amount"]'), fx, 'click');
    await drawer(page).getByRole('button', { name: 'Create row' }).click();
    await expect(drawer(page).locator('[data-error-for="name"]')).toHaveText('Required');
    await expect(drawer(page)).toBeVisible();
    await expect(drawer(page).locator('[data-column="amount"]')).toHaveAttribute('data-value', '1234.5');
    // fix it and submit again: exactly one row is created
    const name = ENTERABLE_TYPES.find((t) => t.key === 'name')!;
    await name.enter(page, drawer(page).locator('[data-column="name"]'), fx, 'click');
    await drawer(page).getByRole('button', { name: 'Create row' }).click();
    await expect(drawer(page)).toHaveCount(0);
    expect((await rowsOf(fx)).filter((r) => r.values.name === 'Widget')).toHaveLength(1);
  });

  test('drawer fields link their errors: aria-describedby, a visible required marker, focus returns after an editor closes', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await requireName(fx);
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await page.getByRole('button', { name: 'Add via form' }).click();
    await expect(drawer(page).locator('[data-column="name"]').locator('xpath=ancestor::div[1]').getByText('required', { exact: true })).toBeVisible();
    const amountButton = drawer(page).locator('[data-column="amount"] button');
    await amountButton.click();
    await page.getByLabel('Edit cell').fill('5');
    await page.keyboard.press('Enter');
    await expect(amountButton).toBeFocused(); // back on the field that was edited
    await drawer(page).getByRole('button', { name: 'Create row' }).click();
    const nameButton = drawer(page).locator('[data-column="name"] button');
    await expect(nameButton).toHaveAttribute('aria-describedby', /.+/); // the server's error arrives after the click
    const describedBy = await nameButton.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    await expect(page.locator(`[id="${describedBy}"]`)).toHaveText('Required');
  });

  test('[access] an error on a column the viewer has no cell for is shown on the committed cell', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await requireName(fx);
    await grantColumns(fx, { role: 'member', name: 'hidden' });
    const api = await apiAs('alice');
    await api.put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view', 'create', 'edit'], scopes: {} });
    await signIn(page, 'carol', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    // `name` is hidden for this viewer, so rows cannot be found by it: wait for the grid to have loaded a row
    await expect(page.locator('[role=row][data-row-id]').first()).toBeVisible();
    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await draftCell(page, 'amount').dblclick();
    await page.getByLabel('Edit cell').fill('3');
    await page.keyboard.press('Enter');
    await expect(draftCell(page, 'amount')).toHaveAttribute('data-error', /name.*Required|Required/);
  });

  test('drawer uses the chosen create form when the table sets one', async ({ page }) => {
    await requires('forms');
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const form = await api.post<{ id: string }>(`/v1/workspaces/${WORKSPACE.slug}/forms`, { key: `create_${randomUUID().replace(/-/g, '').slice(0, 8)}`, name: 'Create item', tableId: fx.itemsId });
    const draft = await api.post<{ id: string }>(`/v1/forms/${form.id}/draft`);
    const definition: FormDefinition = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Create', layout: 'single' },
      sections: [{ id: 's1', title: 'Basics', description: null, columns: 1, visible_if: null, fields: [{ key: 'name', type: 'text', column: 'name', label: 'Name', required: true }] }],
      actions: [],
    };
    await api.put(`/v1/form-versions/${draft.id}`, { definition });
    await api.post(`/v1/form-versions/${draft.id}/publish`);
    await api.patch(`/v1/tables/${fx.itemsId}`, { settings: { createFormId: form.id } });
    await signIn(page, 'alice', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await page.getByRole('button', { name: 'Add via form' }).click();
    await expect(drawer(page).getByText('Basics')).toBeVisible();
    await expect(drawer(page).locator('[data-column="amount"]')).toHaveCount(0);
    await drawer(page).getByLabel('Name').fill('From form');
    await drawer(page).getByRole('button', { name: 'Create' }).click();
    await expect(drawer(page)).toHaveCount(0);
    expect(await rowNamed(fx, 'From form')).toBeTruthy();
  });

  test('[access] read-only columns are disabled in the drawer and the draft; hidden ones are absent', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member', notes: 'hidden', amount: 'read' });
    const api = await apiAs('alice');
    await api.put(`/v1/modules/${fx.moduleId}/access/member`, { actions: ['view', 'create', 'edit'], scopes: {} });
    await signIn(page, 'carol', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();

    await page.getByRole('button', { name: 'Add via form' }).click();
    await expect(drawer(page).locator('[data-column="name"]')).toBeVisible();
    await expect(drawer(page).locator('[data-column="notes"]')).toHaveCount(0);
    await expect(drawer(page).locator('[data-column="amount"] button')).toBeDisabled();
    await expect(drawer(page).locator('[data-column="email"] button')).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'New row', exact: true }).click();
    await expect(draftCell(page, 'amount')).toHaveAttribute('aria-readonly', 'true');
    await expect(draftCell(page, 'email')).not.toHaveAttribute('aria-readonly', 'true');
  });

  test('[access] no create action, no New row buttons', async ({ page }) => {
    const fx = await makeEveryTypeTable();
    await grantColumns(fx, { role: 'member' }); // view only
    await signIn(page, 'carol', 'ops');
    await page.goto(tableUrl(fx.itemsId));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(page.getByRole('button', { name: 'New row', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add via form' })).toHaveCount(0);
  });
});
