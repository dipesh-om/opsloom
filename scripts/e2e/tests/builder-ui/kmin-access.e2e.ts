import { expect, test } from '@playwright/test';
import type { ModuleDTO, ReportAccessDTO, ReportDTO, TableDTO } from '@wb/types';
import { axeAndShot } from '../../support/axe-shot';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';
import { adminSql } from '../../support/db';
import { envUrl } from '../../support/urls';

// CE-L4 k_min UI: the Access panel's small-group override editor, against the real API (alice is owner of the seeded workspace).
const WS = WORKSPACE.slug;
const BUILDER = () => envUrl('BUILDER_URL');

test.describe('[reports] builder Access panel: small-group overrides @full', () => {
  for (const width of [1280, 375]) test(`a role gets a measure with small groups blanked, k saved, a bad k refused @${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    // the reports flag is on in the demo seed; a stack without it needs it for the report routes (idempotent, local database only)
    await adminSql(`update public.workspaces set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('reports', coalesce(settings -> 'reports', '{}'::jsonb) || '{"enabled":true}'::jsonb) where slug = $1`, [WS]);
    const api = await platformAs('alice');
    const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: 'E2E kmin' });
    const trips = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_kt'), name: 'Kmin trips' });
    await api.post(`/v1/tables/${trips.id}/columns`, { key: 'hub', label: 'Hub', type: 'text' });
    await api.post(`/v1/tables/${trips.id}/columns`, { key: 'km', label: 'Km', type: 'number' });
    for (const [hub, km] of [['H1', 10], ['H1', 5], ['H2', 7]] as const) await api.post(`/v1/tables/${trips.id}/rows`, { values: { hub, km } });
    const made = await api.post<ReportDTO>(`/v1/workspaces/${WS}/reports`, {
      key: uniqueKey('kmin'),
      name: 'Kmin access',
      definition: { version: 1, source: { kind: 'table', table: trips.key }, joins: [], filters: [], dimensions: [{ key: 'hub', label: 'Hub', ref: 'hub' }], measures: [{ key: 'total', label: 'Total km', fn: 'sum', ref: 'km' }] },
    });
    try {
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${WS}/reports/${made.id}`);
      const panel = page.getByTestId('report-access');
      await panel.scrollIntoViewIfNeeded();
      const role = panel.getByTestId('access-role').first();
      await role.getByTestId('access-view').click();
      await expect.poll(async () => (await api.get<ReportAccessDTO>(`/v1/reports/${made.id}/access`)).grants.length).toBe(1);
      const editor = role.getByTestId('kmin-editor');
      await editor.locator('summary').click();
      await editor.getByTestId('kmin-on').click();
      await expect.poll(async () => (await api.get<ReportAccessDTO>(`/v1/reports/${made.id}/access`)).overrides).toEqual([{ measureKey: 'total', roleKey: expect.any(String), kMin: 5 }]); // the workspace floor, never null (null = blanking off, owner/admin only)

      const k = editor.getByTestId('kmin-k');
      await k.fill('1');
      await expect(editor.getByRole('alert')).toContainText('2 to 100');
      await k.fill('8');
      await k.press('Enter');
      await expect.poll(async () => (await api.get<ReportAccessDTO>(`/v1/reports/${made.id}/access`)).overrides[0]?.kMin).toBe(8);

      await axeAndShot(page, 'kmin-access', width);
      await editor.getByTestId('kmin-on').click();
      await expect.poll(async () => (await api.get<ReportAccessDTO>(`/v1/reports/${made.id}/access`)).overrides).toEqual([]);
    } finally {
      await api.del(`/v1/reports/${made.id}`).catch(() => undefined);
      await api.post(`/v1/tables/${trips.id}/archive`, {}).catch(() => undefined);
      await api.post(`/v1/tables/${trips.id}/purge`, {}).catch(() => undefined);
      await api.del(`/v1/modules/${mod.id}`).catch(() => undefined);
    }
  });
});
