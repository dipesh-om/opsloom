import { expect, test } from "@playwright/test";
import type { ModuleDTO } from "@wb/types";
import { PlatformHttpError, type PlatformClient } from "@wb/core/platform/client";
import { sampleUser, signInSample, SAMPLE_OPS_TENANT, type SampleRole } from "../../support/sample-ops";
import { envUrl } from "../../support/urls";

// Row scope by a member attribute, on the Sample Ops `sites` table (examples/sample-ops/tables/sites/access.yaml): two roles see only the sites of
// their own region (region_viewer = south, region_editor = east; the region is the member attribute `region`) and cannot change one.
// region_viewer holds view only; region_editor holds edit on its region's sites but every column is read-only. The same two outcomes the journey
// observed for the old fleet roles: a write to a site of another region is refused 403 for the view-only role and 404 for the one that holds edit.
const OPS = () => envUrl("OPS_URL");
const WS = SAMPLE_OPS_TENANT.slug;
/** The status a write to a site outside the person's region gets (observed on the first stack run: see the PR). */
const FOREIGN_WRITE: Record<string, number> = { region_viewer: 403, region_editor: 404 };

type Page_ = { rows: { id: string; version: number; values: Record<string, unknown> }[]; total: number };

async function refusal(call: Promise<unknown>): Promise<PlatformHttpError> {
  const e = await call.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, "the call is refused").toBeInstanceOf(PlatformHttpError);
  return e as PlatformHttpError;
}
const rowOf = async (api: PlatformClient, tableId: string, rowId: string) =>
  (await api.get<{ row: { version: number; values: Record<string, unknown> } }>(`/v1/tables/${tableId}/rows/${rowId}`)).row;
/** The member attribute `region` of each person (scripts/seed/sample-ops/identity.mjs, pinned by its unit test; not imported: that file pulls in ESM-only seed code). */
const REGION: Record<string, string> = { region_viewer: "south", region_editor: "east" };
const regionOf = (role: string): string => REGION[role]!;
const regionsOf = (p: Page_) => [...new Set(p.rows.map((r) => String(r.values.region)))].sort();

test.describe("[access] region-scoped roles see only their region @full", () => {
  // the people exist only in the Sample Ops world: the core workspace has none

  for (const role of ["region_viewer", "region_editor"] as const satisfies readonly SampleRole[]) {
    test(`${role} sees only the sites of its own region and cannot change one`, async ({ page }) => {
      test.setTimeout(120_000);
      const mine_ = regionOf(role);
      const owner = await sampleUser("owner");
      const mods = await owner.get<ModuleDTO[]>(`/v1/workspaces/${WS}/modules`);
      const sites = mods.flatMap((m) => m.tables ?? []).find((t) => t.key === "sites")!;
      const me = await sampleUser(role);
      const all = await owner.get<Page_>(`/v1/tables/${sites.id}/rows`, { limit: 200 });
      const mine = await me.get<Page_>(`/v1/tables/${sites.id}/rows`, { limit: 200 });
      expect(regionsOf(all).length, "the sites span more than one region").toBeGreaterThan(1);
      expect(regionsOf(mine), "only the person's region").toEqual([mine_]);
      expect(mine.total).toBeLessThan(all.total);

      // UI: the grid lists only that region and its cells are read-only
      await signInSample(page, role, "ops");
      await page.goto(`${OPS()}/${WS}/t/${sites.id}`);
      const regionCells = page.locator('[role=row][data-row-id] [data-column="region"]');
      await expect(regionCells.first()).toBeVisible({ timeout: 30_000 });
      const shown = [...new Set((await regionCells.allInnerTexts()).map((t) => t.trim().toLowerCase()))].sort();
      expect(shown, "the grid lists the person's region only").toEqual([mine_]);
      const name = page.locator('[role=row][data-row-id] [data-column="name"]').first();
      await expect(name).toHaveAttribute("aria-readonly", "true");
      await name.dblclick();
      await expect(page.getByLabel("Edit cell")).toHaveCount(0);

      // a site of another region: not found in the UI, refused by the API, and a write to it is refused and writes nothing
      const foreign = all.rows.find((r) => r.values.region !== mine_)!;
      await page.goto(`${OPS()}/${WS}/t/${sites.id}/r/${foreign.id}`);
      await expect(page.getByRole("alert").filter({ hasText: "This record does not exist or you cannot see it" })).toBeVisible();
      expect((await refusal(me.get(`/v1/tables/${sites.id}/rows/${foreign.id}`))).status).toBe(404);
      const foreignBefore = await rowOf(owner, sites.id, foreign.id);
      expect(
        (await refusal(me.patch(`/v1/tables/${sites.id}/rows/${foreign.id}`, { values: { address: "1 Elsewhere Road" }, expectedVersion: foreign.version }))).status,
        `${role}: a write to a site outside the person's region is refused (region_viewer 403, region_editor 404)`,
      ).toBe(FOREIGN_WRITE[role]);
      expect(await rowOf(owner, sites.id, foreign.id), "the refused write to the other region's site changed nothing").toEqual(foreignBefore);
      const own = mine.rows[0]!;
      const before = await rowOf(owner, sites.id, own.id);
      const denied = await refusal(me.patch(`/v1/tables/${sites.id}/rows/${own.id}`, { values: { address: "2 Elsewhere Road" }, expectedVersion: before.version }));
      expect(denied.status, `${denied.status} ${denied.code}`).toBe(403);
      expect(await rowOf(owner, sites.id, own.id), "the refused edit wrote nothing").toEqual(before);
      expect((await refusal(me.post(`/v1/tables/${sites.id}/rows`, { values: { name: "Zz Depot", region: mine_ } }))).status).toBe(403);
      expect((await owner.get<Page_>(`/v1/tables/${sites.id}/rows`, { limit: 1 })).total, "no site was added").toBe(all.total);
    });
  }
});
