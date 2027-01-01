import { expect, test, type Page } from '@playwright/test';
import type { ColumnDTO, CreateInvitationResultDTO, MemberDTO, ModuleDTO, RoleDTO, TableDTO, WorkspaceDTO } from '@wb/types';
import { PlatformHttpError, type PlatformClient } from '@wb/core/platform/client';
import { signIn, type SeedUser } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { emailFor } from '../../support/tenant';
import { cell } from '../../support/grid';
import { envUrl } from '../../support/urls';

// Platform e2e scenario G (coordinator plan e2e-builder-platform.md): roles and tenancy.
//  G1 owner / admin / member / viewer of one workspace see and may do what their role says in the builder; a refused
//     page says so and a refused API write leaves the stored data as it was.
//  G2 a view-only member's grid is read-only; an edit forced through a grid that was opened before the grant was
//     withdrawn is refused with a visible message and writes nothing.
//  G3 hub-scoped roles moved to access/hub-scope.e2e.ts (a fleet journey on the demo seed, CLEAN2-T15).
//  G4 Globex (zed) and the home workspace (alice) cannot see each other's data: UI not-found, API 404 for the other tenant's ids.
// Throwaway workspaces (G1, G2) cannot be deleted through the API; they are recognisable by the 'E2E roles ' prefix.
const BUILDER = () => envUrl('BUILDER_URL');
const OPS = () => envUrl('OPS_URL');
const HOME = WORKSPACE.slug;
const GLOBEX = { id: 'bbbbbbbb-0000-0000-0000-000000000001', slug: 'globex-test' };

interface Fx {
  slug: string;
  name: string;
  id: string;
  tableId: string;
  columns: Record<string, ColumnDTO>;
  rows: Record<string, string>;
}
const email = (u: SeedUser) => emailFor(u);

/** The status an API call is refused with (any other outcome fails the test). */
async function refusal(call: Promise<unknown>): Promise<PlatformHttpError> {
  const e = await call.then(() => null, (x: unknown) => x);
  expect(e, 'the call is refused').toBeInstanceOf(PlatformHttpError);
  return e as PlatformHttpError;
}
const rowOf = async (api: PlatformClient, tableId: string, rowId: string) =>
  (await api.get<{ row: { version: number; values: Record<string, unknown> } }>(`/v1/tables/${tableId}/rows/${rowId}`)).row;

/**
 * alice creates a workspace (owner); bob joins as admin, dave as a member holding the permission-less role `viewer`,
 * erin as a member holding `editor` (the builder permission manage_forms). Table `items` (name, city) with rows apple and
 * grape: `viewer` may view it, `editor` may view and edit it.
 */
