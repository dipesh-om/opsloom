import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { InstallPaymentConnectorResult, PaymentConnectorDto, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { settled } from '../../support/axe-shot';
import { adminSql } from '../../support/db';
import { envUrl } from '../../support/urls';
import { emailFor } from '../../support/tenant';

const BUILDER = () => envUrl('BUILDER_URL');

// What the provider does: a Razorpay delivery is signed with the hex HMAC-SHA256 of the raw body under the webhook secret.
// The reference matches no request, so the platform answers 200 and stores an `unmatched` event.
let n = 0;
const deliver = async (url: string, secret: string): Promise<number> => {
  // a body of its own each time: the platform stores one event per distinct delivery (replays are deduplicated)
  const id = `${randomBytes(4).toString('hex')}${++n}`;
  const raw = JSON.stringify({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: `plink_${id}`, reference_id: `wb_${'0'.repeat(32)}`, status: 'paid', amount: 100, amount_paid: 100, currency: 'INR' } }, payment: { entity: { id: `pay_${id}` } } } });
  const signature = createHmac('sha256', secret).update(raw).digest('hex');
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': `evt_${randomBytes(6).toString('hex')}` }, body: raw });
  return res.status;
};

const leaks = async (page: Page, needle: string): Promise<boolean> => {
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
  return stored.includes(needle) || page.url().includes(needle) || (await page.locator('body').innerText()).includes(needle);
};

