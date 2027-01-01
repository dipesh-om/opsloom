import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { FormDTO, FormVersionDTO, ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const WS = WORKSPACE.slug;

const REQUIRED: [string, string][] = [
  ['/v1/workspaces/{ws}/modules', 'post'],
  ['/v1/modules/{id}/tables', 'post'],
  ['/v1/tables/{id}/columns', 'post'],
  ['/v1/tables/{id}', 'get'],
  ['/v1/workspaces/{ws}/forms', 'post'],
  ['/v1/forms/{id}', 'get'],
  ['/v1/forms/{id}/draft', 'post'],
  ['/v1/form-versions/{id}', 'get'],
  ['/v1/form-versions/{id}', 'put'],
  ['/v1/form-versions/{id}/check', 'post'],
  ['/v1/form-versions/{id}/publish', 'post'],
];

/** A fresh table (amount: number, name: text) and a form bound to it, made through the API as alice. */
async function makeForm(label: string) {
  const api = await platformAs('alice');
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E forms ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: `${label} table` });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'amount', label: 'Amount', type: 'number' });
  await api.post(`/v1/tables/${table.id}/columns`, { key: 'name', label: 'Name', type: 'text' });
  const form = await api.post<FormDTO>(`/v1/workspaces/${WS}/forms`, { key: uniqueKey('e2e_f'), name: `${label} form`, tableId: table.id });
  return { api, table, form };
}

/** dnd-kit needs real pointer movement (a small drag before it activates). */
async function drag(page: Page, from: ReturnType<Page['locator']>, to: ReturnType<Page['locator']>) {
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 10, { steps: 5 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 15 });
  await page.mouse.up();
}

