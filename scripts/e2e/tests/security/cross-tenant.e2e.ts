import { expect, test, type Page } from '@playwright/test';
import { PlatformHttpError, type ModuleDTO, type WorkspaceDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { appUrl, signIn } from '../../support/auth';

const GLOBEX_SLUG = 'globex-test';
type Rows = { rows: { id: string; displayId: string; values: Record<string, unknown> }[]; total: number };

async function tableIdOf(user: 'alice' | 'zed', ws: string, moduleKey: string, tableKey: string): Promise<string> {
  const mods = await (await apiAs(user)).get<ModuleDTO[]>(`/v1/workspaces/${ws}/modules`);
  const t = mods.find((m) => m.key === moduleKey)?.tables?.find((x: { key: string }) => x.key === tableKey);
  if (!t) throw new Error(`${ws}: table ${moduleKey}/${tableKey} not found`);
  return t.id;
}

/** A table of the home workspace that holds a row, with that row and a text of it that must never show up in another tenant's page. */
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function homeTable(): Promise<{ tableId: string; row: Rows['rows'][number]; text: RegExp }> {
  const alice = await apiAs('alice');
  for (const m of await alice.get<ModuleDTO[]>(`/v1/workspaces/${WORKSPACE.slug}/modules`)) {
    for (const t of m.tables ?? []) {
      const row = (await alice.get<Rows>(`/v1/tables/${t.id}/rows`, { limit: 1 })).rows[0];
      if (!row) continue;
      const word = Object.values(row.values).find((v): v is string => typeof v === 'string' && v.length > 3);
      return { tableId: t.id, row, text: new RegExp(escapeRe(word ?? row.displayId)) };
    }
  }
  throw new Error(`${WORKSPACE.slug}: no table with a row`);
}

/** The ops app answers 404 (the platform never says whether the other tenant's workspace, table or row exists). */
/**
 * `status` 404 (default): the whole route is a 404 page. A table id under the caller's own workspace segment renders inside that
 * workspace's shell, which has already streamed (200): there the page must still show no grid and none of the other tenant's data.
 */
async function expectNotFound(page: Page, path: string, leak: RegExp, status: 404 | 200 = 404) {
  const res = await page.goto(`${appUrl('ops')}${path}`);
  expect(res?.status(), path).toBe(status);
  await expect(page.getByRole('grid')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(leak);
}

const refused = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(PlatformHttpError);
  // existence is never leaked: a table, row or member list of another tenant is a 404, never a 403
  expect((err as PlatformHttpError).status).toBe(404);
};

test.describe('[security] cross-tenant isolation through the apps @full', () => {
  test('zed cannot open the home workspace pages or rows; alice cannot open Globex', async ({ page }) => {
    const alice = await apiAs('alice');
    const { tableId: homeTableId, row: homeRow, text: homeText } = await homeTable();
    const homeName = (await alice.get<WorkspaceDTO[]>('/v1/workspaces')).find((w) => w.slug === WORKSPACE.slug)!.name;
    const zed = await apiAs('zed');
    const globexTable = await tableIdOf('zed', GLOBEX_SLUG, 'ops', 'tickets');
    const globexRow = (await zed.get<Rows>(`/v1/tables/${globexTable}/rows`, { limit: 1 })).rows[0]!;

    // zed (owner of Globex only): his own workspace works, the home workspace, table and row are 404 pages.
    await signIn(page, 'zed', 'ops');
    await page.goto(`${appUrl('ops')}/${GLOBEX_SLUG}/t/${globexTable}`);
    await expect(page.getByRole('grid')).toBeVisible();
    await expect(page.locator('body')).toContainText('Printer offline on floor 2');
    await expect(page.locator('body')).not.toContainText(homeText);

    await expectNotFound(page, `/${WORKSPACE.slug}`, new RegExp(escapeRe(homeName)));
    await expectNotFound(page, `/${WORKSPACE.slug}/t/${homeTableId}`, homeText);
    await expectNotFound(page, `/${WORKSPACE.slug}/t/${homeTableId}/r/${homeRow.id}`, new RegExp(homeRow.displayId));
    // Addressing the home workspace by workspace id is no different.
    await expectNotFound(page, `/${WORKSPACE.id}/t/${homeTableId}`, homeText);
    // The platform agrees: the home table, row and member list are refused for zed.
    await refused(zed.get(`/v1/tables/${homeTableId}/rows`, { limit: 1 }));
    await refused(zed.get(`/v1/tables/${homeTableId}/rows/${homeRow.id}`));
    await refused(zed.get(`/v1/workspaces/${WORKSPACE.slug}/members`));
    // A Globex table opened under the home workspace segment must not resolve either.
    await expectNotFound(page, `/${WORKSPACE.slug}/t/${globexTable}`, /Printer offline/);
    // ...and zed's own workspace segment with the home table must not resolve either.
    await expectNotFound(page, `/${GLOBEX_SLUG}/t/${homeTableId}`, homeText, 200);

    // alice (home workspace only): it works; Globex's workspace, table and row are 404 pages.
    await page.context().clearCookies();
    await signIn(page, 'alice', 'ops');
    await page.goto(`${appUrl('ops')}/${WORKSPACE.slug}/t/${homeTableId}`);
    await expect(page.getByRole('grid')).toBeVisible();
    await expectNotFound(page, `/${GLOBEX_SLUG}`, /Globex Test/);
    await expectNotFound(page, `/${GLOBEX_SLUG}/t/${globexTable}`, /Printer offline/);
    await expectNotFound(page, `/${GLOBEX_SLUG}/t/${globexTable}/r/${globexRow.id}`, new RegExp(globexRow.displayId));
    await expectNotFound(page, `/bbbbbbbb-0000-0000-0000-000000000001/t/${globexTable}`, /Printer offline/);
    await refused(alice.get(`/v1/tables/${globexTable}/rows`, { limit: 1 }));
    await refused(alice.get(`/v1/tables/${globexTable}/rows/${globexRow.id}`));
    await refused(alice.get(`/v1/workspaces/${GLOBEX_SLUG}/members`));
    // A home table under the Globex segment must not resolve.
    await expectNotFound(page, `/${GLOBEX_SLUG}/t/${homeTableId}`, homeText);
    // ...and alice's own workspace segment with Globex's table must not resolve either.
    await expectNotFound(page, `/${WORKSPACE.slug}/t/${globexTable}`, /Printer offline/, 200);
  });
});
