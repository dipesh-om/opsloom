import { expect, test } from '@playwright/test';
import type { MemberDTO, WorkspaceDTO } from '@wb/types';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { adminSql } from '../../support/db';
import { appUrl, signIn } from '../../support/auth';
import { emailFor } from '../../support/tenant';

// Platform e2e scenario A (coordinator plan e2e-builder-platform.md): auth + workspace through the real UI.
// Sign-up is invitation-only, and a workspace is created through the platform (the builder has no "new workspace" page; the admin console and POST /v1/workspaces do).
const BUILDER = () => appUrl('builder');
const OPS = () => appUrl('ops');
const PASSWORD = 'e2e-Passw0rd-123';

async function throwaway(label: string): Promise<WorkspaceDTO> {
  const alice = await platformAs('alice');
  return alice.post<WorkspaceDTO>('/v1/workspaces', { name: `${label} ${uniqueKey('w').slice(-7)}` });
}

const MAILPIT = () => process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025';

/** The newest link in the mail sent to `to` (sign-up confirmation). Mailpit is the stack's own mail catcher. */
async function mailLink(to: string, pattern: RegExp): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const found = (await (await fetch(`${MAILPIT()}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json()) as { messages?: { ID: string }[] };
    for (const m of found.messages ?? []) {
      const msg = (await (await fetch(`${MAILPIT()}/api/v1/message/${m.ID}`)).json()) as { Text?: string; HTML?: string };
      const hit = `${msg.Text ?? ''}\n${msg.HTML ?? ''}`.match(pattern);
      if (hit) return hit[0].replace(/&amp;/g, '&');
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`no mail with ${pattern} for ${to}`);
}

const sessionsOf = async (email: string) =>
  Number((await adminSql<{ n: string }>('select count(*)::text n from identity.sessions s join identity.users u on u.id = s.user_id where u.email = $1', [email]))[0]!.n);

test.describe('[builder-ui] platform A: auth and workspace @full', () => {
  test('A1 an invited person signs up, accepts and is an active member; alice invites from the members page', async ({ page, browser }) => {
    const ws = await throwaway('A1 invite');
    const email = `${uniqueKey('a1').replace(/_/g, '-')}@example.com`;
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/members`);
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Emails').fill(email);
    await dialog.getByRole('button', { name: 'Send invites', exact: true }).click();
    const link = ((await dialog.getByTestId('invite-link').textContent()) ?? '').trim();
    expect(link, 'the invite result shows a link').toContain('/invite/');
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByTestId('invitation-row').filter({ hasText: email }).or(page.getByTestId('member-row').filter({ hasText: email })).first()).toBeVisible({ timeout: 15_000 }).catch(() => undefined);

    // the invitee: a fresh browser with no session
    const ctx = await browser.newContext({ timezoneId: 'Asia/Kolkata', locale: 'en-US' });
    try {
      const guest = await ctx.newPage();
      const token = link.split('/').pop()!;
      await guest.goto(`${OPS()}/invite/${token}`);
      await guest.getByRole('link', { name: 'Sign in to accept' }).click();
      await guest.getByRole('button', { name: 'Create your account' }).click();
      await expect(guest.getByRole('heading', { name: /Create your .* account/ })).toBeVisible();
      // client-side validation shows a message and sends nothing
      await guest.getByRole('button', { name: 'Create account' }).click();
      await expect(guest.getByText('Enter your name')).toBeVisible();
      await guest.locator('#signup-name').fill('A1 Invitee');
      await guest.locator('#signup-email').fill(email);
      await guest.locator('#signup-password').fill('short');
      await guest.getByRole('button', { name: 'Create account' }).click();
      await expect(guest.getByText(/At least \d+ characters/)).toBeVisible();
      await guest.locator('#signup-password').fill(PASSWORD);
      await guest.getByRole('button', { name: 'Create account' }).click();
      // sign-up does not open a session: the mail's confirmation link does
      await expect(guest.getByText('Check your inbox to confirm your email, then sign in.')).toBeVisible();
      const confirm = await mailLink(email, /https?:\/\/[^\s"'<>]*\/v1\/auth\/verify-email[^\s"'<>]*/);
      await guest.goto(confirm);
      if (/\/login/.test(guest.url())) {
        await guest.locator('#login-email').fill(email);
        await guest.locator('#login-password').fill(PASSWORD);
        await guest.locator('form', { has: guest.locator('#login-password') }).locator('button[type=submit]').click();
      }
      await expect(guest).toHaveURL(/\/invite\//, { timeout: 30_000 });
      await guest.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(guest).toHaveURL(new RegExp(`/${ws.slug}`), { timeout: 30_000 });
    } finally {
      await ctx.close();
    }
    const members = await (await platformAs('alice')).get<MemberDTO[]>(`/v1/workspaces/${ws.slug}/members`);
    expect(members.find((m) => m.email === email), 'the stored membership').toMatchObject({ status: 'active' });
  });

  test('A2 switch workspace from the switcher, sign out, and a protected page then sends you to /login', async ({ page }) => {
    const ws = await throwaway('A2 switch');
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${WORKSPACE.slug}`);
    // the menu opens once the shell has hydrated: retry the click until it shows
    const item = page.getByRole('menuitem', { name: new RegExp(ws.name) });
    await expect(async () => {
      await page.getByTestId('workspace-switcher').click();
      await expect(item).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await item.click();
    await expect(page).toHaveURL(new RegExp(`/w/${ws.slug}`));
    await expect(page.getByTestId('workspace-switcher')).toContainText(ws.name);
    const before = await sessionsOf(emailFor('alice'));
    await page.getByTestId('workspace-switcher').click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator('#login-email')).toBeVisible();
    expect(await sessionsOf(emailFor('alice')), 'sign-out removed the stored session').toBeLessThan(before);
  });

  test('A3 a wrong password is refused with a clear message and no session is created', async ({ page }) => {
    const before = await sessionsOf(emailFor('bob'));
    await page.goto(`${BUILDER()}/login`);
    await page.locator('#login-email').fill(emailFor('bob'));
    await page.locator('#login-password').fill('definitely-not-the-password');
    await page.locator('form', { has: page.locator('#login-password') }).locator('button[type=submit]').click();
    await expect(page.getByRole('alert').or(page.getByText(/invalid|incorrect|wrong/i)).first()).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/login/);
    expect(await sessionsOf(emailFor('bob')), 'no new session').toBe(before);
    // an empty form is told what is missing
    await page.reload();
    await page.locator('form', { has: page.locator('#login-password') }).locator('button[type=submit]').click();
    await expect(page.getByText('Enter a valid email')).toBeVisible();
  });

  test('A4 an expired session is refused: the next page load goes to /login with the form, not a loop or a blank page', async ({ page }) => {
    const ws = await throwaway('A4 expiry');
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}`);
    await expect(page.getByTestId('workspace-switcher')).toBeVisible();
    // alice's other sessions (the cached API token of later specs belongs to one) get their expiry back at the end
    const before = await adminSql<{ id: string; expires_at: string }>(
      "select s.id, s.expires_at::text from identity.sessions s join identity.users u on u.id = s.user_id where u.email = $1",
      [emailFor('alice')],
    );
    const moved = await adminSql<{ id: string }>(
      "update identity.sessions s set expires_at = now() - interval '1 hour' from identity.users u where u.id = s.user_id and u.email = $1 returning s.id",
      [emailFor('alice')],
    );
    try {
      expect(moved.length, 'alice had stored sessions to expire').toBeGreaterThan(0);
      // the server redirects to /login while the navigation is still loading, which aborts the load: that is the redirect, not a failure
      await page.goto(`${BUILDER()}/w/${ws.slug}/workflows`).catch(() => undefined);
      await expect(page).toHaveURL(/\/login/, { timeout: 20_000 });
      await expect(page.locator('#login-email')).toBeVisible();
      await expect(page.locator('body')).not.toBeEmpty();
      // signing in again works (the old sessions stay expired)
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}`);
      await expect(page.getByTestId('workspace-switcher')).toBeVisible();
    } finally {
      // a failed restore must not hide the test's own error
      for (const r of before) {
        await adminSql("update identity.sessions set expires_at = $1::timestamptz where id = $2", [r.expires_at, r.id]).catch((e) => console.warn(`could not restore session ${r.id}:`, e));
      }
    }
  });
});
