import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { CreateInvitationResultDTO, UserNotificationPreferences, WorkspaceDTO } from '@wb/types';
import { apiAs, uniqueKey } from '../../support/api';
import { signIn } from '../../support/auth';
import { settled } from '../../support/axe-shot';
import { emailFor } from '../../support/tenant';

// SP1-06c UI: a member's own notification opt-outs in the ops user menu. Axe + shots at 1440/1024/375.
async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

/** alice owns a fresh workspace and bob joins as a plain member; bob already opted out of task.assigned by SMS and email, which puts both channels in the catalog. */
async function workspace() {
  const alice = await apiAs('alice');
  const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `E2E prefs ${uniqueKey('w', 24)}` });
  const [inv] = await alice.post<CreateInvitationResultDTO[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor('bob')], role: 'member', roleKeys: [], attributes: {} });
  const bob = await apiAs('bob');
  await bob.post(`/v1/invitations/${inv!.link.split('/').pop()!}/accept`);
  const path = `/v1/workspaces/${ws.slug}/me/notification-preferences`;
  await bob.put(path, { preferences: [{ purpose: 'task.assigned', channel: 'sms', enabled: false }, { purpose: 'task.assigned', channel: 'email', enabled: false }] });
  return { slug: ws.slug, bob, path };
}

test.describe('[ops-ui] Notification preferences (SP1-06c UI) @full', () => {
  test.setTimeout(150_000);
  for (const width of [1440, 1024, 375]) {
    test(`a member opts out and back in from the user menu @${width}`, async ({ page }) => {
      const fx = await workspace();
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await signIn(page, 'bob', 'ops');
      await page.goto(`/${fx.slug}/notifications`);
      await expect(page.getByTestId('notif-prefs')).toBeVisible();
      await expect(page.getByText(/workspace admin may still switch/i)).toBeVisible();
      await expect(page.getByTestId('notif-task.assigned-sms')).not.toBeChecked();
      await expect(page.getByTestId('notif-task.assigned-email')).not.toBeChecked();
      await expect(page.getByTestId('notif-save')).toBeDisabled();
      await axeAndShot(page, 'notif-prefs', width);

      // switch SMS back on; only that change is sent
      await page.getByTestId('notif-task.assigned-sms').click();
      await page.getByTestId('notif-save').click();
      await expect(page.getByTestId('notif-status')).toHaveText('Preferences saved.');
      const view = await fx.bob.get<UserNotificationPreferences>(fx.path);
      expect(view.preferences).toEqual([{ purpose: 'task.assigned', channel: 'email', enabled: false }]);
      expect(view.catalog.map((c) => c.purpose)).toEqual(['task.assigned']);
      // with no delivery sent yet, the catalog lists only what is still opted out
      await expect(page.getByTestId('notif-task.assigned-sms')).toHaveCount(0);
      await page.reload();
      await expect(page.getByTestId('notif-task.assigned-sms')).toHaveCount(0);
      await expect(page.getByTestId('notif-task.assigned-email')).not.toBeChecked();
    });
  }

  test('switches are locked while saving; a refused save says nothing was saved, keeps the edit and clears on the next edit', async ({ page }) => {
    const fx = await workspace();
    await page.setViewportSize({ width: 375, height: 800 });
    await signIn(page, 'bob', 'ops');
    await page.goto(`/${fx.slug}/notifications`);
    await expect(page.getByTestId('notif-prefs')).toBeVisible();
    // 429 with a wait
    await page.route('**/me/notification-preferences', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      await new Promise((r) => setTimeout(r, 800));
      await route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ code: 'rate_limited', message: 'Too many requests', details: { retryAfterSeconds: 1800 } }) });
    });
    await page.getByTestId('notif-task.assigned-sms').click();
    await page.getByTestId('notif-save').click();
    await expect(page.getByTestId('notif-task.assigned-sms')).toBeDisabled();
    await expect(page.getByTestId('notif-error')).toContainText('30 minutes');
    await expect(page.getByTestId('notif-error')).toContainText('Nothing was saved');
    await expect(page.getByTestId('notif-task.assigned-sms')).toBeChecked();
    await expect(page.getByTestId('notif-save')).toBeEnabled();
    await axeAndShot(page, 'notif-error', 375);
    await page.getByTestId('notif-task.assigned-sms').click();
    await expect(page.getByTestId('notif-error')).toHaveCount(0);
  });

  test('the user menu links to the screen', async ({ page }) => {
    const fx = await workspace();
    await signIn(page, 'bob', 'ops');
    await page.goto(`/${fx.slug}/tasks`);
    await page.getByTestId('workspace-switcher').first().click();
    await page.getByRole('menuitem', { name: 'Notification preferences' }).click();
    await expect(page).toHaveURL(new RegExp(`/${fx.slug}/notifications$`));
  });
});
