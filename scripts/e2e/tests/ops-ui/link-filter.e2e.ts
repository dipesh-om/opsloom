import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { FormDefinition, ModuleDTO, RowDTO, TableDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { archiveFixtures, newFixtureModuleKey, trackFixture } from '../../support/cleanup';
import { requires } from '../../support/requires';
import { settled } from '../../support/axe-shot';

// CE-O7 G1: a link field's `link_filter` narrows the picker by another field of the form; changing that field clears a pick.
async function axeAndShot(page: Page, label: string, width: number, scope: string) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { target: unknown[]; html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: [[sel]] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(' | ')}`);
  }, scope);
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] link filter (CE-O7 G1) @core', () => {
  for (const width of [1440, 1024, 375]) test(`the hub picker offers only hubs of the chosen city @${width}`, async ({ page }) => {
    await requires('forms');
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const api = await apiAs('alice');
    const key = newFixtureModuleKey();
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WORKSPACE.slug}/modules`, { key, name: key });
    const hubs = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `hubs_${key.slice(4)}`, name: 'hubs' });
    await api.post(`/v1/tables/${hubs.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
    await api.post(`/v1/tables/${hubs.id}/columns`, { key: 'city', label: 'City', type: 'text' });
    const hubsFull = await api.get<TableDTO>(`/v1/tables/${hubs.id}`);
    await api.patch(`/v1/tables/${hubs.id}`, { titleColumnId: hubsFull.columns.find((c) => c.key === 'name')!.id });
    const ids: Record<string, string> = {};
    for (const [name, city] of [['Kothrud hub', 'Pune'], ['Hinjewadi hub', 'Pune'], ['Andheri hub', 'Mumbai']]) {
      ids[name!] = (await api.post<RowDTO>(`/v1/tables/${hubs.id}/rows`, { values: { name, city } })).id;
    }
    const visits = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: `visits_${key.slice(4)}`, name: 'visits' });
    await api.post(`/v1/tables/${visits.id}/columns`, { key: 'note', label: 'Note', type: 'text' });
    await api.post(`/v1/tables/${visits.id}/columns`, { key: 'city', label: 'City', type: 'text' });
    await api.post(`/v1/tables/${visits.id}/columns`, { key: 'hub', label: 'Hub', type: 'link', linkTableId: hubs.id });
    trackFixture(mod.id, key, [visits.id, hubs.id]);

    const form = await api.post<{ id: string }>(`/v1/workspaces/${WORKSPACE.slug}/forms`, { key: `visit_${randomUUID().replace(/-/g, '').slice(0, 8)}`, name: 'New visit', tableId: visits.id });
    const draft = await api.post<{ id: string }>(`/v1/forms/${form.id}/draft`);
    const definition: FormDefinition = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Create', layout: 'single' },
      sections: [
        {
          id: 's1', title: 'Visit', description: null, columns: 1, visible_if: null,
          fields: [
            { key: 'city', type: 'text', column: 'city', label: 'City' },
            { key: 'hub', column: 'hub', label: 'Hub', rules: { link_filter: { '==': [{ var: 'city' }, { var: 'form.city' }] } } },
          ],
        },
      ],
      actions: [],
    } as unknown as FormDefinition;
    await api.put(`/v1/form-versions/${draft.id}`, { definition });
    await api.post(`/v1/form-versions/${draft.id}/publish`);
    await api.patch(`/v1/tables/${visits.id}`, { settings: { createFormId: form.id } });

    await signIn(page, 'alice', 'ops');
    await page.goto(`/${WORKSPACE.slug}/t/${visits.id}`);
    // phone: the cards' New row opens the drawer; wider: the grid's New row is an inline draft, so use Add via form
    await page.getByRole('button', { name: width < 600 ? 'New row' : 'Add via form', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New row' });
    await dialog.getByLabel('City').fill('Pune');
    await dialog.getByRole('combobox', { name: /Hub/ }).click();
    await expect(page.getByRole('option', { name: 'Kothrud hub' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Hinjewadi hub' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Andheri hub' })).toHaveCount(0);
    await page.waitForTimeout(500);
    await axeAndShot(page, 'link-filter-open', width, '[role=dialog]');
    await page.getByRole('option', { name: 'Kothrud hub' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('combobox', { name: /Hub/ })).toContainText('Kothrud hub');

    // the controlling field changes: the pick no longer fits, so it is cleared with a note, and the list follows the new city
    // The new city's rows are held back so the picker is open on the old list with the pointer resting on its first row, then
    // the list is replaced under it (a slow connection, or a pointer left where the list opens): the search box must not keep
    // naming the row that went away (aria-activedescendant, axe aria-valid-attr-value).
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/v1\/tables\/[^/]+\/rows\?/, async (route) => { await held; await route.continue(); });
    await dialog.getByLabel('City').fill('Mumbai');
    await expect(dialog.getByRole('combobox', { name: /Hub/ })).not.toContainText('Kothrud hub');
    await expect(dialog.getByRole('status').filter({ hasText: 'Cleared because a field this choice depends on changed' })).toBeVisible();
    await dialog.getByRole('combobox', { name: /Hub/ }).click();
    await page.getByRole('option').first().hover();
    release();
    await expect(page.getByRole('option', { name: 'Andheri hub' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Kothrud hub' })).toHaveCount(0);
    await page.waitForTimeout(500);
    await axeAndShot(page, 'link-filter-cleared', width, '[role=dialog]');
    await page.getByRole('option', { name: 'Andheri hub' }).click();
    await expect(dialog.getByRole('status')).toHaveCount(0);
  });
});