test.describe('[builder-ui] integrations: payments (SP1-02) @full', () => {
  test('install, rotate the webhook secret (overlap), webhooks list, replace the secret, remove; no secret is ever returned', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Pay ws ${uniqueKey('w').slice(-7)}` });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/integrations/payments`);
    await expect(page.getByText('No payment provider yet')).toBeVisible();

    // install: validation first (a live Razorpay id in a sandbox form), then the one-time webhook secret
    const keyId = `rzp_test_${randomBytes(5).toString('hex')}`;
    const keySecret = `ksec_${randomBytes(9).toString('hex')}`;
    await page.getByRole('button', { name: 'Install provider' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill('Razorpay main');
    await dialog.getByLabel('Key id').fill('rzp_live_nope1234');
    await dialog.getByLabel('Key secret').fill(keySecret);
    await dialog.getByRole('button', { name: 'Install', exact: true }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: 'rzp_test_' })).toBeVisible();
    await dialog.getByLabel('Key id').fill(keyId);
    await expect(dialog.getByTestId('payment-secret-input')).toHaveAttribute('type', 'password');
    await dialog.getByRole('button', { name: 'Install', exact: true }).click();
    const reveal = page.getByTestId('webhook-reveal');
    await expect(reveal).toBeVisible();
    const url = (await reveal.getByTestId('webhook-reveal-url').textContent()) ?? '';
    const secret1 = (await reveal.getByTestId('webhook-reveal-secret').textContent()) ?? '';
    expect(url).toMatch(/\/v1\/integrations\/webhooks\/[0-9a-f-]{36}$/);
    expect(secret1.length).toBeGreaterThan(16);
    expect(await deliver(url, secret1)).toBe(200);
    await page.getByRole('button', { name: /I have saved/ }).click();
    for (const s of [secret1, keySecret]) expect(await leaks(page, s)).toBe(false);

    const card = page.getByTestId('payment-connector').filter({ hasText: 'Razorpay main' });
    await expect(card.getByTestId('payment-key-hint')).toHaveText(`rzp_test_…${keyId.slice(-4)}`);
    await expect(card.getByTestId('payment-env')).toHaveText('Sandbox');
    await expect(card.getByTestId('payment-webhook-url')).toHaveText(url);

    // rotate: a new secret once; the previous one still verifies inside the overlap; a wrong secret never does
    await card.getByRole('button', { name: 'Rotate webhook secret' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Rotate' }).click();
    const secret2 = (await page.getByTestId('webhook-reveal-secret').textContent()) ?? '';
    expect(secret2).not.toBe(secret1);
    expect(await deliver(url, secret1)).toBe(200); // overlap window (the server tests cover the refusal after it ends)
    expect(await deliver(url, secret2)).toBe(200);
    expect(await deliver(url, 'whsec_not-the-secret')).toBe(401);
    await page.getByRole('button', { name: /I have saved/ }).click();
    expect(await leaks(page, secret2)).toBe(false);

    // the last webhooks: the accepted deliveries are listed, the refused one is not stored
    await card.getByRole('button', { name: /recent webhooks/ }).click();
    await expect(card.getByTestId('payment-event-row')).toHaveCount(3);
    await expect(card.getByTestId('payment-event-row').first()).toHaveAttribute('data-outcome', 'unmatched');

    // replace the key secret: write-only, then the list still carries no secret
    await card.getByRole('button', { name: 'Replace key secret' }).click();
    const replace = page.getByRole('dialog');
    await replace.getByRole('button', { name: 'Replace secret' }).click();
    await expect(replace.getByText('Enter the new secret')).toBeVisible();
    await replace.getByTestId('payment-secret-input').fill(`ksec_${randomBytes(9).toString('hex')}`);
    await replace.getByRole('button', { name: 'Replace secret' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const listed = JSON.stringify(await alice.get<PaymentConnectorDto[]>(`/v1/workspaces/${ws.id}/payments/connectors`));
    for (const s of [secret1, secret2, keySecret]) expect(listed).not.toContain(s);
    expect(listed).not.toMatch(/secret/i);

    // remove
    await card.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByText('No payment provider yet')).toBeVisible();
  });

  test('375 / 1024 / 1440: no horizontal scroll and axe clean on the list, the install dialog and the one-time secret dialog, with an 80-character unbroken name', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Pay vp ${uniqueKey('w').slice(-7)}` });
    await alice.post<InstallPaymentConnectorResult>(`/v1/workspaces/${ws.id}/payments/connectors`, {
      provider: 'razorpay',
      environment: 'sandbox',
      name: 'N'.repeat(80),
      keyId: `rzp_test_${randomBytes(5).toString('hex')}`,
      secret: `ksec_${randomBytes(9).toString('hex')}`,
    });
    await signIn(page, 'alice', 'builder');
    const check = async (label: string, width: number, shot = true) => {
      await settled(page);
      await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
        const r = await axe.run({ include: [['main'], ['[role=dialog]']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return r.violations.map((v) => v.id);
      });
      expect(violations, `${label} @${width}`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} @${width} scrolls sideways`).toBeLessThanOrEqual(0);
      // a fixed dialog is outside the page's scroll width, so check that its own content fits
      const dialogs = await page.locator('[role=dialog],[role=alertdialog]').evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(dialogs.every((d) => d <= 0), `${label} @${width} dialog content overflows`).toBe(true);
      const dir = process.env.WB_SHOTS_DIR;
      if (dir && shot) {
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), mask: [page.getByTestId('webhook-reveal-secret'), page.getByTestId('webhook-reveal-url')] });
      }
    };
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/integrations/payments`);
      const card = page.getByTestId('payment-connector');
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: /recent webhooks/ }).click();
      await expect(card.getByTestId('payment-events-empty')).toBeVisible();
      await check('payments-list', width);
      await page.getByRole('button', { name: 'Install provider' }).first().click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.getByRole('dialog').getByRole('button', { name: 'Install', exact: true }).click();
      await expect(page.getByRole('dialog').getByText('Give the connector a name')).toBeVisible();
      await check('payments-install', width);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await card.getByRole('button', { name: 'Rotate webhook secret' }).click();
      await check('payments-confirm', width, false);
      await page.getByRole('alertdialog').getByRole('button', { name: 'Rotate' }).click();
      await expect(page.getByTestId('webhook-reveal')).toBeVisible();
      // the one-time secret does not close on Escape or a click outside; only its button does
      await page.keyboard.press('Escape');
      await page.mouse.click(2, 2);
      await expect(page.getByTestId('webhook-reveal')).toBeVisible();
      await check('payments-secret', width);
      await page.getByRole('button', { name: /I have saved/ }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
  });
  test('an admin who is not the owner: no Live option, live connectors are locked', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Pay adm ${uniqueKey('w').slice(-7)}` });
    const made = await alice.post<InstallPaymentConnectorResult>(`/v1/workspaces/${ws.id}/payments/connectors`, {
      provider: 'razorpay',
      environment: 'sandbox',
      name: 'Main',
      keyId: `rzp_test_${randomBytes(5).toString('hex')}`,
      secret: `ksec_${randomBytes(9).toString('hex')}`,
    });
    // the live flag is off on this stack, so flip the row directly (as the int test does)
    await adminSql(`update public.payment_connectors set environment = 'live' where connector_id = $1`, [made.id]);
    const [invited] = await alice.post<{ link: string }[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor('bob')], role: 'admin', roleKeys: [], attributes: {} });
    await (await platformAs('bob')).post(`/v1/invitations/${invited!.link.split('/').pop()!}/accept`);
    await signIn(page, 'bob', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/integrations/payments`);
    const card = page.getByTestId('payment-connector');
    await expect(card.getByTestId('payment-live-locked')).toBeVisible();
    for (const name of ['Replace key secret', 'Rotate webhook secret', 'Remove']) await expect(card.getByRole('button', { name })).toBeDisabled();
    await page.getByRole('button', { name: 'Install provider' }).first().click();
    await page.locator('#pay-environment').click();
    await expect(page.getByRole('option', { name: 'Sandbox' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Live' })).toHaveCount(0);
  });
});
