import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { EmailSettings, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const BUILDER = () => envUrl('BUILDER_URL');

async function axeAndShot(page: Page, label: string, width: number, scope = 'main') {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async (include) => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: [[include]] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
  }, scope);
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

async function dismissToasts(page: Page) {
  const close = page.locator('[data-sonner-toast] [data-close-button]');
  while ((await close.count()) > 0) {
    await close.first().click();
    await page.waitForTimeout(300);
  }
}

test.describe('[builder-ui] settings: email (A7) @full', () => {
  for (const width of [1440, 1024, 375]) test(`save a relay, password stays write-only, a changed host needs it again, back to the platform sender @${width}`, async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Mail ${uniqueKey('w').slice(-7)}` });
    const url = `/v1/workspaces/${ws.id}/email-settings`;

    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/email`);
    await expect(page.getByTestId('email-settings-form')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Email', exact: true })).toBeVisible();
    await expect(page.getByTestId('email-password-state')).toHaveText('Not set');
    await expect(page.getByTestId('email-test')).toBeDisabled();

    // nothing is sent for what the form already refuses
    await page.getByLabel('Host').fill('smtp.relay-test.example');
    await page.getByLabel('From').fill('not an address');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText(/Enter an email address/)).toBeVisible();
    await expect(page.getByLabel('From')).toBeFocused(); // focus goes to the first control with an error
    expect((await alice.get<EmailSettings>(url)).source).not.toBe('workspace');

    // the server's own refusal is shown against its field
    await page.getByLabel('From').fill('ops@relay-test.example');
    await page.getByLabel('Host').fill('bad host!');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('The host must be a plain host name or IPv4 address')).toBeVisible(); // the server's own sentence
    await expect(page.getByLabel('Host')).toBeFocused();
    await page.waitForTimeout(500);
    await axeAndShot(page, 'email-error', width);

    await page.getByLabel('Host').fill('smtp.relay-test.example');
    await page.getByLabel('From').fill('ops@example.com');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText(/belongs to the platform/)).toBeVisible();
    await expect(page.getByLabel('From')).toBeFocused();
    await page.getByLabel('From').fill('ops@relay-test.example');
    await page.getByLabel('Username').fill('AKIAEXAMPLE');
    await page.getByLabel('New password').fill('correct horse battery');
    await page.waitForTimeout(500);
    await axeAndShot(page, 'email-form', width);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Email settings saved')).toBeVisible();
    await dismissToasts(page); // at 375 the toast covers the buttons below

    // write-only: the page and the API show "set", a masked username, and never the password
    await expect(page.getByTestId('email-password-state')).toHaveText('Set');
    await expect(page.getByTestId('email-source')).toHaveText('Own server');
    const stored = await alice.get<EmailSettings>(url);
    expect(stored).toMatchObject({ source: 'workspace', host: 'smtp.relay-test.example', hasPassword: true, from: 'ops@relay-test.example' });
    expect(stored.username).not.toBe('AKIAEXAMPLE');
    expect(JSON.stringify(stored)).not.toContain('correct horse');
    expect(await page.locator('body').innerText()).not.toContain('correct horse');
    expect(await page.locator('body').innerText()).not.toContain('AKIAEXAMPLE');

    // a changed host with the stored password is refused before sending, until it is entered again
    await page.getByLabel('Host').fill('smtp2.relay-test.example');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Enter the password again: the connection changed.')).toBeVisible();
    expect((await alice.get<EmailSettings>(url)).host).toBe('smtp.relay-test.example');
    await expect(page.getByLabel('New password')).toBeFocused(); // the field opens and takes focus
    await page.getByLabel('New password').fill('another long secret');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Email settings saved')).toBeVisible();
    await dismissToasts(page);
    await expect.poll(async () => (await alice.get<EmailSettings>(url)).host).toBe('smtp2.relay-test.example');

    // back to the platform sender, behind a confirmation
    await page.getByRole('button', { name: 'Use the platform sender' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await page.waitForTimeout(500);
    await axeAndShot(page, 'email-confirm', width, '[role=alertdialog]');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect((await alice.get<EmailSettings>(url)).source).toBe('workspace');
    await page.getByRole('button', { name: 'Use the platform sender' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Use the platform sender' }).click();
    await expect(page.getByText('Back to the platform sender')).toBeVisible();
    expect((await alice.get<EmailSettings>(url)).source).not.toBe('workspace');
  });

  test('a rate limit says how long to wait and a lost permission locks the form @1024', async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1024, height: 900 });
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Mail ${uniqueKey('w').slice(-7)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/email`);
    await expect(page.getByTestId('email-settings-form')).toBeVisible();
    await page.getByLabel('Host').fill('smtp.relay-test.example');
    await page.getByLabel('From').fill('ops@relay-test.example');
    await page.getByLabel('New password').fill('a long secret');

    let status = 429;
    await page.route('**/email-settings', async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      const body = status === 429 ? { code: 'rate_limited', message: 'slow down', details: { retryAfterSeconds: 12.2 } } : { code: 'missing_permission', message: 'no' };
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByTestId('email-error')).toHaveText('Too many changes in a short time. Try again in 13 s.');
    await expect(page.getByTestId('email-error')).toBeFocused();

    status = 403;
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByTestId('email-error')).toContainText('no longer have permission');
    await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
    await expect(page.getByLabel('Host')).toBeDisabled();
  });
});
