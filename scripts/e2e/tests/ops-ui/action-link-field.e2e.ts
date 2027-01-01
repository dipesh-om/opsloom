import { expect, test } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures } from '../../support/cleanup';
import { createForm, createWorkflow, publish, startRun } from '../../support/factory';
import { actionCell, cell, takeRowAction } from '../../support/grid';
import { makeEveryTypeTable } from '../../support/every-type-table';
import { requires } from '../../support/requires';

// A take-action form with a link field: the dialog hands the form its link search AND binds a column-bound field to its column (that is
// where a link field gets its target table), so the field is enabled, lists rows of the target table, and the transition is submitted with
// the pick (before, every link field in an action form was disabled, then enabled but empty).
test.beforeEach(async () => {
  await requires('engine');
});
test.afterEach(archiveFixtures);

test.describe('[ops-ui] take action form with a required link field @core', () => {
  // `fieldKey` is the form field's own key; `column` the table column it is bound to (the usual case: a different key, so the link target exists only on the column).
  for (const { name, fieldKey } of [
    { name: 'a field bound to the column of the same key', fieldKey: 'vendor' },
    { name: 'a field with its own key bound to the vendor column', fieldKey: 'pick_vendor' },
  ]) {
    test(`${name}: the link field lists the target rows, can be filled, and the action submits`, async ({ page }) => {
      test.setTimeout(120_000);
      const fx = await makeEveryTypeTable();
      const api = await apiAs('alice');
      const form = await createForm(api, { ws: WORKSPACE.slug, tableId: fx.itemsId, fields: [{ key: fieldKey, type: 'link', label: 'Vendor', column: 'vendor' }], required: [fieldKey], name: 'pick vendor' });
      const wf = await createWorkflow(api, {
        tableId: fx.itemsId,
        name: 'pick',
        statusColumn: { key: 'pick', label: 'Pick' },
        startPolicy: 'manual',
        states: ['draft', 'picked'],
        transitions: [{ key: 'choose', from: 'draft', to: 'picked', roles: [], formId: form.id }],
      });
      await publish(api, wf);
      await signIn(page, 'alice', 'ops');
      await page.goto(`/${WORKSPACE.slug}/t/${fx.itemsId}`);
      await expect(cell(page, 'apple', 'name')).toBeVisible();
      await takeRowAction(page, 'apple', 'Start');
      await expect(cell(page, 'apple', 'pick')).toContainText('Draft');
      // the row now has a task for alice: its only action is the named button in the Action cell
      // (the task reaches the cell after the my-tasks refetch: wait for the button instead of assuming it is there)
      const choose = actionCell(page, 'apple').getByRole('button', { name: /^Choose on / });
      await expect(choose).toBeVisible({ timeout: 20_000 });
      await choose.click();
      const dialog = page.getByRole('dialog');
      const field = dialog.getByLabel('Vendor');
      await expect(field).toBeEnabled();
      await field.click();
      await page.getByRole('option', { name: 'V2 Beta' }).click();
      await page.getByTestId('action-submit').click();
      await expect(cell(page, 'apple', 'pick')).toContainText('Picked');
    });
  }

  // The dialog binds its form to the table's columns, so it waits for them. Home does not load the table, so there the request is the dialog's own:
  // when it fails the dialog says so with a Retry (never an endless spinner) and the action stays off.
  test('the columns request fails: the dialog shows an error with Retry and the action is off; Retry brings the form back', async ({ page }) => {
    test.setTimeout(120_000);
    const fx = await makeEveryTypeTable();
    const api = await apiAs('alice');
    const form = await createForm(api, { ws: WORKSPACE.slug, tableId: fx.itemsId, fields: [{ key: 'note', type: 'text', label: 'Note', unbound: true }], name: 'retry note' });
    const wf = await createWorkflow(api, {
      tableId: fx.itemsId,
      name: 'retrycase',
      statusColumn: { key: 'retrycase', label: 'Retry case' },
      startPolicy: 'manual',
      states: ['draft', 'done'],
      transitions: [{ key: 'finish', from: 'draft', to: 'done', roles: [], formId: form.id }],
    });
    await publish(api, wf);
    await startRun(api, { tableId: fx.itemsId, rowId: fx.rows['apple'], workflowId: wf.id });
    let fail = true;
    await page.route(new RegExp(`/v1/tables/${fx.itemsId}(\\?.*)?$`), (route) => (fail && route.request().method() === 'GET' ? route.abort() : route.continue()));
    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}`);
    const row = page.getByRole('region', { name: 'Waiting on you' }).getByTestId('task-item').filter({ hasText: 'retrycase' }).first();
    await row.getByRole('button').first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('alert').filter({ hasText: 'could not be loaded' })).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText('Loading form…')).toHaveCount(0);
    // the state label comes from the table's columns: with them missing the header names no destination, never the raw state key
    await expect(dialog).toContainText('This moves it from');
    await expect(dialog).not.toContainText('done');
    await expect(dialog.getByRole('button', { name: 'Retry' })).toBeFocused();
    await expect(page.getByTestId('action-submit')).toBeDisabled();
    fail = false;
    await dialog.getByRole('button', { name: 'Retry' }).click();
    await expect(dialog.getByLabel('Note')).toBeVisible();
    await expect(dialog).toContainText('Done'); // the state LABEL, once the columns are there
    await expect(page.getByTestId('action-submit')).toBeEnabled();
  });
});
