import { expect, test } from '@playwright/test';
import type { ConnectorDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { envUrl } from '../../support/urls';

// SP-CB-02: a connector can be created switched off, shows "Off" in the list and on its page, and is switched on in its settings.
// axe on the page and a screenshot at 1440 / 1024 / 375 (WB_SHOTS_DIR).
const WS = WORKSPACE.slug;
const MOCKS = envUrl('MOCKS_URL');
const BUILDER = () => envUrl('BUILDER_URL');

test.describe('[builder-ui] connector switched off @core', () => {
  for (const width of [1440, 1024, 375] as const) {
    test(`create it switched off, see Off, switch it on @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const name = `Off connector ${uniqueKey('n').slice(-7)}`;
      let id: string | undefined;
      try {
        await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER()}/w/${WS}/integrations`);
        await page.getByRole('button', { name: 'New connector', exact: true }).first().click();
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
        await dialog.getByRole('textbox', { name: 'Base URL', exact: true }).fill(MOCKS);
        const startOff = dialog.getByRole('checkbox', { name: 'Create it switched off' });
        // the page audit counts a target under 24 px as a finding; measure once the dialog's open animation has settled
        await expect.poll(async () => {
          const box = (await startOff.boundingBox())!;
          return Math.min(box.width, box.height);
        }, { message: 'the checkbox is at least 24 px once the dialog has settled' }).toBeGreaterThanOrEqual(24);
        await startOff.check();
        await axeAndShot(page, 'connector-off-1-new', width, [['[role=dialog]']]);
        await dialog.getByRole('button', { name: 'Create', exact: true }).click();
        await expect(page).toHaveURL(/\/integrations\/[0-9a-f-]{36}/);
        id = page.url().match(/\/integrations\/([0-9a-f-]{36})/)![1]!;
        await expect(page.getByTestId('connector-off')).toBeVisible();
        expect((await api.get<ConnectorDTO>(`/v1/connectors/${id}`)).enabled).toBe(false);

        await page.getByRole('tab', { name: 'Settings' }).click();
        const active = page.getByRole('switch', { name: 'Active' });
        await expect(active).not.toBeChecked();
        await axeAndShot(page, 'connector-off-2-settings', width, [['[data-testid=connector-settings]']]);
        await active.click();
        await page.getByTestId('connector-save').click();
        await expect(page.getByTestId('connector-off')).toHaveCount(0);
        expect((await api.get<ConnectorDTO>(`/v1/connectors/${id}`)).enabled).toBe(true);

        // switched off again from the settings, then the list shows the badge
        await active.click();
        await page.getByTestId('connector-save').click();
        await expect(page.getByTestId('connector-off')).toBeVisible();
        await page.goto(`${BUILDER()}/w/${WS}/integrations`);
        await expect(page.getByTestId('connector-row').filter({ hasText: name }).getByTestId('row-off')).toBeVisible();
        await axeAndShot(page, 'connector-off-3-list', width, [['[data-testid=connectors-table]']]);
      } finally {
        if (id) await api.del(`/v1/connectors/${id}`).catch((e: unknown) => console.warn('e2e cleanup (connector):', (e as Error).message));
      }
    });
  }
});
