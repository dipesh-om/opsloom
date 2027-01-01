import { expect, test } from '@playwright/test';
import type { CreateInvitationResultDTO, MemberDTO } from '@wb/types';
import { apiAs, WORKSPACE } from '../../support/api';
import { appUrl, signIn } from '../../support/auth';
import { emailFor } from '../../support/tenant';

// The ops /invite/<token> page: preview, sign-in hand-off, accept, and the dead-invite states. zed (Globex owner, not a
// member of the workspace) is the invitee; bob (admin) invites, since the core city manager has no invite_members: password sign-in, so no mail round trip.
// read when a test runs: zed has no T1 stand-in, and a throw at import would stop the whole T1 run
const zed = (): string => emailFor('zed');

async function invite(): Promise<{ id: string; token: string }> {
  const bob = await apiAs('bob');
  const [r] = await bob.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${WORKSPACE.slug}/invitations`, {
    emails: [zed()],
    role: 'member',
    roleKeys: ['onboarding_agent'],
    attributes: {},
  });
  return { id: r!.invitation.id, token: r!.link.split('/').pop()! };
}

async function leaveWorkspace(): Promise<void> {
  const bob = await apiAs('bob');
  const m = (await bob.get<MemberDTO[]>(`/v1/workspaces/${WORKSPACE.slug}/members`)).find((x) => x.email === zed());
  if (m) await bob.del(`/v1/workspaces/${WORKSPACE.slug}/members/${m.userId}`).catch((e: unknown) => console.warn('e2e cleanup (remove member):', (e as Error).message));
}

test.afterEach(leaveWorkspace);

test.describe('[tenancy] ops invitation page @full', () => {
  test('a signed-in invitee sees the workspace and role, accepts, and lands in the workspace', async ({ page }) => {
    const { token } = await invite();
    await signIn(page, 'zed', 'ops');
    await page.goto(`${appUrl('ops')}/invite/${token}`);
    await expect(page.getByRole('heading', { name: /^Join / })).toBeVisible();
    await expect(page.getByText(zed())).toBeVisible();
    await page.getByRole('button', { name: 'Accept invitation' }).click();
    await expect(page).toHaveURL(new RegExp(`/${WORKSPACE.slug}`));
    const members = await (await apiAs('bob')).get<MemberDTO[]>(`/v1/workspaces/${WORKSPACE.slug}/members`);
    expect(members.find((m) => m.email === zed())).toMatchObject({ status: 'active' });
  });

  test('signed out, the page offers sign-in that comes back to the invite; another account is told which address it is for', async ({ page }) => {
    const { token } = await invite();
    await page.goto(`${appUrl('ops')}/invite/${token}`);
    await expect(page.getByRole('link', { name: 'Sign in to accept' })).toHaveAttribute('href', `/login?next=${encodeURIComponent(`/invite/${token}`)}`);
    await signIn(page, 'alice', 'ops');
    await page.goto(`${appUrl('ops')}/invite/${token}`);
    await expect(page.getByText(`but this invitation is for ${zed()}`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);
  });

  test('a revoked invitation and an unknown link show a clear message and no Accept button', async ({ page }) => {
    const { id, token } = await invite();
    await (await apiAs('bob')).post(`/v1/workspaces/${WORKSPACE.slug}/invitations/${id}/revoke`);
    await signIn(page, 'zed', 'ops');
    await page.goto(`${appUrl('ops')}/invite/${token}`);
    await expect(page.getByRole('status')).toContainText('was revoked');
    await expect(page.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);
    await page.goto(`${appUrl('ops')}/invite/${'0'.repeat(64)}`);
    await expect(page.getByRole('status')).toContainText('not valid');
  });
});
