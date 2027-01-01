import { expect, test } from '@playwright/test';
import { PlatformHttpError, type InvitationDTO, type MemberDTO, type ModuleDTO } from '@wb/types';
import { appUrl } from '../../support/auth';
import { adminSql, closeAdminSql } from '../../support/db';
import { inviteAndAccept, inviteViaMail, type Invitee } from '../../support/invitee';
import { sampleUser, SAMPLE_OPS_TENANT } from '../../support/sample-ops';

// A region-scoped invite on the Sample Ops workspace: `sites` is row-scoped by region for the technician role
// (examples/sample-ops/tables/sites/access.yaml: view where row.region = actor.attributes.region), so an invited
// technician with region=north sees only north sites.
const TENANT = SAMPLE_OPS_TENANT;

type RowsPage = { rows: { id: string; displayId: string; values: Record<string, unknown> }[]; nextCursor: string | null; total: number };

/** Every row of a table as seen by `api`, following the cursor. */
async function allRows(api: Invitee['api'], tableId: string): Promise<RowsPage['rows']> {
  const out: RowsPage['rows'] = [];
  let cursor: string | null = null;
  do {
    const page: RowsPage = await api.get<RowsPage>(`/v1/tables/${tableId}/rows`, { limit: 100, ...(cursor ? { after: cursor } : {}) });
    out.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

async function sitesTableId(): Promise<string> {
  const owner = await sampleUser('owner');
  const mods = await owner.get<ModuleDTO[]>(`/v1/workspaces/${TENANT.slug}/modules`);
  const t = mods.flatMap((m) => m.tables ?? []).find((x: { key: string }) => x.key === 'sites');
  if (!t) throw new Error('the Sample Ops sites table is missing');
  return t.id;
}

/** Removes a member this spec created, so the shared workspace is left as found (DELETE as the workspace owner). */
async function removeMemberByEmail(email: string): Promise<void> {
  const owner = await sampleUser('owner');
  const userId = (await owner.get<MemberDTO[]>(`/v1/workspaces/${TENANT.slug}/members`).catch(() => [] as MemberDTO[])).find((m) => m.email === email)?.userId;
  if (!userId) return;
  await owner.del(`/v1/workspaces/${TENANT.slug}/members/${userId}`).catch((e: unknown) => console.warn('e2e cleanup (remove member):', (e as Error).message));
}

async function inviteOpts() {
  const owner = await sampleUser('owner');
  return { tenant: TENANT, inviterApi: owner, adminApi: owner, roleKeys: ['technician'], attributes: { region: 'north' } };
}

const region = (r: { values: Record<string, unknown> }) => r.values.region;

test.afterAll(closeAdminSql);

test.describe('[tenancy] invitations and suspension @core', () => {
  // The Sample Ops people exist only in the Sample Ops world: the core workspace has none.

  test('the owner invites a north technician → magic link from Mailpit → accept → lands in Sample Ops and sees only north sites', async ({ browser }) => {
    const owner = await sampleUser('owner');
    const inv = await inviteViaMail(browser, { ...(await inviteOpts()), prefix: 'tech' });
    try {
      expect(inv.emailSent, 'the invitation email was sent through Mailpit').toBe(true);
      // Before accepting: pending for exactly this fresh address, carrying the role and region attribute.
      const pending = (await owner.get<InvitationDTO[]>(`/v1/workspaces/${TENANT.slug}/invitations`)).filter((i) => i.email === inv.email);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ state: 'pending', role: 'member', roleKeys: ['technician'], attributes: { region: 'north' } });
      // Signed in through the link but not yet a member: the workspace is a 404 for them.
      const before = await inv.page.goto(`${appUrl('ops')}/${TENANT.slug}`);
      expect(before?.status()).toBe(404);

      await inv.api.post(`/v1/invitations/${inv.token}/accept`);

      const members = await owner.get<MemberDTO[]>(`/v1/workspaces/${TENANT.slug}/members`);
      const me = members.find((m) => m.email === inv.email);
      expect(me).toMatchObject({ status: 'active', role: 'member', roleKeys: ['technician'], attributes: { region: 'north' } });
      const after = (await owner.get<InvitationDTO[]>(`/v1/workspaces/${TENANT.slug}/invitations`)).find((i) => i.email === inv.email);
      expect(after?.state).toBe('accepted');

      // Lands in the workspace shell in the ops app.
      await inv.page.goto(appUrl('ops'));
      await expect(inv.page).toHaveURL(new RegExp(`/${TENANT.slug}`));
      await expect(inv.page.getByText(TENANT.name).first()).toBeVisible();

      // The platform shows the new member only north sites, exactly the north sites that exist.
      const tableId = await sitesTableId();
      const mine = await allRows(inv.api, tableId);
      const everyone = await allRows(owner, tableId);
      const north = everyone.filter((r) => region(r) === 'north');
      expect(north.length).toBeGreaterThan(0);
      expect(everyone.length).toBeGreaterThan(north.length);
      expect(mine.map(region)).toEqual(mine.map(() => 'north'));
      expect(mine.map((r) => r.id).sort()).toEqual(north.map((r) => r.id).sort());

      // And so does the ops grid: the row count matches and no other region shows.
      await inv.page.goto(`${appUrl('ops')}/${TENANT.slug}/t/${tableId}`);
      await expect(inv.page.getByRole('grid', { name: /^Sites: / })).toBeVisible();
      await expect(inv.page.getByRole('grid', { name: /^Sites: / })).toHaveAttribute('aria-rowcount', String(north.length + 1));
      const regions = await inv.page.locator('[role=row][data-row-id] [data-column="region"]').allInnerTexts();
      expect(regions.length).toBeGreaterThan(0);
      for (const r of regions) expect(r.toLowerCase()).toContain('north');
      expect(regions.join('|').toLowerCase()).not.toMatch(/south|east|west/);
    } finally {
      await inv.context.close();
      await removeMemberByEmail(inv.email);
    }
  });

  test('a suspended member loses access on the next request', async ({ browser }) => {
    // The member under test is created here (fresh address); no shared seed person is ever suspended.
    const member = await inviteAndAccept(browser, { ...(await inviteOpts()), prefix: 'susp' });
    try {
      const owner = await sampleUser('owner');
      const tableId = await sitesTableId();
      // Access works before suspension, in the API and in the ops grid.
      expect((await member.api.get<RowsPage>(`/v1/tables/${tableId}/rows`, { limit: 1 })).total).toBeGreaterThan(0);
      await member.page.goto(`${appUrl('ops')}/${TENANT.slug}/t/${tableId}`);
      await expect(member.page.getByRole('grid', { name: /^Sites: / })).toBeVisible();

      const set = await owner.post<MemberDTO>(`/v1/workspaces/${TENANT.slug}/members/${member.userId}/status`, { status: 'suspended' });
      expect(set.status).toBe('suspended');

      // The very next API request with the same (still valid) token is refused: the tenant guard answers 403 `suspended`.
      const denied = await member.api.get(`/v1/tables/${tableId}/rows`, { limit: 1 }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(denied, 'a suspended member must be refused').toBeInstanceOf(PlatformHttpError);
      expect((denied as PlatformHttpError).status).toBe(403);
      expect((denied as PlatformHttpError).code).toBe('suspended');

      // The next page load in the ops app shows no workspace data either. The layout's `/me` call is refused with 403, which
      // loadWorkspaceContext maps only for 401/404 (packages/core/src/server/workspace.ts), so the error propagates: Next answers 500.
      const res = await member.page.goto(`${appUrl('ops')}/${TENANT.slug}/t/${tableId}`);
      expect(res?.status()).toBe(500);
      await expect(member.page.getByRole('grid')).toHaveCount(0);
      await expect(member.page.locator('body')).not.toContainText(/north/i);

      // The audit trail recorded who/what (member.status from active to suspended).
      const audit = await adminSql<{ n: string }>(
        `select count(*)::text as n from public.audit_log where workspace_id = $1 and action = 'member.status' and target_id = $2 and data->>'from' = 'active' and data->>'to' = 'suspended'`,
        [TENANT.id, member.userId],
      );
      expect(Number(audit[0]!.n)).toBe(1);

      // Reactivation restores access (the member row is ours, so this leaves nothing behind).
      await owner.post(`/v1/workspaces/${TENANT.slug}/members/${member.userId}/status`, { status: 'active' });
      expect((await member.api.get<RowsPage>(`/v1/tables/${tableId}/rows`, { limit: 1 })).total).toBeGreaterThan(0);
    } finally {
      await member.context.close();
      await removeMemberByEmail(member.email);
    }
  });
});
