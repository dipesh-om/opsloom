import fs from 'node:fs';
import path from 'node:path';
import { createOTP } from '@better-auth/utils/otp';
import { expect, test, type Page } from '@playwright/test';
import { adminSql } from '../../support/db';
import { platformUrl } from '../../support/api';
import { SEED_PASSWORD } from '../../support/auth';
import { emailFor, userIdFor } from '../../support/tenant';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

// SP1-01 PR 1: the second step of a password sign-in for an account with an authenticator, and the one-use message.
// mohan is used by no other spec; the factor is switched off again (rows removed, as the server spec does) even when a step fails.
const EMAIL = emailFor('mohan');
const USER_ID = userIdFor('mohan');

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
const codeNow = (secret: string): Promise<string> => createOTP(secret).hotp(Math.floor(Date.now() / 30_000));

async function post(p: string, body: unknown, cookie = ''): Promise<Response> {
  return fetch(`${platformUrl()}/v1/auth${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: envUrl('OPS_URL'), ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}
const cookieOf = (r: Response): string => (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ') + ';';

async function clean(): Promise<void> {
  await adminSql('delete from identity.rate_limits');
  await adminSql('delete from identity.two_factor_used_codes where user_id = $1', [USER_ID]);
  await adminSql('delete from identity.two_factors where user_id = $1', [USER_ID]);
  await adminSql('update identity.users set two_factor_enabled = false where id = $1', [USER_ID]);
  await adminSql('delete from identity.sessions where user_id = $1', [USER_ID]);
  await adminSql('delete from identity.security_events where user_id = $1', [USER_ID]);
}

/** Switches the factor on for mohan (enrol, then confirm with a code); returns the secret and the recovery codes. */
async function enrol(): Promise<{ secret: string; backupCodes: string[] }> {
  await adminSql('delete from identity.rate_limits');
  const si = await post('/sign-in/email', { email: EMAIL, password: SEED_PASSWORD });
  expect(si.status).toBe(200);
  const cookie = cookieOf(si);
  const enable = await post('/two-factor/enable', { password: SEED_PASSWORD }, cookie);
  expect(enable.status).toBe(200);
  const { totpURI, backupCodes } = (await enable.json()) as { totpURI: string; backupCodes: string[] };
  const secret = b32(new URL(totpURI).searchParams.get('secret')!);
  expect((await post('/two-factor/verify-totp', { code: await createOTP(secret).hotp(Math.floor(Date.now() / 30_000) - 1) }, cookie)).status).toBe(200);
  return { secret, backupCodes };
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

async function passwordStep(page: Page): Promise<void> {
  await adminSql('delete from identity.rate_limits');
  await page.context().clearCookies();
  await page.goto('/login');
  await page.locator('#login-email').fill(EMAIL);
  await page.locator('#login-password').fill(SEED_PASSWORD);
  await page.locator('form button[type=submit]').click();
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
}

test.afterEach(clean);

test.describe('[ops-ui] sign-in with a second factor (SP1-01) @full', () => {
  for (const width of [1440, 1024, 375]) {
    test(`password, then the authenticator code opens the session @${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      const { secret } = await enrol();
      await passwordStep(page);
      await expect(page.getByLabel('Authenticator code')).toBeFocused();
      await page.waitForTimeout(500);
      await axeAndShot(page, 'sign-in-code', width);
      // a wrong code is refused in plain words and the field is cleared for the next try
      await page.getByLabel('Authenticator code').fill('000000');
      await page.getByRole('button', { name: 'Verify and sign in' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'That code is not right' })).toBeVisible();
      await expect(page.getByLabel('Authenticator code')).toHaveValue('');
      await page.getByLabel('Authenticator code').fill(await codeNow(secret));
      await page.getByRole('button', { name: 'Verify and sign in' }).click();
      await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });
      expect(page.url()).not.toMatch(/code=|token=/); // nothing secret in the URL
    });
  }

  test('a code that was already used is refused as such, for the app code and for a recovery code', async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const { secret, backupCodes } = await enrol();
    const code = await codeNow(secret);

    await passwordStep(page);
    await page.getByLabel('Authenticator code').fill(code);
    await page.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });

    // the same code again (same 30 second window): one use only
    await passwordStep(page);
    await page.getByLabel('Authenticator code').fill(code);
    await page.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'already used' })).toContainText('That code was already used. Wait for the next code and try again.');
    await expect(page).toHaveURL(/\/login/);

    // a recovery code works once, then says it was used
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill(backupCodes[0]!);
    await page.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });

    await passwordStep(page);
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill(backupCodes[0]!);
    await page.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'already used' })).toContainText('That recovery code was already used. Use another one.');
    await page.waitForTimeout(500);
    await axeAndShot(page, 'sign-in-code-reused', 1440);

    // back to the password step
    await page.getByRole('button', { name: 'Back to password' }).click();
    await expect(page.locator('#login-password')).toBeVisible();
  });

  test('a lapsed challenge returns to the password step and says why, keeping the email', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1024, height: 800 });
    const { secret } = await enrol();
    await passwordStep(page);
    await page.context().clearCookies(); // the two-factor challenge cookie is gone
    await page.getByLabel('Authenticator code').fill(await codeNow(secret));
    await page.getByRole('button', { name: 'Verify and sign in' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'took too long' })).toBeVisible();
    await expect(page.locator('#login-email')).toHaveValue(EMAIL);
    await expect(page.locator('#login-password')).toBeFocused();
  });

  test('too many wrong tries expire the challenge: back to the password with an explanation', async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1024, height: 800 });
    const { secret } = await enrol();
    const right = await codeNow(secret);
    await passwordStep(page);
    const note = page.getByRole('alert').filter({ hasText: 'Enter your password again' });
    for (let i = 0; i < 8 && !(await note.isVisible()); i++) {
      // a distinct wrong code each time (a repeated code is answered as already used)
      const wrong = String(100000 + i * 7919);
      await page.getByLabel('Authenticator code').fill(wrong === right ? '999999' : wrong);
      await page.getByRole('button', { name: 'Verify and sign in' }).click();
      await page.waitForTimeout(400);
    }
    await expect(note).toBeVisible();
    await expect(page.locator('#login-password')).toBeVisible();
  });
});
