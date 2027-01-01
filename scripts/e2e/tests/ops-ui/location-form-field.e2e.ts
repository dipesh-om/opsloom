import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { FormDefinition } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { axeAndShot } from '../../support/axe-shot';
import { archiveFixtures } from '../../support/cleanup';
import { createRow, createTable } from '../../support/factory';
import { cell } from '../../support/grid';

// CE-O4: the location field in a form (an edit form on the record page) and its map link in the grid. Geolocation is mocked by the
// browser context; the link only points at the map (nothing is fetched). axe and a screenshot at 1440 / 1024 / 375 (WB_SHOTS_DIR).
const WIDTHS = [1440, 1024, 375] as const;

async function fixture() {
  const api = await apiAs('alice');
  const t = await createTable(api, { ws: WORKSPACE.slug, columns: [{ key: 'name', label: 'Name', type: 'text' }, { key: 'spot', label: 'Site position', type: 'location' }] });
  const row = await createRow(api, t.id, { name: 'Depot' });
  const form = await api.post<{ id: string }>(`/v1/workspaces/${WORKSPACE.slug}/forms`, { key: `loc_${randomUUID().replace(/-/g, '').slice(0, 8)}`, name: 'Site visit', tableId: t.id });
  const draft = await api.post<{ id: string }>(`/v1/forms/${form.id}/draft`);
  const definition: FormDefinition = {
    schema_version: 3,
    settings: { store_at: null, submit_label: 'Save', layout: 'single' },
    sections: [{ id: 's1', title: 'Visit', description: null, columns: 1, visible_if: null, fields: [
      { key: 'name', type: 'text', column: 'name', label: 'Name', required: true },
      { key: 'spot', type: 'location', column: 'spot', label: 'Site position', required: false },
    ] }],
    actions: [],
  };
  await api.put(`/v1/form-versions/${draft.id}`, { definition });
  await api.post(`/v1/form-versions/${draft.id}/publish`);
  await api.patch(`/v1/tables/${t.id}`, { settings: { editFormId: form.id } });
  return { api, id: t.id, rowId: row.id };
}

test.afterEach(archiveFixtures);

test.describe('[ops-ui] @core location form field: capture, save, map link', () => {
  for (const width of WIDTHS) {
    test.describe(`at ${width}`, () => {
      test.use({ viewport: { width, height: width === 375 ? 812 : 900 }, geolocation: { latitude: 12.9715987, longitude: 77.5945627, accuracy: 14.6 }, permissions: ['geolocation'] });

      test('capturing a position in the form saves it and the grid links to the map', async ({ page }) => {
        test.setTimeout(120_000);
        const fx = await fixture();
        await signIn(page, 'alice', 'ops');
        await page.goto(`/${WORKSPACE.slug}/t/${fx.id}/r/${fx.rowId}`);
        const field = page.getByRole('group').filter({ has: page.getByRole('button', { name: /my location, Site position/ }) });
        await expect(field).toBeVisible();
        await axeAndShot(page, 'location-form-1-idle', width);
        await page.getByRole('button', { name: /^Use my location/ }).click();
        await expect(field).toContainText('12.971599, 77.594563 (±15 m)');
        await expect(field.getByRole('link')).toHaveAttribute('href', /openstreetmap\.org/);
        await axeAndShot(page, 'location-form-2-captured', width);
        await page.getByRole('group', { name: 'Save changes' }).getByRole('button', { name: 'Save' }).click();
        await expect(page.getByRole('group', { name: 'Save changes' })).toContainText('Saved');
        const saved = (await fx.api.get<{ rows: { values: Record<string, unknown> }[] }>(`/v1/tables/${fx.id}/rows`)).rows[0]!.values.spot as { lat: number; accuracy: number };
        expect([saved.lat, saved.accuracy]).toEqual([12.9715987, 14.6]);
        if (width >= 640) {
          await page.goto(`/${WORKSPACE.slug}/t/${fx.id}`);
          const link = cell(page, 'Depot', 'spot').getByRole('link');
          await expect(link).toHaveAttribute('href', /openstreetmap\.org/);
          await expect(link).toHaveAttribute('rel', /noopener/);
          await expect(link).toHaveAttribute('target', '_blank');
          await axeAndShot(page, 'location-form-3-grid-link', width);
        }
      });
    });
  }
});
