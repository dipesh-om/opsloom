import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { ModuleDTO, TableDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures, newFixtureModuleKey, trackFixture } from '../../support/cleanup';
import { cell } from '../../support/grid';
import { settled } from '../../support/axe-shot';

// CE-O7 G2: a retired (archived) choice is not offered for new picks but still reads with its label on rows that hold it.
async function axeAndShot(page: Page, label: string, width: number, scope = 'main') {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [[sel]] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  }, scope);
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] retired choices (CE-O7 G2) @core', () => {
  for (const width of [1440, 1024, 375]) test(`hidden from new picks, still shown and still offered where a row holds it @${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    test.setTimeout(120_000);
    const api = await apiAs('alice');
    const key = newFixtureModuleKey();
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
    const t = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `ret_${key.slice(4)}`, name: 'retired' });
    await api.post(`/v1/tables/${t.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
    const choices = [{ value: 'x', label: 'Xray' }, { value: 'y', label: 'Yankee', archived: true }, { value: 'z', label: 'Zulu' }];
    await api.post(`/v1/tables/${t.id}/columns`, { key: 'stage', label: 'Stage', type: 'single_select', options: { choices } });
    await api.post(`/v1/tables/${t.id}/columns`, { key: 'tags', label: 'Tags', type: 'multi_select', options: { choices } });
    const full = await api.get<TableDTO>(`/v1/tables/${t.id}`);
    await api.patch(`/v1/tables/${t.id}`, { titleColumnId: full.columns.find((c) => c.key === 'name')!.id });
    // the server keeps the flag on the stored column
    expect(full.columns.find((c) => c.key === 'tags')!.options.choices?.find((c) => c.value === 'y')?.archived).toBe(true);
    await api.post(`/v1/tables/${t.id}/rows`, { values: { name: 'holds', tags: ['y'], stage: 'y' } });
    await api.post(`/v1/tables/${t.id}/rows`, { values: { name: 'fresh', tags: [] } });
    trackFixture(mod.id, key, [t.id]);

    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${t.id}`);
    if (width < 600) {
      // phone: the table is cards, not an editable grid; the retired label still reads
      await expect(page.getByText('Yankee').first()).toBeVisible();
      await axeAndShot(page, 'retired-grid', width);
      return;
    }
    await expect(cell(page, 'holds', 'tags')).toContainText('Yankee');
    await expect(cell(page, 'holds', 'stage')).toContainText('Yankee');
    await axeAndShot(page, 'retired-grid', width);

    await cell(page, 'fresh', 'tags').dblclick();
    await expect(page.getByRole('option', { name: 'Zulu' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Yankee' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await cell(page, 'holds', 'tags').dblclick();
    await expect(page.getByRole('option', { name: 'Yankee' })).toBeVisible();
    await page.keyboard.press('Escape');

    // single select: a fresh row is not offered the retired choice, the row that holds it still sees it
    await cell(page, 'fresh', 'stage').dblclick();
    await expect(page.getByRole('option', { name: 'Zulu' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Yankee' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await cell(page, 'holds', 'stage').dblclick();
    await expect(page.getByRole('option', { name: 'Yankee' })).toBeVisible();
  });
});
