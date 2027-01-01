import { expect, test, type Page } from '@playwright/test';
import { apiAs, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { axeAndShot } from '../../support/axe-shot';
import { archiveFixtures } from '../../support/cleanup';
import { createRow, createTable } from '../../support/factory';
import { cell } from '../../support/grid';

// CE-O4: the location column in the grid. Idle, captured (geolocation mocked by the browser context), permission denied with the
// hand-typed fallback, and a validation error; axe on the open editor and a screenshot at 1440 / 1024 / 375 (WB_SHOTS_DIR).
const tableUrl = (id: string) => `/${WORKSPACE.slug}/t/${id}`;
const WIDTHS = [1440, 1024, 375] as const;
const editor = (page: Page) => page.getByRole('group', { name: /Edit cell/ });

async function fixture() {
  const api = await apiAs('alice');
  const t = await createTable(api, { ws: WORKSPACE.slug, columns: [{ key: 'name', label: 'Name', type: 'text' }, { key: 'spot', label: 'Site position', type: 'location' }] });
  const row = await createRow(api, t.id, { name: 'Depot' });
  return { api, id: t.id, rowId: row.id };
}

/** Opens the location editor: on a phone the table is a card list and the record page edits the field; wider screens edit in the grid. */
async function openEditor(page: Page, fx: { id: string; rowId: string }, width: number) {
  if (width < 640) {
    await page.goto(`${tableUrl(fx.id)}/r/${fx.rowId}`);
    await page.getByRole('button', { name: /Site position/ }).click();
  } else {
    await page.goto(tableUrl(fx.id));
    await cell(page, 'Depot', 'spot').dblclick();
  }
}
const spotText = (page: Page, width: number) => (width < 640 ? page.locator('[data-column="spot"]') : cell(page, 'Depot', 'spot'));

test.afterEach(archiveFixtures);

test.describe('[ops-ui] @core location column: capture, denied fallback, validation', () => {
  for (const width of WIDTHS) {
    test.describe(`at ${width}`, () => {
      test.use({ viewport: { width, height: width === 375 ? 812 : 900 }, geolocation: { latitude: 12.9715987, longitude: 77.5945627, accuracy: 14.6 }, permissions: ['geolocation'] });

      test('a captured fix shows its accuracy, saves, and survives reload', async ({ page }) => {
        test.setTimeout(120_000);
        const fx = await fixture();
        await signIn(page, 'alice', 'ops');
        await openEditor(page, fx, width);
        await expect(editor(page)).toBeVisible();
        await axeAndShot(page, 'location-1-idle', width, [['[role=group]']]);
        await page.getByRole('button', { name: 'Use my location' }).click();
        await expect(editor(page)).toContainText('12.971599, 77.594563 (±15 m)');
        await axeAndShot(page, 'location-2-captured', width, [['[role=group]']]);
        await page.getByRole('button', { name: 'Save' }).click();
        await expect(spotText(page, width)).not.toHaveAttribute('data-pending', 'true');
        await page.reload();
        await expect(spotText(page, width)).toContainText('12.971599, 77.594563');
        const saved = (await fx.api.get<{ rows: { values: Record<string, unknown> }[] }>(`/v1/tables/${fx.id}/rows`)).rows[0]!.values.spot as { lat: number; accuracy: number };
        expect([saved.lat, saved.accuracy]).toEqual([12.9715987, 14.6]);
      });
    });

    test.describe(`denied at ${width}`, () => {
      test.use({ viewport: { width, height: width === 375 ? 812 : 900 }, permissions: [] });

      test('permission denied explains itself and offers typing the position; a bad value is refused', async ({ page }) => {
        test.setTimeout(120_000);
        const fx = await fixture();
        await page.addInitScript(() => {
          // a browser whose user has blocked location: every request fails with PERMISSION_DENIED (1)
          Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition: (_ok: unknown, err: (e: { code: number }) => void) => setTimeout(() => err({ code: 1 }), 0) }, configurable: true });
        });
        await signIn(page, 'alice', 'ops');
        await openEditor(page, fx, width);
        await page.getByRole('button', { name: 'Use my location' }).click();
        await expect(editor(page).getByRole('alert')).toContainText('Location access is blocked');
        await expect(editor(page).getByLabel('Latitude')).toBeVisible();
        await axeAndShot(page, 'location-3-denied', width, [['[role=group]']]);
        await editor(page).getByLabel('Latitude').fill('91');
        await editor(page).getByLabel('Longitude').fill('77.5');
        await page.getByRole('button', { name: 'Save' }).click();
        await expect(editor(page)).toContainText('Latitude must be between -90 and 90');
        await axeAndShot(page, 'location-4-error', width, [['[role=group]']]);
        await editor(page).getByLabel('Latitude').fill('12.9716');
        await page.getByRole('button', { name: 'Save' }).click();
        await expect(spotText(page, width)).toContainText('12.971600, 77.500000 (entered by hand)');
      });
    });
  }
});
