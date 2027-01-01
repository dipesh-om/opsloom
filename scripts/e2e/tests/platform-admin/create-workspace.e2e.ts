import fs from 'node:fs';
import path from 'node:path';
import { createOTP } from '@better-auth/utils/otp';
import { expect, test, type Page } from '@playwright/test';
import { adminSql } from '../../support/db';
import { platformUrl } from '../../support/api';
import { SEED_PASSWORD, signIn } from '../../support/auth';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

// LIM-CREATE-WS: the create-workspace screen is for platform staff with manage_platform_workspaces AND a second factor.
// A password sign-in in the e2e stack is aal1, so no staff member reaches the form here: the gate is what is checked
// (quinn = platform_admin, vera = platform_viewer). The three calls behind the form are covered in lib/create-workspace.test.ts.
test.describe('[platform-admin] create workspace gate @full', () => {
  test('quinn (platform_admin, no second factor) gets the "needs a second factor" page and no form', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    await page.goto('/workspaces/new');
    await expect(page.getByText("You can't create workspaces", { exact: true })).toBeVisible();
    await expect(page.getByText(/second factor/i)).toBeVisible();
    await expect(page.getByLabel('Owner\'s email')).toHaveCount(0);
  });

  test('vera (platform_viewer) sees no New workspace button and the permission page on the URL', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto('/workspaces');
    await expect(page.getByRole('heading', { name: 'Workspaces' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'New workspace' })).toHaveCount(0);
    await page.goto('/workspaces/new');
    await expect(page.getByText(/manage platform workspaces permission/i)).toBeVisible();
    await expect(page.getByLabel('Owner\'s email')).toHaveCount(0);
  });
});

// A real second factor: quinn enrols an authenticator through the API (as sign-in-2fa.e2e.ts does), signs in with a code
// (aal2) and creates a workspace through the form. Nothing about the gate is bypassed; the factor is removed afterwards.
const QUINN = 'quinn@example.com';
const QUINN_ID = '18181818-1818-1818-1818-181818181818';
const b32 = (s: string): string => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const c of s.replace(/=+$/, '')) {
    val = (val << 5) | A.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out).toString('utf8');
};
const post = (p: string, body: unknown, cookie = ''): Promise<Response> =>
  fetch(`${platformUrl()}/v1/auth${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: envUrl('ADMIN_URL'), ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
const cookieOf = (r: Response): string => (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ') + ';';

async function cleanQuinn(): Promise<void> {
  await adminSql('delete from identity.rate_limits');
  await adminSql('delete from identity.two_factor_used_codes where user_id = $1', [QUINN_ID]);
  await adminSql('delete from identity.two_factors where user_id = $1', [QUINN_ID]);
  await adminSql('update identity.users set two_factor_enabled = false where id = $1', [QUINN_ID]);
  await adminSql('delete from identity.sessions where user_id = $1', [QUINN_ID]);
}

async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(' | ')}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.describe('[platform-admin] create workspace with a second factor @full', () => {
  test.afterEach(cleanQuinn);

  for (const width of [1440, 1024, 375]) {
    test(`quinn (aal2) fills the form and creates a workspace @${width}`, async ({ page }) => {
      test.setTimeout(150_000);
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await cleanQuinn();
      const si = await post('/sign-in/email', { email: QUINN, password: SEED_PASSWORD });
      expect(si.status).toBe(200);
      const cookie = cookieOf(si);
      const enable = await post('/two-factor/enable', { password: SEED_PASSWORD }, cookie);
      expect(enable.status).toBe(200);
      const { totpURI } = (await enable.json()) as { totpURI: string };
      const secret = b32(new URL(totpURI).searchParams.get('secret')!);
      const hotp = (n: number) => createOTP(secret).hotp(Math.floor(Date.now() / 30_000) + n);
      expect((await post('/two-factor/verify-totp', { code: await hotp(-1) }, cookie)).status).toBe(200);

      await adminSql('delete from identity.rate_limits');
      await page.context().clearCookies();
      await page.goto('/login');
      await page.locator('#login-email').fill(QUINN);
      await page.locator('#login-password').fill(SEED_PASSWORD);
      await page.locator('form button[type=submit]').click();
      await page.getByLabel('Authenticator code').fill(await hotp(0));
      await page.getByRole('button', { name: 'Verify and sign in' }).click();
      await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });

      await page.goto('/workspaces/new');
      await expect(page.getByLabel('Owner\'s email')).toBeVisible();
      await axeAndShot(page, 'create-workspace-form', width);

      const stamp = Date.now().toString(36);
      await page.getByLabel('Name').fill(`Fictional Foods ${stamp}`);
      await page.getByLabel('Slug').fill(`fictional-foods-${stamp}`);
      await page.getByLabel('Owner\'s email').fill(`owner@fictional-foods-${stamp}.example`);
      await page.getByRole('button', { name: /create workspace/i }).click();
      const result = page.getByTestId('create-workspace-result');
      await expect(result).toBeVisible({ timeout: 30_000 });
      await expect(result).toContainText(`fictional-foods-${stamp}`);
      await axeAndShot(page, 'create-workspace-result', width);
    });
  }
});
