import { expect, test, type Page } from '@playwright/test';
import { formatNumber } from '@wb/core/format';
import type { CreateInvitationResultDTO, InvitationDTO, MemberDTO, WorkspaceDTO, WorkspaceQuotasDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE as HOME_WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';
import { emailFor } from '../../support/tenant';

type Api = Awaited<ReturnType<typeof platformAs>>;
const PLATFORM = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
const BUILDER = () => envUrl('BUILDER_URL');
const TAKEN_SLUG = HOME_WORKSPACE.slug;

type Endpoint = [string, string];
const WORKSPACE: Endpoint[] = [
  ['/v1/workspaces', 'post'],
  ['/v1/workspaces/{ws}', 'get'],
  ['/v1/workspaces/{ws}', 'patch'],
  ['/v1/workspaces/{ws}/quotas', 'get'],
  ['/v1/workspaces/{ws}/roles', 'get'],
  ['/v1/workspaces/{ws}/attributes', 'get'],
  ['/v1/workspaces/{ws}/members', 'get'],
];
const INVITES: Endpoint[] = [
  ['/v1/workspaces/{ws}/invitations', 'get'],
  ['/v1/workspaces/{ws}/invitations', 'post'],
  ['/v1/workspaces/{ws}/invitations/{id}/revoke', 'post'],
  ['/v1/workspaces/{ws}/invitations/{id}/resend', 'post'],
];
const MEMBERS: Endpoint[] = [
  ['/v1/workspaces/{ws}/join', 'post'],
  ['/v1/workspaces/{ws}/members/{userId}/status', 'post'],
  ['/v1/workspaces/{ws}/transfer-ownership', 'post'],
];

/** Skips (before anything is created) when the server's OpenAPI document lacks an endpoint THIS test calls. */
async function requireStack(endpoints: Endpoint[]) {
  const res = await fetch(`${PLATFORM}/v1/openapi.json`);
  expect(res.ok, 'GET /v1/openapi.json').toBe(true);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
  const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
  const missing = endpoints.filter(([p, method]) => !have.get(norm(p))?.[method]);
  test.skip(missing.length > 0, `Task 21 waits on the WorkspaceModule: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
}

/** A throwaway workspace owned by alice (workspaces cannot be deleted through /v1; each run makes its own). */
async function throwaway(api: Api, label: string): Promise<WorkspaceDTO> {
  return api.post<WorkspaceDTO>('/v1/workspaces', { name: `${label} ${uniqueKey('w').slice(-7)}` });
}

const openSettings = (page: Page, slug: string, sub: string) => page.goto(`${BUILDER()}/w/${slug}/settings/${sub}`);

test.describe('[builder-ui] settings: workspace and members @full', () => {
  test('workspace name, slug, domains, default roles and loop depth save; quotas are shown read-only', async ({ page }) => {
    await requireStack(WORKSPACE);
    const alice = await platformAs('alice');
    const ws = await throwaway(alice, 'Settings ws');
    const roleKey = uniqueKey('r', 41);
    await alice.put(`/v1/workspaces/${ws.id}/roles/${roleKey}`, { name: 'Form editors', description: '', permissions: ['manage_forms'] });
    await signIn(page, 'alice', 'builder');
    await openSettings(page, ws.slug, 'workspace');

    const quotas = await alice.get<WorkspaceQuotasDTO>(`/v1/workspaces/${ws.id}/quotas`);
    await expect(page.getByTestId('quota-rowsPerDay')).toHaveText(formatNumber(quotas.rowsPerDay));
    // Read-only: the quota figures are text, not inputs.
    await expect(page.getByTestId('quotas').locator('input')).toHaveCount(0);

    // A slug that is taken is refused next to the field and nothing is saved.
    await page.getByLabel('Address (slug)').fill(TAKEN_SLUG);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('That address is already taken')).toBeVisible();
    expect((await alice.get<WorkspaceDTO>(`/v1/workspaces/${ws.id}`)).slug).toBe(ws.slug);

    const slug = uniqueKey('ws').replace(/_/g, '-').slice(0, 40);
    await page.getByLabel('Name', { exact: true }).fill('Renamed by e2e');
    await page.getByLabel('Address (slug)').fill(slug);
    await page.getByLabel('Allowed email domains').fill('example.com, example.org');
    await page.getByLabel('Max invoke depth').fill('7');
    await page.locator('#ws-default-roles').click();
    await page.getByRole('option', { name: 'Form editors' }).click();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/w/${slug}/settings/workspace`));

    const saved = await alice.get<WorkspaceDTO>(`/v1/workspaces/${ws.id}`);
    expect(saved).toMatchObject({ name: 'Renamed by e2e', slug, allowedEmailDomains: ['example.com', 'example.org'], defaultRoleKeys: [roleKey], maxInvokeDepth: 7 });
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Renamed by e2e');
    await expect(page.getByTestId('workspace-unsaved')).toHaveCount(0);
  });

  test('invite shows each link and whether the email was sent; revoke and resend update the list', async ({ page }) => {
    await requireStack([...WORKSPACE, ...INVITES]);
    const alice = await platformAs('alice');
    const ws = await throwaway(alice, 'Invite ws');
    const email = `${uniqueKey('inv')}@example.com`.replace(/_/g, '');
    await signIn(page, 'alice', 'builder');
    await openSettings(page, ws.slug, 'members');

    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Emails').fill(email);
    await dialog.getByRole('button', { name: 'Send invites', exact: true }).click();
    const result = dialog.getByTestId('invite-result');
    await expect(result).toHaveCount(1);
    await expect(result).toContainText(email);
    await expect(dialog.getByTestId('invite-status')).toHaveText(/Email (sent|not sent)/);
    const link = (await dialog.getByTestId('invite-link').textContent()) ?? '';
    expect(link.length).toBeGreaterThan(10);
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();

    // The link is a credential: gone from the page, the URL and browser storage once the dialog closes.
    const leaks = async (needle: string) => {
      const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
      return stored.includes(needle) || page.url().includes(needle) || (await page.locator('body').innerText()).includes(needle);
    };
    expect(await leaks(link)).toBe(false);

    await openSettings(page, ws.slug, 'invitations');
    const row = page.getByTestId('invitation-row').filter({ hasText: email });
    await expect(row.getByTestId('invitation-state')).toHaveText('pending');
    const list = await alice.get<InvitationDTO[]>(`/v1/workspaces/${ws.id}/invitations`);
    expect(list.filter((i) => i.email === email)).toHaveLength(1);

    // Resend: a new link is shown once, with the email status.
    await row.getByRole('button', { name: `Resend to ${email}` }).click();
    const again = page.getByRole('dialog');
    await expect(again.getByTestId('invite-status')).toHaveText(/Email (sent|not sent)/);
    const link2 = (await again.getByTestId('invite-link').textContent()) ?? '';
    expect(link2.length).toBeGreaterThan(10);
    await again.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await leaks(link2)).toBe(false);

    // Revoke asks first; the row leaves the pending list and shows under revoked.
    await row.getByRole('button', { name: `Revoke for ${email}` }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(page.getByTestId('invitation-row').filter({ hasText: email })).toHaveCount(0);
    await page.getByRole('radio', { name: /^revoked/i }).click();
    await expect(page.getByTestId('invitation-row').filter({ hasText: email }).getByTestId('invitation-state')).toHaveText('revoked');
  });

  test('suspend and reactivate a member; transfer ownership in a throwaway workspace', async ({ page }) => {
    await requireStack([...WORKSPACE, ...MEMBERS]);
    const alice = await platformAs('alice');
    const bob = await platformAs('bob');
    const ws = await throwaway(alice, 'Members ws');
    await alice.patch(`/v1/workspaces/${ws.id}`, { allowedEmailDomains: [emailFor('bob').split('@')[1]] });
    await bob.post(`/v1/workspaces/${ws.id}/join`);
    await signIn(page, 'alice', 'builder');
    await openSettings(page, ws.slug, 'members');

    const row = page.getByTestId('member-row').filter({ hasText: emailFor('bob') });
    // The owner's own row has no actions at all.
    await expect(page.getByTestId('member-row').filter({ hasText: emailFor('alice') }).getByRole('button')).toHaveCount(0);

    await row.getByRole('button', { name: /^Actions for/ }).click();
    await page.getByRole('menuitem', { name: 'Suspend' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Suspend', exact: true }).click();
    await expect(row.getByTestId('member-status')).toContainText('Suspended');
    // A suspended member cannot be made the owner.
    await row.getByRole('button', { name: /^Actions for/ }).click();
    await expect(page.getByRole('menuitem', { name: 'Transfer ownership' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Reactivate' }).click();
    await expect(row.getByTestId('member-status')).toContainText('Active');

    await row.getByRole('button', { name: /^Actions for/ }).click();
    await page.getByRole('menuitem', { name: 'Transfer ownership' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Transfer ownership', exact: true }).click();
    await expect.poll(async () => (await alice.get<MemberDTO[]>(`/v1/workspaces/${ws.id}/members`)).find((m) => m.email === emailFor('bob'))?.role).toBe('owner');
    const members = await alice.get<MemberDTO[]>(`/v1/workspaces/${ws.id}/members`);
    expect(members.find((m) => m.email === emailFor('alice'))?.role).toBe('admin');
    // Alice is an admin now: the transfer action is gone from her view of bob's row (the owner is protected).
    await page.reload();
    await expect(page.getByTestId('member-row').filter({ hasText: emailFor('bob') }).getByRole('button')).toHaveCount(0);
  });
});
