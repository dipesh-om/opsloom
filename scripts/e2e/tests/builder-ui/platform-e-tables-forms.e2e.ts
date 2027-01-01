import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { FormDTO, FormVersionDTO, InflowConnection, InflowSync, ModuleDTO, TableDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { newFixtureModuleKey, trackFixture } from '../../support/cleanup';
import { addBuilderRow, cell, chip, gridRowNames, header } from '../../support/grid';
import { envUrl } from '../../support/urls';

// Platform e2e scenario E (coordinator plan e2e-builder-platform.md): tables and forms. A table is created in the
// builder UI, rows are added, edited, filtered and sorted in the Data tab, a CSV is imported through the inflow-sync CSV
// panel (progress element), the grid's Export CSV is checked against the stored rows, and a form built on a table is
// published and submitted from the ops New-row drawer; required and type errors write nothing.
const WS = WORKSPACE.slug;
const BUILDER = () => envUrl('BUILDER_URL');
const OPS = () => envUrl('OPS_URL');
const VENDORS_CSV = path.resolve(__dirname, '../../fixtures/vendors.csv');

type Api = Awaited<ReturnType<typeof platformAs>>;
type ApiRow = { id: string; values: Record<string, unknown> };
const rowsOf = async (api: Api, tableId: string) => (await api.get<{ rows: ApiRow[]; total: number }>(`/v1/tables/${tableId}/rows`, { limit: '100' })).rows;
const tag = () => uniqueKey('n').slice(-6);

/** A fresh module (API, run-tagged key so a crashed run is swept) for tests that then create their table in the UI; removed with `cleanup`. */
async function makeModule(api: Api, label: string) {
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: newFixtureModuleKey(), name: `${label} ${tag()}` });
  const tableIds: string[] = [];
  const cleanup = async () => {
    const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
    for (const id of tableIds) {
      await step('archive', () => api.post(`/v1/tables/${id}/archive`, {}));
      await step('purge', () => api.post(`/v1/tables/${id}/purge`, {}));
    }
    await step('module', () => api.del(`/v1/modules/${mod.id}`));
  };
  return { mod, tableIds, cleanup };
}

async function makeTable(api: Api, tableIds: string[], moduleId: string, moduleKey: string, cols: [string, string, string][], unique: string[] = []) {
  const table = await api.post<TableDTO>(`/v1/modules/${moduleId}/tables`, { key: uniqueKey('e2e_t'), name: `E ${tag()}` });
  tableIds.push(table.id);
  trackFixture(moduleId, moduleKey, [table.id]);
  for (const [key, label, type] of cols) await api.post(`/v1/tables/${table.id}/columns`, { key, label, type, ...(unique.includes(key) ? { unique: true } : {}) });
  return table;
}

/** Commits `value` into the draft row's cell. */
async function typeInto(page: Page, col: string, value: string, finish: 'Tab' | 'Enter') {
  await page.locator('[role=row][aria-label="New row"]').locator(`[data-column="${col}"]`).dblclick();
  await page.getByLabel('Edit cell').fill(value);
  await page.keyboard.press(finish);
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') (row.push(field), (field = ''));
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += c;
  }
  if (field !== '' || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => r.some((f) => f !== ''));
}

async function drag(page: Page, from: Locator, to: Locator) {
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 10, { steps: 5 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 15 });
  await page.mouse.up();
}

