import type { Page } from '@playwright/test';
import { expect, test } from '@wb/test-kit/fixtures';

// Fictional data from ../fixtures: asset AC-0001 with two inspections, IN-A and IN-B. The supplier lookup of the form is
// answered in the browser (the connector's base URL is not reachable from here), so the count of calls is what shows
// that Refresh runs the action again.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function openSubmit(page: Page) {
  const actions = page.locator('[data-testid="record-actions"]');
  const direct = actions.getByRole('button', { name: 'Submit', exact: true });
  if (!(await direct.count())) await actions.getByRole('button', { name: 'More actions' }).click();
  await ((await direct.count()) ? direct : page.getByRole('menuitem', { name: 'Submit', exact: true })).first().click();
  const dialog = page.getByRole('dialog', { name: 'Submit', exact: true });
  await dialog.waitFor();
  return dialog;
}

async function completeChecklist(dialog: ReturnType<Page['getByRole']>) {
  await dialog.getByTestId('checklist-file-front').setInputFiles({ name: 'front.png', mimeType: 'image/png', buffer: PNG });
  await dialog.getByTestId('checklist-file-nameplate').setInputFiles({ name: 'plate.png', mimeType: 'image/png', buffer: PNG });
  await dialog.getByRole('radio', { name: 'Ok', exact: true }).check();
}

test.describe('[testing] sample-ops inspection photos @core', () => {
  test('submit waits for the checklist; the panels read and refresh; submit still works', async ({ asRole, openRecord, expectState }) => {
    const page = await asRole('technician');
    let lookups = 0;
    await page.route('**/v1/integrations/execute', async (route) => {
      lookups += 1;
      await route.fulfill({ json: { call_id: `call-${lookups}`, ok: true, status: 200, output: { name: 'Filter', in_stock: true }, error: null } });
    });
    await openRecord('inspections', 'IN-A');
    const dialog = await openSubmit(page);

    // The asset's linked fields.
    const asset = dialog.locator('[data-field="field-asset_panel"]');
    await expect(asset).toContainText('AC-0001');
    await expect(asset).toContainText('North Depot');

    // Refresh of the asset panel updates "Last updated".
    const before = await asset.locator('[data-panel-updated]').textContent();
    await page.waitForTimeout(1100);
    await asset.locator('[data-panel-refresh]').click();
    await expect(asset.locator('[data-panel-updated]')).not.toHaveText(before ?? '');

    // Refresh of the action panel runs the action again, and the form still takes no panel value.
    const part = dialog.locator('[data-field="field-part_panel"]');
    await expect(part).toContainText('Filter');
    const first = lookups;
    await part.locator('[data-panel-refresh]').click();
    await expect.poll(() => lookups).toBeGreaterThan(first);

    // The action button is usable at once; the form is checked on the press (spec: one dialog, one press). With the
    // checklist incomplete the press is refused, the dialog stays open and the button can be pressed again.
    const submit = dialog.getByTestId('action-submit');
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(dialog).toBeVisible();
    await expect(submit).toBeEnabled();
    await completeChecklist(dialog);
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
    await expectState('submitted');
  });

  test('a second inspection shows the first one’s photos under compare', async ({ asRole, openRecord, fireTransition, expectState }) => {
    const page = await asRole('technician');
    await openRecord('inspections', 'IN-B');
    const dialog = await openSubmit(page);
    await completeChecklist(dialog);
    await dialog.getByRole('button', { name: /^(Confirm|Submit)$/ }).click();
    await dialog.waitFor({ state: 'hidden' });
    await expectState('submitted');

    // A supervisor sends it back; the technician inspects again and sees the earlier photos.
    await asRole('supervisor');
    await openRecord('inspections', 'IN-B');
    await fireTransition('send_back');
    await expectState('draft');

    const again = await asRole('technician');
    await openRecord('inspections', 'IN-B');
    const second = await openSubmit(again);
    const earlier = second.getByTestId('checklist-compare-unit');
    await expect(earlier).toContainText('Earlier photos');
    await expect(earlier.getByLabel('Earlier photos of Front')).toBeVisible();
  });
});
