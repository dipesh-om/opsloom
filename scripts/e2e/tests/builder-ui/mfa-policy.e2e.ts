import { expect, test } from '@playwright/test';
import type { WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { emailFor, userIdFor } from '../../support/tenant';
import { adminSql } from '../../support/db';
import { axeAndShot } from '../../support/axe-shot';
import { envUrl } from '../../support/urls';

// SP1-01: Settings > Workspace > Second factor, and the Two-step column on Members. alice owns a throwaway workspace
// ('E2E mfa ' prefix; workspaces cannot be deleted through the API). She has no second factor and a session without a code,
// so the server refuses a widening of the policy and the page must say why in plain words; the counts come from the API.
const BUILDER = () => envUrl('BUILDER_URL');

const made: string[] = [];
async function makeWorkspace(): Promise<WorkspaceDTO> {
  const alice = await platformAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `E2E mfa ${uniqueKey('w', 24)}` });
  made.push(ws.id);
  return ws;
}

// The policy as an operator stored it, covering one plain member (carol, no second factor). The owner is not covered: a covered
// owner without a code cannot open the workspace at all (the server asks for a second factor first).
const DAVE = userIdFor('dave');
const CAROL = userIdFor('carol');
async function coverCarol(ws: WorkspaceDTO, daveEnrolled = false): Promise<void> {
  if (daveEnrolled) {
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role, role_keys) values ($1, $2, 'member', '{}')`, [ws.id, DAVE]);
    await adminSql('update identity.users set two_factor_enabled = true where id = $1', [DAVE]); // restored by the caller
  }
  await adminSql(`insert into public.workspace_members (workspace_id, user_id, role, role_keys) values ($1, $2, 'member', '{}')`, [ws.id, CAROL]);
  await adminSql(`update public.workspaces set settings = jsonb_set(settings, '{mfaRequiredRoles}', '["member"]'::jsonb) where id = $1`, [ws.id]);
}

test.describe('[builder-ui] second-factor policy (SP1-01) @full', () => {
  // The workspaces stay (they cannot be deleted), but carol and dave must not: a member of two workspaces is shown the
  // workspace picker instead of the one workspace the later shell specs expect.
  test.afterEach(async () => {
    const ids = made.splice(0);
    if (ids.length) await adminSql('delete from public.workspace_members where workspace_id = any($1::uuid[]) and user_id = any($2::uuid[])', [ids, [CAROL, DAVE]]);
  });

  test('a session without a code cannot widen the policy and is told what to do; the counts and the member column show who enrolled', async ({ page }) => {
    test.setTimeout(120_000);
    const ws = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/workspace`);
    const section = page.getByTestId('mfa-policy');
    await expect(section).toBeVisible();
    await expect(page.getByTestId('mfa-policy-summary')).toHaveCount(0); // no role required yet
    await section.getByRole('combobox').click();
    await page.getByRole('option', { name: 'Admin' }).click();
    await page.keyboard.press('Escape');
    await section.getByRole('button', { name: 'Save policy' }).click();
    await expect(section.getByRole('alert')).toContainText('Turn on a second factor in Account security first');

    await coverCarol(ws, true);
    try {
      await page.reload();
      await expect(page.getByTestId('mfa-policy-summary')).toHaveText('1 of 2 members enrolled; 1 still to enrol');
      await page.goto(`${BUILDER()}/w/${ws.slug}/settings/members`);
      await expect(page.getByTestId('member-row').filter({ hasText: emailFor('dave') }).getByTestId('member-two-step')).toHaveText('On');
    } finally {
      await adminSql('update identity.users set two_factor_enabled = false where id = $1', [DAVE]);
    }

    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/members`);
    await expect(page.getByRole('columnheader', { name: 'Two-step' })).toBeVisible();
    await expect(page.getByTestId('member-row').filter({ hasText: emailFor('carol') }).getByTestId('member-two-step')).toHaveText('Off');
    // nothing about a factor itself reaches the page
    await expect(page.locator('main')).not.toContainText(/secret|totp|backup/i);
  });

  for (const width of [375, 1024, 1440]) {
    test(`the policy section and the member column at ${width}px: axe and screenshots`, async ({ page }) => {
      test.setTimeout(120_000);
      const ws = await makeWorkspace();
      await coverCarol(ws);
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${BUILDER()}/w/${ws.slug}/settings/workspace`);
      await expect(page.getByTestId('mfa-policy-summary')).toBeVisible();
      await axeAndShot(page, 'sp1-01-mfa-policy', width);
      // the app scrolls inside <main>, so the full-page shot stops short of this section: shoot the section itself
      if (process.env.WB_SHOTS_DIR) await page.getByTestId('mfa-policy').screenshot({ path: `${process.env.WB_SHOTS_DIR}/sp1-01-mfa-policy-section-${width}.png` });
      await page.goto(`${BUILDER()}/w/${ws.slug}/settings/members`);
      await expect(page.getByTestId('member-two-step').first()).toBeVisible();
      await axeAndShot(page, 'sp1-01-mfa-members', width);
    });
  }
});
