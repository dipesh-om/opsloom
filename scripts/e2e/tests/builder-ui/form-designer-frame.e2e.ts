import { expect, test } from '@playwright/test';
import type { FormDTO, ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';

const BUILDER = `${process.env.BUILDER_URL}/w/${WORKSPACE.slug}`;

/** A draft form bound to a fresh table with one column, made through the API as alice. */
async function makeForm() {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key: uniqueKey('e2e_m'), name: `E2E frame ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Frame table' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  return api.post<FormDTO>(`/v1/workspaces/${WORKSPACE.slug}/forms`, { key: uniqueKey('e2e_f'), name: 'Frame form', tableId: table.id });
}

test.describe('[builder-ui] form designer frame @core', () => {
  test.beforeEach(async ({ page }) => {
    const form = await makeForm();
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BUILDER}/forms/${form.id}`);
    await page.getByRole('button', { name: 'Add section' }).click();
    await expect(page.getByTestId('form-section').first()).toBeVisible();
  });

  test('at 1440 the palette and the canvas sit side by side, at the frame\'s palette width', async ({ page }) => {
    const palette = page.getByRole('complementary', { name: 'Palette' });
    await expect(palette).toBeVisible();
    await expect(page.getByTestId('form-section').first()).toBeVisible();
    // the frame's token (--spacing-palette, 14rem), not the designer's own column
    expect((await palette.boundingBox())!.width).toBe(224);
    // one palette element, so the existing `getByTestId('palette')` still finds exactly one
    await expect(page.getByTestId('palette')).toHaveCount(1);
  });

  test('at 1440 selecting a field opens the inspector at the frame\'s inspector width', async ({ page }) => {
    await page.getByTestId('palette').getByTestId('palette-column-amount').click();
    await page.getByTestId('field-card').first().click();
    const inspector = page.getByTestId('inspector');
    await expect(inspector).toBeVisible();
    await expect(inspector.getByTestId('field-inspector')).toBeVisible();
    expect((await inspector.boundingBox())!.width).toBe(360);
  });

  test('at 1100 the palette is an overlay, closed until opened, and the inspector opens on a selection', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(page.getByRole('complementary', { name: 'Palette' })).toBeHidden();
    await page.getByRole('button', { name: 'Show the palette' }).click();
    await expect(page.getByRole('complementary', { name: 'Palette' })).toBeVisible();
    await page.getByRole('button', { name: 'Hide the palette' }).click();
    await expect(page.getByRole('complementary', { name: 'Palette' })).toBeHidden();

    await expect(page.getByTestId('inspector')).toBeHidden();
    await page.getByTestId('form-section').first().locator('h3 button').click();
    await expect(page.getByTestId('inspector')).toBeVisible();
    await expect(page.getByTestId('inspector').getByTestId('section-inspector')).toBeVisible();
  });

  test('at 700 a notice replaces the designer panes; the tabs stay', async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 900 });
    await expect(page.getByTestId('designer-notice')).toContainText('The designer needs a wider screen');
    await expect(page.getByRole('tab', { name: 'Settings' })).toBeVisible();
  });

  test('below 1280 the frame\'s toggles do not cover the canvas, and at every width the inspector header keeps clear of its buttons', async ({ page }) => {
    await page.getByTestId('palette').getByTestId('palette-column-amount').click();
    for (const width of [1440, 1024, 820]) {
      await page.setViewportSize({ width, height: 900 });
      if (width < 1280) {
        const toggle = (await page.getByTestId('palette-open').boundingBox())!;
        const section = (await page.getByTestId('form-section').first().boundingBox())!;
        expect(section.y, `the first section starts below the palette toggle @${width}`).toBeGreaterThanOrEqual(toggle.y + toggle.height);
      }
      if (await page.getByTestId('inspector-close').isVisible()) await page.getByTestId('inspector-close').click(); // an overlay left open by the width before covers the card
      await page.getByTestId('field-card').first().click();
      const show = page.getByRole('button', { name: 'Show the inspector' });
      if (await show.isVisible()) await show.click(); // already selected: the overlay stays closed until asked
      await expect(page.getByTestId('inspector-expand')).toBeVisible();
      const binding = (await page.getByTestId('inspector-binding').boundingBox())!;
      if (process.env.WB_SHOTS_DIR) await page.screenshot({ path: `${process.env.WB_SHOTS_DIR}/form-designer-${width}.png` });
      for (const id of width < 1280 ? ['inspector-expand', 'inspector-close'] : ['inspector-expand']) {
        const button = (await page.getByTestId(id).boundingBox())!;
        expect(binding.x + binding.width, `the binding text ends before ${id} @${width}`).toBeLessThanOrEqual(button.x);
      }
    }
  });
});
