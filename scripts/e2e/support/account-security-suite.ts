import fs from 'node:fs';
import path from 'node:path';
import { createOTP } from '@better-auth/utils/otp';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { adminSql } from './db';
import { platformUrl } from './api';
import { appUrl, signIn, SEED_PASSWORD, type AppName } from './auth';
import { currentTier, emailFor, tenantFor, userIdFor } from './tenant';
import { settled } from './axe-shot';

// SP1-01 PR 2: /account/security in both apps. mohan is used by no other account spec (the run is single-worker); the factor
// and everything it made is removed after each test, even when a step fails.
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
/** The code of the current 30 s step, or of an earlier one (the app enrol uses the current one; API steps use older ones so none repeats). */
const codeAt = (secretB32: string, stepsBack = 0): Promise<string> => createOTP(b32(secretB32)).hotp(Math.floor(Date.now() / 30_000) - stepsBack);

async function clean(): Promise<void> {
  await adminSql('delete from identity.rate_limits');
  await adminSql('delete from identity.two_factor_used_codes where user_id = $1', [USER_ID]);
  await adminSql('delete from identity.two_factors where user_id = $1', [USER_ID]);
  await adminSql('update identity.users set two_factor_enabled = false where id = $1', [USER_ID]);
  await adminSql('delete from identity.sessions where user_id = $1', [USER_ID]);
  await adminSql('delete from identity.security_events where user_id = $1', [USER_ID]);
}

async function axeAndShot(page: Page, label: string, width: number, app: AppName) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(' | ')}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({
      path: path.join(dir, `${app}-${label}-${width}.png`),
      fullPage: true,
      // no secret in a screenshot: the QR, the setup key and the recovery codes are painted over
      mask: [page.getByTestId('mfa-qr'), page.getByTestId('mfa-setup-key'), page.getByTestId('mfa-recovery-codes')],
    });
  }
}

const status = (page: Page) => page.getByTestId('mfa-status');

