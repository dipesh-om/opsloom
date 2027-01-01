import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { settled } from '../../support/axe-shot';

// CE-O7 G2: Retire / Restore in the builder's choice editor (axe on the dialog + shots at 1440 / 1024 / 375).
const WS = WORKSPACE.slug;

async function axeAndShot(page: Page, label: string, width: number) {
  await page.waitForTimeout(500); // the dialog fade-in must finish before axe reads colours
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [['[role=dialog]']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.describe('[builder-ui] retire a choice (CE-O7 G2) @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`Retire and Restore name the option, show the state in text, and save the flag @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E retire ${uniqueKey('m').slice(-6)}` });
      const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Retire' });
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/tables/${table.id}?tab=columns`);
      await page.getByRole('button', { name: 'Add column' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Label').fill('Stage');
      await dialog.getByLabel('Key').fill('stage');
      await dialog.getByRole('button', { name: 'Single select', exact: true }).click();
      await dialog.getByRole('button', { name: 'Add option' }).click();
      await dialog.getByLabel('Option 1 label').fill('Open');
      await dialog.getByRole('button', { name: 'Add option' }).click();
      await dialog.getByLabel('Option 2 label').fill('Closed');
      await dialog.getByRole('button', { name: 'Retire option Closed' }).click();
      await expect(dialog.getByText('Retired', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Restore option Closed' })).toBeVisible();
      await axeAndShot(page, 'retire-editor', width);
      await dialog.getByRole('button', { name: /^Add column$|^Add$|^Save$/ }).last().click();
      await expect(dialog).toHaveCount(0);
      const saved = await api.get<TableDTO>(`/v1/tables/${table.id}`);
      expect(saved.columns.find((c) => c.key === 'stage')!.options.choices).toEqual([
        { value: 'open', label: 'Open' },
        { value: 'closed', label: 'Closed', archived: true },
      ]);
    });
  }
});