async function makeWorkspace(): Promise<Fx> {
  const alice = await platformAs('alice');
  const name = `E2E roles ${uniqueKey('w', 24)}`;
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name });
  await alice.put(`/v1/workspaces/${ws.slug}/roles/viewer`, { name: 'Viewer', description: null, permissions: [] });
  await alice.put(`/v1/workspaces/${ws.slug}/roles/editor`, { name: 'Editor', description: null, permissions: ['manage_forms'] });
  const invite = async (user: SeedUser, role: 'admin' | 'member', roleKeys: string[]) => {
    const [r] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [email(user)], role, roleKeys, attributes: {} });
    await (await platformAs(user)).post(`/v1/invitations/${r!.link.split('/').pop()!}/accept`);
  };
  await invite('bob', 'admin', []);
  await invite('dave', 'member', ['viewer']);
  await invite('erin', 'member', ['editor']);

  const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${ws.slug}/modules`, { key: 'ops', name: 'Ops' });
  const created = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: 'items', name: 'Items' });
  for (const c of [{ key: 'name', label: 'Name', type: 'text' }, { key: 'city', label: 'City', type: 'text' }] as const) await alice.post(`/v1/tables/${created.id}/columns`, c);
  const table = await alice.get<TableDTO>(`/v1/tables/${created.id}`);
  await alice.patch(`/v1/tables/${created.id}`, { titleColumnId: table.columns.find((c) => c.key === 'name')!.id });
  const rows: Record<string, string> = {};
  for (const [n, city] of [['apple', 'Pune'], ['grape', 'Delhi']] as const) rows[n] = (await alice.post<{ id: string }>(`/v1/tables/${created.id}/rows`, { values: { name: n, city } })).id;
  await alice.put(`/v1/tables/${created.id}/access/viewer`, { actions: ['view'], scopes: {} });
  await alice.put(`/v1/tables/${created.id}/access/editor`, { actions: ['view', 'edit'], scopes: {} });
  return { slug: ws.slug, name, id: ws.id, tableId: created.id, columns: Object.fromEntries(table.columns.map((c) => [c.key, c])), rows };
}

const tableUrl = (fx: Fx) => `${OPS()}/${fx.slug}/t/${fx.tableId}`;
const nav = (page: Page) => page.getByRole('navigation', { name: 'Builder' }).getByRole('link');

test.describe('[builder-ui] platform G: roles and tenancy @full', () => {
  test('G1 owner, admin, member and viewer each get what their role allows; refusals say so and write nothing', async ({ page }) => {
    test.setTimeout(180_000);
    const fx = await makeWorkspace();
    const alice = await platformAs('alice');

    const fullNav: number[] = [];
    // owner and admin: every section, the roles page opens
    for (const user of ['alice', 'bob'] as const) {
      await page.context().clearCookies();
      await signIn(page, user, 'builder');
      await page.goto(`${BUILDER()}/w/${fx.slug}`);
      await expect(nav(page).filter({ hasText: /^Modules$/ }), `${user} sees Modules`).toHaveCount(1);
      await expect(nav(page).filter({ hasText: /^Settings$/ }), `${user} sees Settings`).toHaveCount(1);
      fullNav.push(await nav(page).count());
      await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible(); // the workspace root is Home
      await page.goto(`${BUILDER()}/w/${fx.slug}/settings/roles`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText("You can't open roles")).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Roles', exact: true }).first()).toBeVisible();
    }
    const members = await alice.get<MemberDTO[]>(`/v1/workspaces/${fx.slug}/members`);
    const byMail = (m: string) => members.find((x) => x.email === m)!;
    expect([byMail(email('alice')).role, byMail(email('bob')).role, byMail(email('dave')).role, byMail(email('erin')).role]).toEqual(['owner', 'admin', 'member', 'member']);

    // viewer (dave, no builder permission at all): the builder is refused with a message, the ops panel is offered
    await page.context().clearCookies();
    await signIn(page, 'dave', 'builder');
    await page.goto(`${BUILDER()}/w/${fx.slug}`);
    await expect(page.getByText(`You can't build in ${fx.name}`)).toBeVisible();
    await expect(page.getByRole('link', { name: /Open ops panel/ })).toBeVisible();
    await page.goto(`${BUILDER()}/w/${fx.slug}/settings/roles`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(`You can't build in ${fx.name}`)).toBeVisible();

    // member with one builder permission (erin: manage_forms): her sections are narrow, the roles page is refused in the UI
    await page.context().clearCookies();
    await signIn(page, 'erin', 'builder');
    await page.goto(`${BUILDER()}/w/${fx.slug}`);
    await expect(nav(page)).toContainText(['Workflows', 'Forms', 'Runs']);
    expect(fullNav[1], 'the admin sees what the owner sees').toBe(fullNav[0]);
    expect(await nav(page).count(), 'fewer sections than the owner').toBeLessThan(fullNav[0]!);
    await expect(nav(page).filter({ hasText: /^Modules$/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible(); // the workspace root is Home
    const rolesBefore = JSON.stringify(await alice.get<RoleDTO[]>(`/v1/workspaces/${fx.slug}/roles`));
    await page.goto(`${BUILDER()}/w/${fx.slug}/settings/roles`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText("You can't open roles")).toBeVisible();
    await expect(page.getByText('This needs the Manage roles permission')).toBeVisible();

    // the same writes through the API are refused by the server and nothing is stored
    const erin = await platformAs('erin');
    const dave = await platformAs('dave');
    const bob = await platformAs('bob');
    const e1 = await refusal(erin.put(`/v1/workspaces/${fx.slug}/roles/${uniqueKey('x', 41)}`, { name: 'Sneaky', description: null, permissions: ['manage_roles'] }));
    expect(e1.status).toBe(403);
    expect((await refusal(dave.put(`/v1/workspaces/${fx.slug}/roles/viewer`, { name: 'Viewer', description: null, permissions: ['manage_roles'] }))).status).toBe(403);
    expect((await refusal(erin.patch(`/v1/workspaces/${fx.slug}/members/${byMail(email('erin')).userId}`, { roleKeys: ['viewer'] }))).status).toBe(403);
    // an admin may not take the workspace from its owner
    const adminTry = await refusal(bob.patch(`/v1/workspaces/${fx.slug}/members/${byMail(email('alice')).userId}`, { roleKeys: ['viewer'] }));
    expect([adminTry.status, adminTry.code], 'an admin may not take the workspace from its owner').toEqual([403, 'owner_protected']);
    expect(adminTry.message.length, 'the refusal says why').toBeGreaterThan(8);
    expect(JSON.stringify(await alice.get<RoleDTO[]>(`/v1/workspaces/${fx.slug}/roles`)), 'stored roles unchanged').toBe(rolesBefore);
    const after = await alice.get<MemberDTO[]>(`/v1/workspaces/${fx.slug}/members`);
    expect(after.map((m) => [m.email, m.role, [...m.roleKeys].sort()]), 'stored members unchanged').toEqual(members.map((m) => [m.email, m.role, [...m.roleKeys].sort()]));
  });

  test('G2 a view-only member cannot edit; a write forced after the grant was withdrawn is refused with a message and writes nothing', async ({ page }) => {
    test.setTimeout(180_000);
    const fx = await makeWorkspace();
    const alice = await platformAs('alice');
    const apple = fx.rows.apple!;

    // viewer (dave): the grid shows the rows, every cell is read-only, there is no way to add a row
    await signIn(page, 'dave', 'ops');
    await page.goto(tableUrl(fx));
    await expect(cell(page, 'apple', 'name')).toBeVisible();
    await expect(cell(page, 'apple', 'city')).toHaveAttribute('aria-readonly', 'true');
    await cell(page, 'apple', 'city').dblclick();
    await expect(page.getByLabel('Edit cell')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /new row/i })).toHaveCount(0);
    const dave = await platformAs('dave');
    const v0 = await rowOf(alice, fx.tableId, apple);
    const refused = await refusal(dave.patch(`/v1/tables/${fx.tableId}/rows/${apple}`, { values: { city: 'Hacked' }, expectedVersion: v0.version }));
    expect(refused.status).toBe(403);
    expect(await rowOf(alice, fx.tableId, apple), 'the API refusal wrote nothing').toEqual(v0);
    const created = await refusal(dave.post(`/v1/tables/${fx.tableId}/rows`, { values: { name: 'intruder', city: 'X' } }));
    expect(created.status).toBe(403);
    expect((await alice.get<{ total: number }>(`/v1/tables/${fx.tableId}/rows`)).total, 'no row was added').toBe(2);

    // editor (erin) opens the grid while she may edit...
    await page.context().clearCookies();
    await signIn(page, 'erin', 'ops');
    await page.goto(tableUrl(fx));
    await expect(cell(page, 'apple', 'city')).not.toHaveAttribute('aria-readonly', 'true');
    // ...then alice withdraws the edit grant; the already-open grid still offers the editor
    await alice.put(`/v1/tables/${fx.tableId}/access/editor`, { actions: ['view'], scopes: {} });
    await cell(page, 'apple', 'city').dblclick();
    await page.getByLabel('Edit cell').fill('Chennai');
    await page.keyboard.press('Enter');
    // the server refuses: the user is told (a toast or an alert) and the cell goes back to the stored value
    const message = page.getByRole('status').or(page.getByRole('alert')).or(page.locator('[data-sonner-toast]')).filter({ hasText: /you cannot do that|permission|not allowed|forbidden/i });
    await expect(message.first()).toBeVisible({ timeout: 15_000 });
    // the cell is marked invalid with the refusal's text (whatever the wording, it must say something)
    await expect(cell(page, 'apple', 'city')).toHaveAttribute('data-error', /\S/);
    expect(await rowOf(alice, fx.tableId, apple), 'the refused edit wrote nothing').toEqual(v0);
    // a reload shows the withdrawn grant: now read-only
    await page.reload();
    await expect(cell(page, 'apple', 'city')).toHaveAttribute('aria-readonly', 'true');
  });

  test('G4 Globex and the home workspace cannot see each other', async ({ page }) => {
    test.setTimeout(120_000);
    const alice = await platformAs('alice');
    const zed = await platformAs('zed');
    const homeMods = await alice.get<ModuleDTO[]>(`/v1/workspaces/${HOME}/modules`);
    // any table of the home workspace that holds a row, and one of its text-like columns to write to
    let veh: { id: string } | undefined;
    let vehRow: { id: string; version: number; displayId: string; values: Record<string, unknown> } | undefined;
    for (const t of homeMods.flatMap((m) => m.tables ?? [])) {
      const page_ = await alice.get<{ rows: NonNullable<typeof vehRow>[] }>(`/v1/tables/${t.id}/rows`, { limit: 1 });
      if (page_.rows[0]) { veh = t; vehRow = page_.rows[0]; break; }
    }
    if (!veh || !vehRow) throw new Error('the home workspace has no table with a row');
    const writeKey = Object.keys(vehRow.values)[0]!;
    const globexMods = await zed.get<ModuleDTO[]>(`/v1/workspaces/${GLOBEX.id}/modules`);
    const tickets = globexMods.flatMap((m) => m.tables ?? []).find((t) => t.key === 'tickets')!;
    const ticket = (await zed.get<{ rows: { id: string; version: number; values: Record<string, unknown> }[]; total: number }>(`/v1/tables/${tickets.id}/rows`)).rows[0]!;

    // API: every id of the other tenant is a 404, whatever the verb
    for (const [who, api, calls] of [
      ['zed -> home', zed, [`/v1/workspaces/${HOME}/modules`, `/v1/workspaces/${HOME}/members`, `/v1/tables/${veh.id}`, `/v1/tables/${veh.id}/rows`, `/v1/tables/${veh.id}/rows/${vehRow.id}`]],
      ['alice -> globex', alice, [`/v1/workspaces/${GLOBEX.id}/modules`, `/v1/workspaces/${GLOBEX.id}/members`, `/v1/tables/${tickets.id}`, `/v1/tables/${tickets.id}/rows`, `/v1/tables/${tickets.id}/rows/${ticket.id}`]],
    ] as const) {
      for (const path of calls) {
        const status = (await refusal(api.get(path))).status;
        // the other tenant's objects are hidden entirely: 404, whether addressed by id or through the workspace slug/id
        expect(status, `${who} GET ${path}`).toBe(404);
      }
    }
    const ticketBefore = await rowOf(zed, tickets.id, ticket.id);
    const vehBefore = await rowOf(alice, veh.id, vehRow.id);
    const vehTotalBefore = (await alice.get<{ total: number }>(`/v1/tables/${veh.id}/rows`, { limit: 1 })).total;
    expect((await refusal(alice.patch(`/v1/tables/${tickets.id}/rows/${ticket.id}`, { values: { subject: 'cross-tenant' }, expectedVersion: ticketBefore.version }))).status).toBe(404);
    expect((await refusal(zed.patch(`/v1/tables/${veh.id}/rows/${vehRow.id}`, { values: { [writeKey]: vehRow.values[writeKey] }, expectedVersion: vehBefore.version }))).status).toBe(404);
    expect((await refusal(zed.post(`/v1/tables/${veh.id}/rows`, { values: { [writeKey]: uniqueKey('g4') } }))).status).toBe(404);
    expect((await alice.get<{ total: number }>(`/v1/tables/${veh.id}/rows`, { limit: 1 })).total, 'the cross-tenant POST added no home-workspace row').toBe(vehTotalBefore);
    expect(await rowOf(zed, tickets.id, ticket.id), 'the globex ticket is unchanged').toEqual(ticketBefore);
    expect(await rowOf(alice, veh.id, vehRow.id), 'the home-workspace row is unchanged').toEqual(vehBefore);
    // zed is not even a member of the home workspace, and alice is not one of globex
    expect((await zed.get<WorkspaceDTO[]>('/v1/workspaces')).map((w) => w.slug)).toEqual([GLOBEX.slug]);
    expect((await alice.get<WorkspaceDTO[]>('/v1/workspaces')).map((w) => w.slug)).not.toContain(GLOBEX.slug);

    // UI as zed: his own table lists only globex tickets; the home workspace's table, record and builder are not found / refused
    await signIn(page, 'zed', 'ops');
    await page.goto(`${OPS()}/${GLOBEX.slug}/t/${tickets.id}`);
    await expect(page.getByText(String(ticket.values.subject)).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(vehRow.displayId)).toHaveCount(0);
    for (const url of [`${OPS()}/${HOME}/t/${veh.id}`, `${OPS()}/${HOME}/t/${veh.id}/r/${vehRow.id}`]) {
      await page.goto(url);
      await expect(page.getByRole('heading', { name: 'Page not found' }), url).toBeVisible();
    }
    await page.goto(`${BUILDER()}/w/${HOME}`);
    await expect(page.getByRole('link', { name: /Workflows|Modules/ }), 'no home-workspace builder for zed').toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();

    // UI as alice: globex's table and record are not found
    await page.context().clearCookies();
    await signIn(page, 'alice', 'ops');
    for (const url of [`${OPS()}/${GLOBEX.slug}/t/${tickets.id}`, `${OPS()}/${GLOBEX.slug}/t/${tickets.id}/r/${ticket.id}`]) {
      await page.goto(url);
      await expect(page.getByRole('heading', { name: 'Page not found' }), url).toBeVisible();
    }
    await page.goto(`${BUILDER()}/w/${GLOBEX.slug}`);
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  });
});
