import { expect, test, type Page } from '@playwright/test';
import type { FormDTO, ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const BUILDER = `${process.env.BUILDER_URL}/w/${WORKSPACE.slug}`;

/** A bound form with a long name (the header has the version badge and, with two versions, the link to the other one). */
async function makeTwoVersionForm() {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key: uniqueKey('e2e_m'), name: `E2E hdr ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Header table' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  const form = await api.post<FormDTO>(`/v1/workspaces/${WORKSPACE.slug}/forms`, { key: uniqueKey('e2e_f'), name: 'Quarterly return review', tableId: table.id });
  return form;
}

/** Publishes v1 through the designer (a form needs one field first) and starts the v2 draft. */
async function twoVersions(page: Page, formId: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${BUILDER}/forms/${formId}`);
  await page.getByRole('button', { name: 'Add section' }).click();
  await page.getByTestId('palette-type-text').click();
  await expect(page.getByTestId('save-state')).toHaveText('Saved');
  await page.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByTestId('version-badge')).toHaveText('v1 · published');
  await page.getByRole('button', { name: 'New draft' }).click();
  await expect(page.getByTestId('version-badge')).toHaveText('v2 · draft');
}

test.describe('[builder-ui] form designer header @core', () => {
  test('at 820 the crumb and the form name keep their room: the link to the other version moves into More', async ({ page }) => {
    const form = await makeTwoVersionForm();
    await signIn(page, 'alice', 'builder');
    await twoVersions(page, form.id);
    await page.setViewportSize({ width: 820, height: 900 });
    const header = page.locator('[data-slot=page-header]');
    await expect(header.getByRole('heading', { name: 'Quarterly return review' })).toBeVisible();
    // the crumb is whole, and the form name (which ellipsises by design, with its full text in the title) keeps real room
    const crumb = header.getByRole('link', { name: 'Forms' });
    expect(await crumb.evaluate((n) => n.scrollWidth - n.clientWidth), 'the crumb text is not clipped (it was 24px short before; 2px is the link\'s own padding)').toBeLessThanOrEqual(4);
    const name = header.getByRole('heading', { name: 'Quarterly return review' }).locator('span');
    expect((await name.boundingBox())!.width, 'the form name keeps at least 160px').toBeGreaterThanOrEqual(160);
    await expect(header.getByRole('button', { name: /^View v1/ })).toHaveCount(0);
    await header.getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByRole('menuitem', { name: /^View v1 \(published\)/ })).toBeVisible();
  });

  test('at 1024 the link to the other version stays in the header', async ({ page }) => {
    const form = await makeTwoVersionForm();
    await signIn(page, 'alice', 'builder');
    await twoVersions(page, form.id);
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(page.locator('[data-slot=page-header]').getByRole('button', { name: /^View v1 \(published\)/ })).toBeVisible();
  });
});
