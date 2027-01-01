import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { emailFor, userIdFor } from '../../support/tenant';
import { adminSql } from '../../support/db';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const BUILDER = () => envUrl('BUILDER_URL');
const MAILPIT = () => (process.env.MAILPIT_URL ?? '').replace(/\/+$/, '');

const makeWorkspace = async () => {
  const alice = await platformAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Chan ${uniqueKey('w').slice(-7)}` });
  return { alice, ws };
};

// the test message carries a unique subject only by recipient, so count what Mailpit holds for the address before and after
const mailpitCount = async (to: string): Promise<number> => {
  const r = await fetch(`${MAILPIT()}/api/v1/search?query=${encodeURIComponent(`to:"${to}" subject:"Test message from your workspace"`)}&limit=200`);
  return ((await r.json()) as { messages?: unknown[] }).messages?.length ?? 0;
};

test.describe('[builder-ui] settings: notification channels (SP1-06b) @full', () => {
  test('email is configured through SMTP; a test to myself is delivered (Mailpit) and shows in the log; SMS and WhatsApp are not configured', async ({ page }) => {
    test.skip(!MAILPIT(), 'MAILPIT_URL (this stack) is not set');
    const { ws } = await makeWorkspace();
    const [{ email }] = (await adminSql('select email from identity.users where id = $1', [userIdFor('alice')])) as { email: string }[];
    const before = await mailpitCount(email);
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await page.getByRole('tab', { name: 'Channels' }).click();
    await expect(page.getByTestId('channel-email')).toContainText('Sends through SMTP');
    await expect(page.getByTestId('channel-email')).toHaveAttribute('data-configured', 'true');
    await expect(page.getByTestId('channel-sms')).toHaveAttribute('data-configured', 'false');
    await expect(page.getByTestId('channel-whatsapp')).toContainText('Not configured on this deployment');
    await expect(page.getByTestId('channel-whatsapp')).toContainText('No test send');
    await expect(page.getByTestId('channel-email')).not.toContainText('No test send');
    // nothing about the host, the address or a credential is on the page
    await expect(page.locator('main')).not.toContainText(/smtp:\/\/|127\.0\.0\.1|@example\.com/);

    await page.getByRole('button', { name: 'Send a test to me' }).click();
    await expect(page.getByTestId('test-send-result')).toContainText('Sent', { timeout: 30_000 });
    await expect.poll(() => mailpitCount(email), { timeout: 15_000 }).toBe(before + 1);

    await page.getByRole('tab', { name: 'Delivery log' }).click();
    const row = page.getByTestId('delivery-row').filter({ hasText: 'channel.test' });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Sent');
    await expect(row).not.toContainText(email);
  });

  test('a member without manage_integrations gets no Channels tab', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await alice.put(`/v1/workspaces/${ws.slug}/roles/forms_only`, { name: 'Forms only', description: null, permissions: ['manage_forms'] });
    const [invited] = await alice.post<{ link: string }[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor('dave')], role: 'member', roleKeys: ['forms_only'], attributes: {} });
    await (await platformAs('dave')).post(`/v1/invitations/${invited!.link.split('/').pop()!}/accept`);
    await signIn(page, 'dave', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await expect(page.getByText("You can't open Notifications")).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Channels' })).toHaveCount(0);
  });

  test('375 / 1024 / 1440: axe clean, no sideways scroll, 44px test button, screenshots', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
      await page.getByRole('tab', { name: 'Channels' }).click();
      await expect(page.getByTestId('channel-list')).toBeVisible();
      await settled(page);
      await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
        const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return r.violations.map((v) => v.id);
      });
      expect(violations, `@${width}`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `@${width} scrolls sideways`).toBeLessThanOrEqual(0);
      if (width === 375) expect((await page.getByRole('button', { name: 'Send a test to me' }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const dir = process.env.WB_SHOTS_DIR;
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, `notification-channels-${width}.png`) });
      }
    }
  });
});
