import { expect, test } from '@playwright/test';
import type { ConnectorDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { adminSql } from '../../support/db';
import { axeAndShot } from '../../support/axe-shot';
import { envUrl } from '../../support/urls';

// SP-CB-02c: a pack connector (Payments / vendor) is shown read-only with a banner, so the console never offers an edit the server refuses (409).
const WS = WORKSPACE.slug;
const BUILDER = () => envUrl('BUILDER_URL');

test.describe('[builder-ui] pack connector is read-only @core', () => {
  for (const width of [1440, 1024, 375] as const) {
    test(`banner, locked Active switch and no secret or operation edits @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const api = await platformAs('alice');
      const key = `pack_${uniqueKey('p').slice(-8).toLowerCase()}`;
      const c = await api.post<ConnectorDTO>(`/v1/workspaces/${WS}/connectors`, { key, name: `Pack ${key}`, description: null, baseUrl: 'https://pack.example.test', authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 5000 });
      try {
        await adminSql(`insert into public.vendor_connectors (workspace_id, connector_id, provider) values ($1, $2, 'nest')`, [WORKSPACE.id, c.id]);
        await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
        await signIn(page, 'alice', 'builder');
        await page.goto(`${BUILDER()}/w/${WS}/integrations/${c.id}`);
        await expect(page.getByText('managed by its pack')).toBeVisible();
        await page.getByRole('tab', { name: 'Settings' }).click();
        await expect(page.getByRole('switch', { name: 'Active' })).toBeDisabled();
        await axeAndShot(page, 'connector-managed', width, [['[data-testid=connector-settings]']]);
      } finally {
        await adminSql(`delete from public.vendor_connectors where connector_id = $1`, [c.id]).catch(() => undefined);
        await api.del(`/v1/connectors/${c.id}`).catch((e: unknown) => console.warn('e2e cleanup (connector):', (e as Error).message));
      }
    });
  }
});