export function accountSecuritySuite(app: Exclude<AppName, 'admin'>): void {
  const url = `${appUrl(app)}/account/security`;
  const origin = appUrl(app);
  const apiPost = (p: string, body: unknown, cookie = '') =>
    fetch(`${platformUrl()}/v1/auth${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });

  test.afterEach(clean);

  test.describe(`[${app === 'ops' ? 'ops-ui' : 'builder-ui'}] account security (SP1-01) in ${app} @full`, () => {
    test(`enrol with a QR and a setup key, recovery codes once, regenerate, disable (other sessions end, this one stays)`, async ({ page }) => {
      test.setTimeout(240_000);
      await page.setViewportSize({ width: 1440, height: 900 });
      await clean();
      await signIn(page, 'mohan', app);
      await page.goto(url);
      await expect(status(page)).toHaveText('Off');
      await page.waitForTimeout(500);
      await axeAndShot(page, 'security-off', 1440, app);

      // enrol: a wrong password is refused in plain words, nothing is echoed
      await page.getByRole('button', { name: 'Turn on' }).click();
      await page.locator('#security-password').fill('not-the-password');
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'That password is not right.' })).toBeVisible();
      await expect(page.locator('#security-password')).toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('#security-password')).toHaveAttribute('aria-describedby', 'security-password-error');
      await expect(page.locator('#security-password')).toBeFocused(); // back in the field for the next try
      await adminSql('delete from identity.rate_limits');
      await page.locator('#security-password').fill(SEED_PASSWORD);
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.locator('#security-code')).toBeFocused(); // focus follows the step

      // the QR is drawn in the browser; the setup key is always there too
      await expect(page.getByTestId('mfa-qr')).toBeVisible();
      expect(await page.getByTestId('mfa-qr').getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
      expect(await page.getByTestId('mfa-qr').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true); // the SVG decoded
      const secret = ((await page.getByTestId('mfa-setup-key').textContent()) ?? '').replace(/\s+/g, '');
      expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
      await page.waitForTimeout(500);
      await axeAndShot(page, 'security-enrol', 1440, app);

      // the factor is not on until a code is confirmed
      await page.getByLabel('Code from the app').fill('000000');
      await page.getByRole('button', { name: 'Turn on' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'not right' })).toBeVisible();
      await expect(page.locator('#security-code')).toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('#security-code')).toBeFocused();
      await page.getByLabel('Code from the app').fill(await codeAt(secret));
      await page.getByRole('button', { name: 'Turn on' }).click();

      // recovery codes: shown once, the screen cannot be left before "I saved these codes"
      const list = page.getByTestId('mfa-recovery-codes');
      await expect(list.getByRole('listitem')).toHaveCount(10);
      const first = (await list.getByRole('listitem').allTextContents()).map((t) => t.trim());
      const done = page.getByRole('button', { name: 'Done' });
      await expect(done).toBeDisabled();
      await expect(page.getByRole('heading', { name: /Save your recovery codes/ })).toBeFocused();
      await page.waitForTimeout(500);
      await axeAndShot(page, 'security-codes', 1440, app);
      await page.getByLabel('I saved these codes somewhere safe').check();
      await done.click();
      await expect(status(page)).toHaveText('On');
      await expect(page.getByRole('heading', { name: 'Two-step verification' })).toBeFocused(); // back on the main screen
      await expect(page.getByTestId('mfa-codes-left')).toContainText('10 recovery codes');
      expect(await page.content()).not.toContain(first[0]!); // gone from the page once acknowledged
      expect(page.url()).not.toMatch(/code|token|secret/i);
      await expect(page.getByTestId('mfa-aal1')).toHaveCount(0); // the session that confirmed it is the aal2 one
      await axeAndShot(page, 'security-on', 1440, app);

      // regenerate: wrong password refused; new set differs; the old set is no longer shown anywhere
      await adminSql('delete from identity.rate_limits');
      await page.getByRole('button', { name: 'New recovery codes' }).click();
      await page.locator('#security-password').fill('nope-nope');
      await page.getByRole('button', { name: 'Make new codes' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'That password is not right.' })).toBeVisible();
      await adminSql('delete from identity.rate_limits');
      await page.locator('#security-password').fill(SEED_PASSWORD);
      await page.getByRole('button', { name: 'Make new codes' }).click();
      await expect(list.getByRole('listitem')).toHaveCount(10);
      const second = (await list.getByRole('listitem').allTextContents()).map((t) => t.trim());
      expect(second.some((c) => first.includes(c))).toBe(false);
      await page.getByLabel('I saved these codes somewhere safe').check();
      await page.getByRole('button', { name: 'Done' }).click();
      await expect(status(page)).toHaveText('On');

      // a second device signs in with a recovery code, then the factor is turned off from the first
      await adminSql('delete from identity.rate_limits');
      const si = await apiPost('/sign-in/email', { email: EMAIL, password: SEED_PASSWORD });
      expect(si.status).toBe(200);
      const challenge = (si.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
      const vb = await apiPost('/two-factor/verify-backup-code', { code: second[0] }, challenge);
      expect(vb.status).toBe(200);
      const live = async () => Number((await adminSql('select count(*)::int as n from identity.sessions where user_id = $1', [USER_ID]))[0]!.n);
      expect(await live()).toBeGreaterThanOrEqual(2);

      await adminSql('delete from identity.rate_limits');
      await page.getByRole('button', { name: 'Turn off' }).click();
      await page.locator('#security-password').fill('wrong-wrong');
      await page.getByRole('button', { name: 'Turn off' }).last().click();
      await expect(page.getByRole('alert').filter({ hasText: 'That password is not right.' })).toBeVisible();
      await adminSql('delete from identity.rate_limits');
      await page.locator('#security-password').fill(SEED_PASSWORD);
      await page.waitForTimeout(500);
      await axeAndShot(page, 'security-disable', 1440, app);
      await page.getByRole('button', { name: 'Turn off' }).last().click();
      await expect(status(page)).toHaveText('Off');
      // this device kept the cookie of the disable answer: still signed in after a reload, others ended
      await page.reload();
      await expect(status(page)).toHaveText('Off');
      expect(page.url()).not.toMatch(/\/login/);
      expect(await live()).toBe(1);
    });

    const FIREFOX_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; rv:121.0) Gecko/20100101 Firefox/121.0';
    const SAFARI_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    const otherDevice = async (browser: Browser, userAgent: string) => {
      const ctx = await browser.newContext({ userAgent });
      const page = await ctx.newPage();
      await signIn(page, 'mohan', app);
      return { ctx, page };
    };

    test('devices: the list names this device, revoking another signs it out at its next request, the trail records it', async ({ page, browser }) => {
      test.setTimeout(150_000);
      await page.setViewportSize({ width: 1440, height: 900 });
      await clean();
      await signIn(page, 'mohan', app);
      const b = await otherDevice(browser, FIREFOX_MAC);
      try {
        await page.goto(url);
        const rows = page.getByTestId('session-row');
        await expect(rows).toHaveCount(2);
        await expect(page.locator('[data-testid=session-row][data-current=true]')).toContainText('This device');
        await expect(page.locator('[data-testid=session-row][data-current=false]')).toContainText('Firefox on macOS');
        await expect(page.getByTestId('sessions-panel')).not.toContainText('Mozilla/5.0');
        await page.waitForTimeout(300);
        await axeAndShot(page, 'sessions', 1440, app);

        await expect(page.locator('[data-testid=session-row][data-current=false]').getByTestId('session-revoke')).toHaveAccessibleName(/^Sign out Firefox on macOS \(last active .*127\.0\.0\.1\)$/);
        await page.locator('[data-testid=session-row][data-current=false]').getByTestId('session-revoke').click();
        await expect(page.getByTestId('sessions-confirm')).toContainText(/Firefox on macOS \(last active .*127\.0\.0\.1\) will be signed out/);
        await page.waitForTimeout(500);
        await axeAndShot(page, 'sessions-confirm', 1440, app);
        await page.getByTestId('sessions-confirm-go').click();
        await expect(page.getByTestId('sessions-note')).toHaveText('That device was signed out.');
        await expect(page.getByTestId('sessions-note')).toBeFocused();
        await expect(rows).toHaveCount(1);
        await expect(page.locator('[data-testid=event-row][data-kind=session_revoked]').first()).toContainText('A device was signed out');

        // the other device is signed out at its next request
        await b.page.goto(url);
        await expect(b.page).toHaveURL(/\/login/);
      } finally {
        await b.ctx.close();
      }
    });

    test('sign out other devices says how many; signing out this device returns to sign-in', async ({ page, browser }) => {
      test.setTimeout(150_000);
      await page.setViewportSize({ width: 1024, height: 800 });
      await clean();
      await signIn(page, 'mohan', app);
      const b = await otherDevice(browser, FIREFOX_MAC);
      const c = await otherDevice(browser, SAFARI_IOS);
      try {
        await page.goto(url);
        await expect(page.getByTestId('session-row')).toHaveCount(3);
        await page.getByTestId('sessions-revoke-others').click();
        await expect(page.getByTestId('sessions-confirm')).toContainText('This device stays signed in');
        await page.getByTestId('sessions-confirm-go').click();
        await expect(page.getByTestId('sessions-note')).toHaveText('Signed out 2 other devices.');
        await expect(page.getByTestId('session-row')).toHaveCount(1);
        await expect(page.getByTestId('sessions-revoke-others')).toBeDisabled();
        await expect(page.locator('[data-testid=event-row][data-kind=other_sessions_revoked]').first()).toBeVisible();
        await b.page.goto(url);
        await expect(b.page).toHaveURL(/\/login/);

        // this device; the first dialog takes 200 ms to fade out, and a click in that time is lost
        await expect(page.getByTestId('sessions-confirm')).toHaveCount(0);
        await page.getByTestId('session-revoke').click();
        await expect(page.getByTestId('sessions-confirm')).toContainText('You will be signed out here');
        await page.getByTestId('sessions-confirm-go').click();
        await expect(page).toHaveURL(/\/login/);
      } finally {
        await b.ctx.close();
        await c.ctx.close();
      }
    });

    for (const width of [1024, 375]) {
      test(`devices and activity at ${width}px: axe and no horizontal scroll`, async ({ page, browser }) => {
        test.setTimeout(150_000);
        await page.setViewportSize({ width, height: 800 });
        await clean();
        await signIn(page, 'mohan', app);
        const b = await otherDevice(browser, SAFARI_IOS);
        try {
          await page.goto(url);
          await expect(page.getByTestId('session-row')).toHaveCount(2);
          await page.waitForTimeout(300);
          await axeAndShot(page, 'sessions', width, app);
          expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        } finally {
          await b.ctx.close();
        }
      });
    }


    test('a workspace that requires two-step verification: the page warns and Turn off is unavailable (SP1-01d)', async ({ page }) => {
      test.setTimeout(150_000);
      await page.setViewportSize({ width: 1024, height: 800 });
      await clean();
      const WS = tenantFor(currentTier()).id;
      const before = await adminSql<{ settings: Record<string, unknown> }>('select settings from public.workspaces where id = $1', [WS]);
      try {
        await signIn(page, 'mohan', app);
        await page.goto(url);
        await page.getByRole('button', { name: 'Turn on' }).click();
        await page.locator('#security-password').fill(SEED_PASSWORD);
        await page.getByRole('button', { name: 'Continue' }).click();
        const secret = ((await page.getByTestId('mfa-setup-key').textContent()) ?? '').replace(/\s+/g, '');
        await page.getByLabel('Code from the app').fill(await codeAt(secret));
        await page.getByRole('button', { name: 'Turn on' }).click();
        await page.getByLabel('I saved these codes somewhere safe').check();
        await page.getByRole('button', { name: 'Done' }).click();
        await expect(status(page)).toHaveText('On');
        await expect(page.getByTestId('mfa-policy-note')).toHaveCount(0);
        await adminSql(`update public.workspaces set settings = settings || '{"mfaRequiredRoles":["member"]}'::jsonb where id = $1`, [WS]);
        await page.reload();
        await expect(page.getByTestId('mfa-policy-note')).toContainText('requires two-step verification');
        await expect(page.getByRole('button', { name: 'Turn off' })).toBeDisabled();
        await expect(page.getByRole('button', { name: 'New recovery codes' })).toBeEnabled();
        await page.waitForTimeout(500);
        await axeAndShot(page, 'security-policy', 1024, app);
      } finally {
        await adminSql('update public.workspaces set settings = $2::jsonb where id = $1', [WS, JSON.stringify(before[0]?.settings ?? {})]);
        await clean();
      }
    });

    test('a session opened without a code cannot change an enrolled account: the page says so', async ({ page }) => {
      test.setTimeout(150_000);
      await page.setViewportSize({ width: 1024, height: 800 });
      await clean();
      await signIn(page, 'mohan', app);
      await page.goto(url);
      await page.getByRole('button', { name: 'Turn on' }).click();
      await page.locator('#security-password').fill(SEED_PASSWORD);
      await page.getByRole('button', { name: 'Continue' }).click();
      const secret = ((await page.getByTestId('mfa-setup-key').textContent()) ?? '').replace(/\s+/g, '');
      await page.getByLabel('Code from the app').fill(await codeAt(secret));
      await page.getByRole('button', { name: 'Turn on' }).click();
      await page.getByLabel('I saved these codes somewhere safe').check();
      await page.getByRole('button', { name: 'Done' }).click();
      await expect(status(page)).toHaveText('On');
      // make this session an aal1 one (as a magic link or a password reset would)
      await adminSql('update identity.sessions set aal2 = false where user_id = $1', [USER_ID]);
      await page.reload();
      await expect(page.getByTestId('mfa-aal1')).toBeVisible();
      await page.waitForTimeout(500);
      await axeAndShot(page, 'security-aal1', 1024, app);
      // the changes are off until a sign-in with a code (the server refuses them with mfa_required anyway)
      await expect(page.getByRole('button', { name: 'New recovery codes' })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Turn off' })).toBeDisabled();
      expect(await page.locator('form button:has-text("Sign out")').count()).toBe(1);
      // the devices panel: same single explanation, its buttons off and pointing at it
      await expect(page.getByTestId('sessions-aal1')).toHaveCount(0);
      await expect(page.getByTestId('sessions-revoke-others')).toBeDisabled();
      await expect(page.getByTestId('session-revoke').first()).toBeDisabled();
      await expect(page.getByTestId('session-revoke').first()).toHaveAttribute('aria-describedby', 'mfa-aal1');
    });

    test('a refused revoke (403 mfa_required, as the server answers an aal1 session) is explained and nothing changes', async ({ page, browser }) => {
      test.setTimeout(150_000);
      await page.setViewportSize({ width: 1024, height: 800 });
      await clean();
      await signIn(page, 'mohan', app);
      await page.goto(url);
      await page.getByRole('button', { name: 'Turn on' }).click();
      await page.locator('#security-password').fill(SEED_PASSWORD);
      await page.getByRole('button', { name: 'Continue' }).click();
      const secret = ((await page.getByTestId('mfa-setup-key').textContent()) ?? '').replace(/\s+/g, '');
      await page.getByLabel('Code from the app').fill(await codeAt(secret));
      await page.getByRole('button', { name: 'Turn on' }).click();
      await page.getByLabel('I saved these codes somewhere safe').check();
      await page.getByRole('button', { name: 'Done' }).click();
      await expect(status(page)).toHaveText('On');
      // a second device (a direct session row)
      await adminSql(
        `insert into identity.sessions (id, user_id, token, expires_at, created_at, updated_at, ip_address, user_agent, aal2)
         select gen_random_uuid(), user_id, 'e2e-' || gen_random_uuid()::text, now() + interval '1 day', now(), now(), '10.0.0.9', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; rv:121.0) Gecko/20100101 Firefox/121.0', false
         from identity.sessions where user_id = $1 limit 1`,
        [USER_ID],
      );
      await page.reload();
      await expect(page.getByTestId('session-row')).toHaveCount(2);
      // the server's own refusal is covered by its integration specs; here the page's handling of that answer
      await page.route('**/v1/me/sessions/revoke-others', (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'mfa_required', message: 'mfa_required' }) }));
      await page.getByTestId('sessions-revoke-others').click();
      await page.getByTestId('sessions-confirm-go').click();
      await expect(page.getByTestId('sessions-error')).toContainText('not opened with a code');
      await expect(page.getByTestId('session-row')).toHaveCount(2);
    });

    for (const width of [1024, 375]) {
      test(`enrol screens at ${width}px: axe and no horizontal scroll`, async ({ page }) => {
        test.setTimeout(150_000);
        await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
        await clean();
        await signIn(page, 'mohan', app);
        await page.goto(url);
        await page.waitForTimeout(500);
        await axeAndShot(page, 'security-off', width, app);
        await page.getByRole('button', { name: 'Turn on' }).click();
        await page.locator('#security-password').fill(SEED_PASSWORD);
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.getByTestId('mfa-qr')).toBeVisible();
        await page.waitForTimeout(500);
        await axeAndShot(page, 'security-enrol', width, app);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        const secret = ((await page.getByTestId('mfa-setup-key').textContent()) ?? '').replace(/\s+/g, '');
        await page.getByLabel('Code from the app').fill(await codeAt(secret));
        await page.getByRole('button', { name: 'Turn on' }).click();
        await expect(page.getByTestId('mfa-recovery-codes').getByRole('listitem')).toHaveCount(10);
        await page.waitForTimeout(500);
        await axeAndShot(page, 'security-codes', width, app);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      });
    }
  });
}
