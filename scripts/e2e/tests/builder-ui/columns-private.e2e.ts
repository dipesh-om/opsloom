import { expect, test } from '@playwright/test';
import type { ColumnDTO, ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';

const WS = WORKSPACE.slug;

// SP-CB-01: the sensitive column type (group "Private") in the add-column dialog. Fictional names only; no value is ever typed here.
test.describe('[builder-ui] private column in the column dialog @core', () => {
  test('375 / 1024 / 1440: Sensitive type shows the validator and nothing else, axe clean; the column is added with its validator', async ({ page }) => {
    test.setTimeout(180_000);
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E private ${uniqueKey('m').slice(-6)}` });
    const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Sample records' });
    await signIn(page, 'alice', 'builder');

    for (const width of [1440, 1024, 375]) {
      await page.setViewportSize({ width, height: width < 600 ? 900 : 1000 });
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=columns`);
      await page.getByRole('button', { name: 'Add column' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Label').fill('Sample id');
      await dialog.getByLabel('Key').fill('sample_id');
      await dialog.getByRole('button', { name: 'Sensitive', exact: true }).click();
      await expect(dialog.getByLabel('Check the value as')).toBeVisible();
      await expect(dialog.getByLabel('Default value')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `no sideways page scroll @${width}`).toBeLessThanOrEqual(0);
      await axeAndShot(page, 'column-dialog-private', width, [['[role=dialog]']]);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=columns`);
    await page.getByRole('button', { name: 'Add column' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Label').fill('Sample id');
    await dialog.getByLabel('Key').fill('sample_id');
    await dialog.getByRole('button', { name: 'Sensitive', exact: true }).click();
    await dialog.getByLabel('Check the value as').click();
    await page.getByRole('option', { name: /Aadhaar number/ }).click();
    const added = page.waitForResponse((r) => r.url().endsWith(`/tables/${table.id}/columns`) && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Add column' }).click();
    expect((await added).status()).toBe(201);
    const got = await api.get<TableDTO>(`/v1/tables/${table.id}`);
    const col = got.columns.find((c: ColumnDTO) => c.key === 'sample_id')!;
    expect(col.type).toBe('sensitive');
    expect(col.options.validator).toBe('aadhaar');
  });
});