test.describe('[builder-ui] platform E: tables and forms @full', () => {
  test('E1 create a table in the UI, add rows, edit one, filter and sort; the stored rows agree', async ({ page }) => {
    const api = await platformAs('alice');
    const { mod, tableIds, cleanup } = await makeModule(api, 'E1 tables');
    try {
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/modules`);
      const tableName = `Stock ${tag()}`;
      await page.getByTestId('module-row').filter({ hasText: mod.name }).getByRole('button', { name: 'Add table' }).click();
      await page.getByRole('dialog').getByLabel('Name').fill(tableName);
      await page.getByRole('dialog').getByRole('button', { name: 'Add table' }).click();
      await expect(page).toHaveURL(/\/tables\/([^/?]+)\?tab=columns/);
      const tableId = /\/tables\/([^/?]+)/.exec(page.url())![1]!;
      tableIds.push(tableId);
      trackFixture(mod.id, mod.key, [tableId]); // swept even if this run crashes
      expect((await api.get<TableDTO>(`/v1/tables/${tableId}`)).name, 'stored table name').toBe(tableName);

      // two columns through the Add column dialog
      for (const [label, key, type] of [['Name', 'name', 'Text'], ['Qty', 'qty', 'Number']] as const) {
        await page.getByRole('button', { name: 'Add column' }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByLabel('Label').fill(label);
        await dialog.getByLabel('Key').fill(key);
        await dialog.getByRole('button', { name: type, exact: true }).click();
        await dialog.getByRole('button', { name: 'Add column' }).click();
        await expect(page.getByRole('dialog')).toBeHidden();
      }
      const stored = (await api.get<TableDTO>(`/v1/tables/${tableId}`)).columns.filter((c) => !c.isSystem);
      expect(stored.map((c) => `${c.key}:${c.type}`)).toEqual(['name:text', 'qty:number']);

      // rows through the Data tab's draft row
      await page.goto(`${BUILDER()}/w/${WS}/tables/${tableId}?tab=data`);
      await expect(header(page, 'Name')).toBeVisible();
      for (const [name, qty] of [['Bolt', '5'], ['Anchor', '30'], ['Cable', '12']] as const) {
        await page.getByRole('button', { name: 'New row', exact: true }).click();
        await typeInto(page, 'name', name, 'Tab');
        await typeInto(page, 'qty', qty, 'Enter');
        await expect(cell(page, name, 'qty')).toHaveAttribute('data-value', qty);
      }
      await expect.poll(async () => (await rowsOf(api, tableId)).map((r) => [r.values.name, r.values.qty]).sort()).toEqual([['Anchor', 30], ['Bolt', 5], ['Cable', 12]]);

      // edit a cell in place
      await cell(page, 'Bolt', 'qty').dblclick();
      await page.getByLabel('Edit cell').fill('7');
      await page.keyboard.press('Enter');
      await expect(cell(page, 'Bolt', 'qty')).toHaveAttribute('data-value', '7');
      await expect.poll(async () => (await rowsOf(api, tableId)).find((r) => r.values.name === 'Bolt')?.values.qty).toBe(7);

      // sort by Qty ascending then descending (aria-sort + row order)
      const sortBtn = header(page, 'Qty').locator('button[data-slot="sort-button"]');
      await sortBtn.click();
      await expect(header(page, 'Qty')).toHaveAttribute('aria-sort', 'ascending');
      await expect.poll(() => gridRowNames(page)).toEqual(['Bolt', 'Cable', 'Anchor']);
      await sortBtn.click();
      await expect(header(page, 'Qty')).toHaveAttribute('aria-sort', 'descending');
      await expect.poll(() => gridRowNames(page)).toEqual(['Anchor', 'Cable', 'Bolt']);

      // filter: Qty > 10 hides Bolt (7)
      await addBuilderRow(page, { column: 'Qty', op: 'is greater than', value: '10' });
      await expect(chip(page, 'Qty is greater than 10')).toBeVisible();
      await expect.poll(() => gridRowNames(page)).toEqual(['Anchor', 'Cable']);
      await expect(cell(page, 'Bolt', 'qty')).toHaveCount(0);
    } finally {
      await cleanup();
    }
  });

  test('E2 CSV import through the inflow-sync panel shows the upload progress element; the rows are stored; Export CSV matches them', async ({ page }) => {
    const api = await platformAs('alice');
    const { mod, tableIds, cleanup } = await makeModule(api, 'E2 csv');
    const connections: InflowConnection[] = [];
    let syncId: string | null = null;
    try {
      const table = await makeTable(api, tableIds, mod.id, mod.key, [['external_id', 'External id', 'text'], ['name', 'Name', 'text'], ['amount', 'Amount', 'number']], ['external_id']);
      await expect
        .poll(async () => (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns.find((c) => c.key === 'external_id')?.indexStatus, { timeout: 30_000 })
        .toBe('ready');
      const cols = (await api.get<TableDTO>(`/v1/tables/${table.id}`)).columns;
      const id = (k: string) => cols.find((c) => c.key === k)!.id;
      const conn = await api.post<InflowConnection>(`/v1/workspaces/${WS}/inflow/connections`, { connectorKey: 'csv', name: `csv ${tag()}`, config: {} });
      connections.push(conn);
      const sync = await api.post<InflowSync>(`/v1/tables/${table.id}/inflow/syncs`, {
        connectionId: conn.id, name: `Vendors CSV ${tag()}`, stream: 'file', params: {}, filters: null, trigger: 'manual', scheduleCron: null,
        mapping: [
          { source: '$.external_id', columnId: id('external_id') },
          { source: '$.name', columnId: id('name') },
          { source: '$.amount', columnId: id('amount') },
        ],
        upsertKeyColumnId: id('external_id'), mode: 'full', cursorField: null, onDelete: 'keep', enabled: true,
      });
      syncId = sync.id;

      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/tables/${table.id}?tab=inflow`);
      await page.getByRole('button', { name: `Open sync ${sync.name}`, exact: true }).click();
      const csv = page.getByTestId('csv-import');
      await csv.getByLabel('CSV file', { exact: true }).setInputFiles(VENDORS_CSV);
      await expect(csv.getByTestId('csv-head').getByTestId('csv-head-row')).toHaveCount(3);
      // hold the signed upload so the in-flight state can be asserted, then let it through
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let held = 0;
      await page.route((u) => u.pathname === '/v1/storage/local/upload', async (route) => {
        held++;
        await gate;
        await route.continue();
      });
      await csv.getByRole('button', { name: 'Upload file', exact: true }).click();
      await expect(csv.getByRole('progressbar', { name: 'Upload progress' })).toBeVisible();
      await expect(csv.getByTestId('csv-state')).toContainText('Uploading');
      release();
      await expect(csv.getByTestId('csv-state')).toContainText('Uploaded');
      await csv.getByRole('button', { name: 'Check file', exact: true }).click();
      await expect(csv.getByTestId('csv-state')).toContainText('Checked', { timeout: 60_000 });
      expect(held, 'the file went through the signed upload').toBeGreaterThan(0);
      await expect(csv.getByRole('progressbar', { name: 'Upload progress' })).toHaveCount(0);
      await csv.getByRole('button', { name: 'Import', exact: true }).click();
      // the import's run, not the check's: Check file leaves a dry run in the history (same trigger, would-be counts, nothing written)
      const item = page.locator('[data-testid="run-item"]:not([data-dry-run])').first();
      await expect(item.getByTestId('run-status')).toHaveText('Succeeded', { timeout: 60_000 });
      await expect(item.getByTestId('run-counts')).toHaveText('inserted 3 · updated 0 · unchanged 0 · failed 0');
      const stored = await rowsOf(api, table.id);
      expect(stored.map((r) => [r.values.external_id, r.values.name, r.values.amount]).sort()).toEqual([
        ['v-001', 'Acme Supplies', 1200.5], ['v-002', 'Globex, Ltd.', 300], ['v-003', 'Initech', 75],
      ]);

      // Export CSV from the Data tab grid: header and values equal the stored rows
      await page.goto(`${BUILDER()}/w/${WS}/tables/${table.id}?tab=data`);
      await expect(cell(page, 'Initech', 'amount')).toBeVisible();
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
      const [head = [], ...body] = parseCsv((await readFile(await download.path())).toString().replace(/^﻿/, ''));
      const col = (label: string) => {
        const at = head.indexOf(label);
        expect(at, `CSV header: ${head.join(',')}`).toBeGreaterThan(-1);
        return at;
      };
      expect(body.map((r) => [r[col('External id')], r[col('Name')], Number(r[col('Amount')])]).sort()).toEqual([
        ['v-001', 'Acme Supplies', 1200.5], ['v-002', 'Globex, Ltd.', 300], ['v-003', 'Initech', 75],
      ]);
    } finally {
      const step = async (what: string, fn: () => Promise<unknown>) => fn().catch((e: unknown) => console.warn(`e2e cleanup (${what}):`, (e as Error).message));
      if (syncId) {
        const sid = syncId;
        await step('sync', () => api.del(`/v1/inflow/syncs/${sid}`));
      }
      for (const c of connections) await step('connection', () => api.del(`/v1/inflow/connections/${c.id}`));
      await cleanup();
    }
  });

  test('E3 build a form on a table, publish it, submit it from the ops New-row drawer; required and type errors write nothing', async ({ page }) => {
    const api = await platformAs('alice');
    const { mod, tableIds, cleanup } = await makeModule(api, 'E3 forms');
    try {
      const table = await makeTable(api, tableIds, mod.id, mod.key, [['name', 'Name', 'text'], ['amount', 'Amount', 'number'], ['contact', 'Contact', 'email']]);
      const form = await api.post<FormDTO>(`/v1/workspaces/${WS}/forms`, { key: uniqueKey('e2e_f'), name: `E3 form ${tag()}`, tableId: table.id });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/forms/${form.id}`);
      const palette = page.getByTestId('palette');
      await expect(palette.getByTestId('palette-column-name')).toBeVisible();
      if ((await page.getByTestId('form-section').count()) === 0) await page.getByRole('button', { name: 'Add section' }).click();
      await expect(page.getByTestId('form-section').first()).toBeVisible();
      // drag each column onto the canvas (dnd-kit needs real pointer movement)
      for (const [i, k] of ['name', 'amount', 'contact'].entries()) {
        await drag(page, palette.getByTestId(`palette-column-${k}`), page.getByTestId('form-section').first());
        await expect(page.getByTestId('field-card')).toHaveCount(i + 1);
      }
      await expect(page.getByTestId('field-card')).toHaveCount(3);
      // dnd-kit swallows every click for 50 ms after a drop, so the first click can be lost: click again until the inspector shows name's field
      await expect(async () => {
        await page.getByTestId('field-card').filter({ hasText: 'Column: name' }).click();
        await expect(page.getByTestId('field-inspector').getByTestId('inspector-binding')).toHaveText('Fills column name', { timeout: 1_000 });
      }).toPass({ timeout: 10_000 });
      await page.getByLabel('Required', { exact: true }).check();
      await expect(page.getByTestId('save-state')).toHaveText('Saved');
      await page.getByRole('button', { name: 'Publish' }).click();
      await expect(page.getByTestId('version-badge')).toHaveText('v1 · published');
      const saved = await api.get<FormDTO>(`/v1/forms/${form.id}`);
      const v1 = await api.get<FormVersionDTO>(`/v1/form-versions/${saved.publishedVersionId}`);
      expect(v1.definition.sections[0]!.fields.map((f) => f.column).sort()).toEqual(['amount', 'contact', 'name']);
      expect(v1.definition.sections[0]!.fields.find((f) => f.column === 'name')).toMatchObject({ required: true });

      // choose it as the table's create form, then use it in ops
      await api.patch(`/v1/tables/${table.id}`, { settings: { createFormId: form.id } });
      await page.goto(`${OPS()}/${WS}/t/${table.id}`);
      await page.getByRole('button', { name: 'Add via form' }).click();
      const drawer = page.getByRole('dialog', { name: 'New row' });
      await expect(drawer).toBeVisible();

      // 1: required name missing -> error shown, nothing written
      await drawer.getByLabel('Amount').fill('5');
      await drawer.getByRole('button', { name: /Submit|Create/ }).click();
      await expect(drawer.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
      await expect(drawer.getByText('Required', { exact: true })).toBeVisible();
      await expect(drawer).toBeVisible();
      expect(await rowsOf(api, table.id), 'nothing stored after a required error').toHaveLength(0);

      // 2: wrong type (not an email) -> error shown, nothing written
      await drawer.getByLabel('Name').fill('Valid name');
      await drawer.getByLabel('Contact').fill('not-an-email');
      await drawer.getByRole('button', { name: /Submit|Create/ }).click();
      await expect(drawer).toBeVisible();
      await expect(drawer.getByLabel('Contact')).toHaveAttribute('aria-invalid', 'true');
      await expect(drawer.getByText('Invalid email', { exact: true })).toBeVisible();
      expect(await rowsOf(api, table.id), 'nothing stored after a type error').toHaveLength(0);

      // 3: fix it -> one row stored
      await drawer.getByLabel('Contact').fill('ok@example.com');
      await drawer.getByRole('button', { name: /Submit|Create/ }).click();
      await expect(drawer).toHaveCount(0);
      await expect(cell(page, 'Valid name', 'amount')).toHaveAttribute('data-value', '5');
      const stored = await rowsOf(api, table.id);
      expect(stored).toHaveLength(1);
      expect(stored[0]!.values).toMatchObject({ name: 'Valid name', amount: 5, contact: 'ok@example.com' });
    } finally {
      await cleanup();
    }
  });
});