test.describe('[builder-ui] form builder @core', () => {
  // Track O's forms endpoints: while the server's OpenAPI document lacks one of them these tests are skipped (nothing
  // is created). Once they are there they run for real, and a regression that removes one fails the `expect`.
  test.beforeAll(async () => {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
    const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
    const missing = REQUIRED.filter(([path, method]) => !have.get(norm(path))?.[method]);
    test.skip(missing.length > 0, `Task 18 waits on Track O: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  });

  test('drag a column into the form, tighten a rule, see the Types panel, check and publish', async ({ page }) => {
    const { api, form } = await makeForm('Bound');
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/forms/${form.id}`);
    // A form made through the API starts with no section; the palette adds nothing until there is one.
    await page.getByRole('button', { name: 'Add section' }).click();
    await expect(page.getByTestId('form-section')).toBeVisible();

    // The palette's "Columns" group lists the table's columns; drag "amount" onto the canvas.
    const palette = page.getByTestId('palette');
    await expect(palette.getByRole('heading', { name: 'Columns' })).toBeVisible();
    await expect(palette.getByTestId('palette-column-name')).toBeVisible();
    await drag(page, palette.getByTestId('palette-column-amount'), page.getByTestId('form-section').first());
    const card = page.getByTestId('field-card').filter({ hasText: 'Column: amount' });
    await expect(card).toBeVisible();

    // Tighten: min 10.
    await card.click();
    await page.getByLabel('Min', { exact: true }).fill('10');
    await expect(page.getByTestId('save-state')).toHaveText('Saved');

    await page.getByRole('tab', { name: 'Settings' }).click();
    await expect(page.getByTestId('types-panel')).toContainText('amount: number');

    await page.getByRole('button', { name: 'Check' }).click();
    await expect(page.getByTestId('problems')).toContainText('No problems');

    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByTestId('version-badge')).toHaveText('v1 · published');
    await page.getByRole('tab', { name: 'Design' }).click();
    await page.getByTestId('field-card').filter({ hasText: 'Column: amount' }).click();
    await expect(page.getByLabel('Label', { exact: true })).toBeDisabled();
    await expect(page.getByTestId('read-only-banner')).toBeVisible();

    const saved = await api.get<FormDTO>(`/v1/forms/${form.id}`);
    const v1 = await api.get<FormVersionDTO>(`/v1/form-versions/${saved.publishedVersionId}`);
    expect(v1.definition.sections[0]!.fields[0]).toMatchObject({ key: 'amount', column: 'amount', rules: { min: 10 } });
  });

  test('a run-local field is marked and publishes; New draft creates v2 from v1', async ({ page }) => {
    const { api, form } = await makeForm('Local');
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/forms/${form.id}`);
    // A form made through the API starts with no section; the palette adds nothing until there is one.
    await page.getByRole('button', { name: 'Add section' }).click();
    await expect(page.getByTestId('form-section')).toBeVisible();

    await page.getByTestId('palette-type-text').click();
    const card = page.getByTestId('field-card');
    await expect(card.getByTestId('run-local-badge')).toBeVisible();
    await expect(page.getByTestId('save-state')).toHaveText('Saved');

    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByTestId('version-badge')).toHaveText('v1 · published');

    await page.getByRole('button', { name: 'New draft' }).click();
    await expect(page.getByTestId('version-badge')).toHaveText('v2 · draft');
    await expect(page.getByTestId('field-card').getByTestId('run-local-badge')).toBeVisible();

    const after = await api.get<FormDTO>(`/v1/forms/${form.id}`);
    const v2 = await api.get<FormVersionDTO>(`/v1/form-versions/${after.draftVersionId}`);
    expect(v2.version).toBe(2);
    expect(v2.definition.sections[0]!.fields.map((f) => f.type)).toEqual(['text']);
    expect(v2.definition.sections[0]!.fields[0]!.column).toBeUndefined();
  });

  test('publish refused shows the problems list', async ({ page }) => {
    const { api, form } = await makeForm('Refused');
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/forms/${form.id}`);

    // Bind a field to a column the table doesn't have, through the raw JSON.
    await page.getByRole('tab', { name: 'Settings' }).click();
    const bad = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: [{ id: 's1', title: 'Section 1', description: null, columns: 1, visible_if: null, fields: [{ key: 'ghost', column: 'ghost_col', type: 'text' }] }],
      actions: [],
    };
    await page.getByLabel('Definition JSON').fill(JSON.stringify(bad, null, 2));
    await page.getByRole('button', { name: 'Apply JSON' }).click();
    await expect(page.getByTestId('save-state')).toHaveText('Saved');

    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByTestId('problems')).toBeVisible();
    await expect(page.getByTestId('problem').first()).toBeVisible();
    await expect(page.getByTestId('version-badge')).toHaveText('v1 · draft');
    const after = await api.get<FormDTO>(`/v1/forms/${form.id}`);
    expect(after.publishedVersionId).toBeNull();
  });

  // UI-B15: removing a field shows "Removed <label>" with an Undo that puts it back where it was.
  test('removing a field shows Removed · Undo; Undo restores it in place and autosaves; without Undo it stays gone', async ({ page }) => {
    const { api, form } = await makeForm('Undo');
    const draftId = (await api.get<FormDTO>(`/v1/forms/${form.id}`)).draftVersionId!;
    const field = (key: string, label: string) => ({ key, type: 'text', label });
    const def = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: [{ id: 's1', title: 'Section 1', description: null, columns: 1, visible_if: null, fields: [field('first', 'First thing'), field('middle', 'Middle thing'), field('last', 'Last thing')] }],
      actions: [],
    };
    await api.put(`/v1/form-versions/${draftId}`, { definition: def });
    const keys = async () => (await api.get<FormVersionDTO>(`/v1/form-versions/${draftId}`)).definition.sections[0]!.fields.map((f) => f.key);
    expect(await keys()).toEqual(['first', 'middle', 'last']);

    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/forms/${form.id}`);
    const cards = page.getByTestId('field-card');
    await expect(cards).toHaveCount(3);

    // the card's actions show on the selected card: select it, then remove
    const removeMiddle = async () => {
      await cards.nth(1).locator('button[aria-pressed]').click();
      await cards.nth(1).getByRole('button', { name: 'Remove field' }).click();
    };
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Removed Middle thing' });

    await removeMiddle();
    await expect(cards).toHaveCount(2);
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(1)).toHaveAttribute('data-field-key', 'middle');
    await expect(page.getByTestId('save-state')).toHaveText('Saved');
    expect(await keys()).toEqual(['first', 'middle', 'last']);
    await page.reload();
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(1)).toHaveAttribute('data-field-key', 'middle');

    // not undone: the removal is saved and survives a reload
    await removeMiddle();
    await expect(cards).toHaveCount(2);
    await expect(page.getByTestId('save-state')).toHaveText('Saved');
    await page.reload();
    await expect(cards).toHaveCount(2);
    await expect(page.locator('[data-field-key="middle"]')).toHaveCount(0);
    expect(await keys()).toEqual(['first', 'last']);
  });

  test('header: Check sits in the bar on a wide screen and in the More menu on a phone; Publish stays', async ({ page }) => {
    const { form } = await makeForm('Header');
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/forms/${form.id}`);
    const header = page.locator('[data-slot=page-header]');
    await expect(header.getByRole('button', { name: 'Check' })).toBeVisible();
    await expect(header.getByTestId('toolbar-more')).toHaveCount(0);
    const dir = process.env.WB_SHOTS_DIR;
    if (dir) await page.screenshot({ path: `${dir}/form-builder-header-1440.png` });
    await page.setViewportSize({ width: 1024, height: 800 });
    await expect(header.getByRole('button', { name: 'Check' })).toBeVisible();
    if (dir) await page.screenshot({ path: `${dir}/form-builder-header-1024.png` });

    await page.setViewportSize({ width: 375, height: 800 });
    await expect(header.getByRole('button', { name: 'Check' })).toHaveCount(0);
    await expect(header.getByRole('button', { name: 'Publish' })).toBeVisible();
    // the actions stay inside the viewport (they scroll within their own box if short of room; header.scrollWidth also counts sr-only text, so it is not the measure)
    const actions = header.locator('[data-slot=page-header-actions]');
    await expect.poll(async () => (await actions.boundingBox())!.x + (await actions.boundingBox())!.width).toBeLessThanOrEqual(375);
    await expect.poll(async () => (await header.boundingBox())!.width).toBeLessThanOrEqual(375);
    await settled(page);
    await page.evaluate(readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
    const violations = await page.evaluate(async () => {
      const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
      const r = await axe.run('[data-slot=page-header]', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
      return r.violations.map((v) => v.id);
    });
    expect(violations, 'header axe @375').toEqual([]);
    await header.getByTestId('toolbar-more').click();
    await page.getByRole('menuitem', { name: 'Check' }).click();
    await page.getByRole('tab', { name: 'Settings' }).click();
    await expect(page.getByTestId('problems')).toBeVisible();
    if (dir) await page.screenshot({ path: `${dir}/form-builder-header-375.png` });
  });
});
