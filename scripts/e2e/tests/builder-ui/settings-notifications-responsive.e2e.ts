import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { NotificationTemplateDetail, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { adminSql } from '../../support/db';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const BUILDER = () => envUrl('BUILDER_URL');

const makeWorkspace = async () => {
  const alice = await platformAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Notif ${uniqueKey('w').slice(-7)}` });
  return { alice, ws };
};

// deliveries are queued only by platform flows, so the log is seeded directly (masked recipients, as the platform stores them)
const seedDeliveries = async (ws: string) => {
  await adminSql(
    `insert into public.notification_deliveries (workspace_id, channel, purpose, recipient_masked, template_key, template_version, status, attempts, last_error_code, last_error, finished_at)
     values ($1,'email','order_update','***a.in','order_ready',2,'sent',1,null,null,now()),
            ($1,'sms','order_update','***4321','order_ready',2,'failed',3,'provider_rejected','The provider rejected the number',now()),
            ($1,'email','digest','***b.in',null,null,'skipped',0,'preference_off','switched off by the recipient',now())`,
    [ws],
  );
};

test.describe('[builder-ui] settings: notifications at 375 / 1024 / 1440 (SP1-06 slice 1) @core', () => {
  test('the centre fits every width: nothing sideways on the page, axe clean on every tab and the editor, the key columns stay in view', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await seedDeliveries(ws.id);
    await alice.post(`/v1/workspaces/${ws.id}/notification-templates`, { key: 'n'.repeat(40), channel: 'email', name: 'N'.repeat(80), subject: 'Order {{order_id}}', body: 'Hi {{name}}' });
    await alice.put(`/v1/workspaces/${ws.id}/notification-preferences`, { preferences: [{ roleKey: 'member', purpose: 'digest', channel: 'email', enabled: false }] });
    await signIn(page, 'alice', 'builder');
    const check = async (label: string, width: number) => {
      // axe reads colours as drawn: let a tab or dialog finish fading in first, or a half-faded text fails color-contrast
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
      await settled(page);
      await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
        const r = await axe.run({ include: [['main'], ['[role=dialog]']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return r.violations.map((v) => v.id);
      });
      expect(violations, `${label} @${width}`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} @${width} scrolls sideways`).toBeLessThanOrEqual(0);
      const dialogs = await page.locator('[role=dialog],[role=alertdialog]').evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(dialogs.every((d) => d <= 0), `${label} @${width} dialog content overflows`).toBe(true);
      const dir = process.env.WB_SHOTS_DIR;
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, `${label}-${width}.png`) });
      }
    };
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
      await expect(page.getByTestId('template-row')).toBeVisible();
      await check('notifications-templates', width);
      // the published and draft columns must be reachable without scrolling the table far: a long name wraps, it does not push them away
      const table = page.getByTestId('template-table');
      const nameCell = table.getByRole('button', { name: 'N'.repeat(80) });
      expect((await nameCell.boundingBox())!.width, `template name @${width} is wider than the screen allows`).toBeLessThanOrEqual(width < 600 ? 260 : 400);
      await page.getByRole('button', { name: 'N'.repeat(80) }).click();
      await expect(page.getByTestId('template-versions')).toBeVisible();
      await check('notifications-editor', width);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('tab', { name: 'Delivery log' }).click();
      await expect(page.getByTestId('delivery-row')).toHaveCount(3);
      await check('notifications-deliveries', width);
      // the outcome is the point of the log: its badge is on screen without scrolling the table sideways
      const badge = page.getByTestId('delivery-row').first().getByText(/Skipped|Sent|Failed/).first();
      const box = (await badge.boundingBox())!;
      expect(box.x + box.width, `status badge @${width} sits past the right edge`).toBeLessThanOrEqual(width);
      await page.getByRole('tab', { name: 'Role defaults' }).click();
      await expect(page.getByTestId('pref-row')).toHaveCount(1);
      await check('notifications-defaults', width);
    }
  });
});
