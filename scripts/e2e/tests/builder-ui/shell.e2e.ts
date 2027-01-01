import { expect, test } from '@playwright/test';
import type { MemberDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { emailFor } from '../../support/tenant';

// The sidebar's section links sit in the `Builder` navigation landmark; the page header's breadcrumb is another
// navigation landmark (with a link to the workspace), so the locator names the landmark.
test.describe('[builder-ui] builder shell @full', () => {
  // Carol's seeded role has no permission, so canUseBuilder refuses her the builder altogether (see 03-interface-resolutions.md,
  // "Track F notes"). The member with one non-gating permission is made in a throwaway workspace: bob, who joins it and gets a
  // role holding only export_data, which gates no section, so the nav is the two ungated ones.
  test('a member with one non-gating permission sees Workflows and Runs only', async ({ page }) => {
    const alice = await platformAs('alice');
    const bob = await platformAs('bob');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Shell ws ${uniqueKey('w').slice(-7)}` });
    await alice.patch(`/v1/workspaces/${ws.id}`, { allowedEmailDomains: [emailFor('bob').split('@')[1]] });
    await bob.post(`/v1/workspaces/${ws.id}/join`);
    const role = uniqueKey('e2e_shell', 41);
    await alice.put(`/v1/workspaces/${ws.id}/roles/${role}`, { name: role, description: null, permissions: ['export_data'] });
    const members = await alice.get<MemberDTO[]>(`/v1/workspaces/${ws.id}/members`);
    const member = members.find((m) => m.email === emailFor('bob'));
    expect(member, 'bob joined the throwaway workspace').toBeTruthy();
    await alice.patch(`/v1/workspaces/${ws.id}/members/${member!.userId}`, { roleKeys: [role] });
    await signIn(page, 'bob', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}`);
    await expect(page.getByRole('navigation', { name: 'Builder' }).getByRole('link')).toHaveText(['Home', 'Workflows', 'Runs']);
  });

  test('alice sees every section', async ({ page }) => {
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WORKSPACE.slug}`);
    await expect(page.getByRole('navigation', { name: 'Builder' }).getByRole('link')).toHaveText([
      'Home',
      'Modules',
      'Workflows',
      'Forms',
      'Functions',
      'Rules',
      'Reports',
      'API connectors',
      'Data sources',
      'Runs',
      'Events',
      'Settings',
    ]);
  });
});
