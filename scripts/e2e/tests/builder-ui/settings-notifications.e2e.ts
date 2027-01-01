import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { NotificationTemplateDetail, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { emailFor } from '../../support/tenant';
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

test.describe('[builder-ui] settings: notifications (SP1-06) @full', () => {
  test('templates: create, token picker, preview, publish, new version, delete a never-published one', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await expect(page.getByText('No templates yet')).toBeVisible();

    await page.getByRole('button', { name: 'New template' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('template-name').fill('Order ready');
    await dialog.getByTestId('template-key').fill('order_ready');
    await dialog.getByTestId('template-subject').fill('Order {{order_id}} is ready');
    await dialog.getByTestId('template-body').fill('Hi {{name}}, ');
    // a bad placeholder is refused inline before anything is sent
    await dialog.getByTestId('template-body').fill('Hi {{Name}}');
    await dialog.getByTestId('template-save').click();
    await expect(dialog.getByText(/not a valid placeholder/)).toBeVisible();
    await dialog.getByTestId('template-body').fill('Hi {{name}}, ');
    // the token picker inserts at the caret
    await dialog.getByTestId('template-body').focus();
    await dialog.getByTestId('token-name').fill('pickup_code');
    await dialog.getByRole('button', { name: 'Insert token' }).click();
    await expect(dialog.getByTestId('template-body')).toHaveValue('Hi {{name}}, {{pickup_code}}');
    await dialog.getByTestId('template-save').click();

    // it reopens as the editor of draft v1
    await expect(dialog.getByTestId('template-versions')).toContainText('v1 draft');
    await dialog.getByRole('textbox', { name: 'name', exact: true }).fill('Asha');
    await dialog.getByRole('button', { name: 'Preview' }).click();
    await expect(dialog.getByTestId('template-preview')).toContainText('Hi Asha, sample_pickup_code');
    await expect(dialog.getByTestId('template-preview')).toContainText('Order sample_order_id is ready');

    await dialog.getByTestId('template-publish').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const row = page.getByTestId('template-row').filter({ hasText: 'order_ready' });
    await expect(row).toContainText('v1');
    await expect(row).not.toContainText('Draft');

    // editing a published template opens the next draft; publishing it retires v1
    await row.getByRole('button', { name: 'Order ready' }).click();
    const edit = page.getByRole('dialog');
    await expect(edit.getByRole('button', { name: 'Delete' })).toHaveCount(0); // published once: never deletable
    await edit.getByTestId('template-body').fill('Hi {{name}}, collect with {{pickup_code}}.');
    await edit.getByTestId('template-save').click();
    await expect(edit.getByTestId('template-versions')).toContainText('v2 draft');
    await edit.getByTestId('template-publish').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const all = await alice.get<{ id: string; key: string }[]>(`/v1/workspaces/${ws.id}/notification-templates`);
    const detail = await alice.get<NotificationTemplateDetail>(`/v1/workspaces/${ws.id}/notification-templates/${all.find((t) => t.key === 'order_ready')!.id}`);
    expect(detail.versions.map((v) => `${v.versionNo}:${v.status}`).sort()).toEqual(['1:retired', '2:published']);

    // a template that was never published can be deleted
    await page.getByRole('button', { name: 'New template' }).first().click();
    const create = page.getByRole('dialog');
    await create.getByTestId('template-name').fill('Scratch');
    await create.getByTestId('template-key').fill('scratch_one');
    await create.getByTestId('template-subject').fill('Scratch');
    await create.getByTestId('template-body').fill('x');
    await create.getByTestId('template-save').click();
    await expect(create.getByTestId('template-versions')).toContainText('v1 draft');
    await create.getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('template-row').filter({ hasText: 'scratch_one' })).toHaveCount(0);
  });

  test('delivery log: filter by status, masked recipients, the failure reason is shown', async ({ page }) => {
    const { ws } = await makeWorkspace();
    await seedDeliveries(ws.id);
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await page.getByRole('tab', { name: 'Delivery log' }).click();
    await expect(page.getByTestId('delivery-row')).toHaveCount(3);
    await expect(page.getByTestId('delivery-table')).toContainText('***4321');
    await expect(page.getByTestId('delivery-table')).not.toContainText('@');
    const skipped = page.locator('[data-testid=delivery-row][data-status=skipped]');
    await expect(skipped).toContainText('Not sent: the recipient switched this off.');
    await expect(skipped).not.toContainText('preference_off');
    await page.getByLabel('Status').click();
    await page.getByRole('option', { name: 'Failed' }).click();
    await expect(page.getByTestId('delivery-row')).toHaveCount(1);
    await expect(page.getByTestId('delivery-error')).toContainText('provider_rejected: The provider rejected the number');
    await expect(page.getByTestId('delivery-row')).toContainText('3 attempts');
    await expect(page.getByTestId('delivery-retry-note')).toContainText('not resent from this log');
  });

  test('role defaults: switch a purpose off, back on, remove it; security purposes are refused', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await page.getByRole('tab', { name: 'Role defaults' }).click();
    await expect(page.getByText(/Members can also switch messages off for themselves/)).toBeVisible();
    await page.getByTestId('pref-purpose').fill('otp');
    await page.getByRole('button', { name: 'Switch off' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /always sent/ })).toBeVisible();
    expect(await alice.get<unknown[]>(`/v1/workspaces/${ws.id}/notification-preferences`)).toHaveLength(0);

    await page.getByTestId('pref-purpose').fill('order_update');
    await page.getByRole('button', { name: 'Switch off' }).click();
    const row = page.getByTestId('pref-row');
    await expect(row).toHaveCount(1);
    const sw = row.getByRole('switch');
    await expect(sw).not.toBeChecked();
    await sw.click();
    await expect(sw).toBeChecked();
    expect(await alice.get<{ enabled: boolean }[]>(`/v1/workspaces/${ws.id}/notification-preferences`)).toMatchObject([{ purpose: 'order_update', enabled: true }]);
    await row.getByRole('button', { name: /Remove the rule/ }).click();
    await expect(page.getByTestId('pref-row')).toHaveCount(0);
    expect(await alice.get<unknown[]>(`/v1/workspaces/${ws.id}/notification-preferences`)).toHaveLength(0);
  });

  test('a member without manage_integrations cannot open it', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    // a builder user (manage_forms opens the builder) who does not hold manage_integrations
    await alice.put(`/v1/workspaces/${ws.slug}/roles/forms_only`, { name: 'Forms only', description: null, permissions: ['manage_forms'] });
    const [invited] = await alice.post<{ link: string }[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor('dave')], role: 'member', roleKeys: ['forms_only'], attributes: {} });
    await (await platformAs('dave')).post(`/v1/invitations/${invited!.link.split('/').pop()!}/accept`);
    await signIn(page, 'dave', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await expect(page.getByText("You can't open Notifications")).toBeVisible();
    await expect(page.getByRole('link', { name: 'Notifications' })).toHaveCount(0); // not offered in the settings tabs either
  });

  test('375 / 1024 / 1440: no sideways scroll, dialogs fit, axe clean on every tab and the editor', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await seedDeliveries(ws.id);
    await alice.post(`/v1/workspaces/${ws.id}/notification-templates`, { key: 'n'.repeat(40), channel: 'email', name: 'N'.repeat(80), subject: 'Order {{order_id}}', body: 'Hi {{name}}' });
    await alice.put(`/v1/workspaces/${ws.id}/notification-preferences`, { preferences: [{ roleKey: 'member', purpose: 'digest', channel: 'email', enabled: false }] });
    await signIn(page, 'alice', 'builder');
    const check = async (label: string, width: number) => {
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
      await page.getByRole('button', { name: 'N'.repeat(80) }).click();
      await expect(page.getByTestId('template-versions')).toBeVisible();
      await check('notifications-editor', width);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('tab', { name: 'Delivery log' }).click();
      await expect(page.getByTestId('delivery-row')).toHaveCount(3);
      await check('notifications-deliveries', width);
      await page.getByRole('tab', { name: 'Role defaults' }).click();
      await expect(page.getByTestId('pref-row')).toHaveCount(1);
      await check('notifications-defaults', width);
    }
  });
  test('the template editor keeps its header and footer in view while the body scrolls', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    await alice.post(`/v1/workspaces/${ws.id}/notification-templates`, { key: 'tall_one', channel: 'email', name: 'Tall one', subject: 'Order {{order_id}}', body: 'Hi {{name}}, your {{order_id}} is ready. '.repeat(20) });
    await signIn(page, 'alice', 'builder');
    for (const [width, height] of [[375, 600], [1440, 700]]) {
      await page.setViewportSize({ width, height });
      await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
      await page.getByRole('button', { name: 'Tall one' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByTestId('template-versions')).toBeVisible();
      await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished))); // the sheet slides in at 375
      const m = await dialog.evaluate((el) => {
        const body = el.querySelector('[data-slot=dialog-body]') as HTMLElement;
        const footer = el.querySelector('[data-slot=dialog-footer]') as HTMLElement;
        const header = el.querySelector('[data-slot=dialog-header]') as HTMLElement;
        return { bodyScrolls: body.scrollHeight > body.clientHeight, dialogScrolls: el.scrollHeight > el.clientHeight + 1, footerBottom: footer.getBoundingClientRect().bottom, headerTop: header.getBoundingClientRect().top, vh: window.innerHeight };
      });
      expect(m.bodyScrolls, `body scrolls @${width}`).toBe(true);
      expect(m.dialogScrolls, `dialog itself does not scroll @${width}`).toBe(false);
      expect(m.footerBottom, `footer in view @${width}`).toBeLessThanOrEqual(m.vh);
      expect(m.headerTop, `header in view @${width}`).toBeGreaterThanOrEqual(0);
      await dialog.locator('[data-slot=dialog-body]').evaluate((e) => (e.scrollTop = e.scrollHeight));
      await expect(dialog.getByTestId('template-publish')).toBeInViewport();
      const dir = process.env.WB_SHOTS_DIR;
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, `template-editor-body-${width}.png`) });
      }
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
  });
  test('an untouched published template: Preview and Publish do not create versions; closing with edits asks first', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    const t = await alice.post<NotificationTemplateDetail>(`/v1/workspaces/${ws.id}/notification-templates`, { key: 'plain_one', channel: 'sms', name: 'Plain one', body: 'Hello {{name}}' });
    await alice.post(`/v1/workspaces/${ws.id}/notification-templates/${t.id}/publish`);
    const versions = async () => (await alice.get<NotificationTemplateDetail>(`/v1/workspaces/${ws.id}/notification-templates/${t.id}`)).versions.map((v) => `${v.versionNo}:${v.status}`);
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await page.getByRole('button', { name: 'Plain one' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByTestId('template-save')).toBeDisabled();
    await expect(dialog.getByTestId('template-publish')).toBeDisabled();
    await dialog.getByRole('button', { name: 'Preview' }).click();
    await expect(dialog.getByTestId('template-preview')).toContainText('Hello sample_name');
    await expect(dialog.getByTestId('template-preview')).toContainText('Rendered from v1');
    expect(await versions()).toEqual(['1:published']); // nothing was created

    // an edit enables both; closing with it unsaved asks first, and Cancel keeps the edit
    await dialog.getByTestId('template-body').fill('Hello again {{name}}');
    await expect(dialog.getByTestId('template-save')).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toContainText('Discard your changes?');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog.getByTestId('template-body')).toHaveValue('Hello again {{name}}');
    await dialog.locator('[data-slot=button]', { hasText: 'Close' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await versions()).toEqual(['1:published']);
  });

  test('failure paths: duplicate key, a draft changed elsewhere, a delete the server refuses, a rule for a deleted role, load and save errors', async ({ page }) => {
    const { alice, ws } = await makeWorkspace();
    const api = `/v1/workspaces/${ws.id}`;
    const mk = (key: string) => alice.post<NotificationTemplateDetail>(`${api}/notification-templates`, { key, channel: 'sms', name: key, body: 'x' });
    await mk('taken_key');
    const stale = await mk('stale_one');
    const doomed = await mk('doomed_one');
    await alice.put(`${api}/roles/temp_role`, { name: 'Temp role', description: null, permissions: [] });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await expect(page.getByTestId('template-row')).toHaveCount(3);

    // duplicate key: said on the key field, the dialog stays
    await page.getByRole('button', { name: 'New template' }).first().click();
    const create = page.getByRole('dialog');
    await create.getByRole('combobox', { name: 'Channel' }).click();
    await page.getByRole('option', { name: 'SMS' }).click();
    await create.getByTestId('template-name').fill('Again');
    await create.getByTestId('template-key').fill('taken_key');
    await create.getByTestId('template-body').fill('x');
    await create.getByTestId('template-save').click();
    await expect(create.getByText('That key is already taken')).toBeVisible();
    await create.getByTestId('template-key').fill('another_key');
    await expect(create.getByText('That key is already taken')).toHaveCount(0); // cleared by editing
    await page.keyboard.press('Escape');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();

    // the draft changed elsewhere after this editor opened: publish stops and says so, nothing is published
    await page.getByRole('button', { name: 'stale_one' }).click();
    await expect(page.getByTestId('template-versions')).toBeVisible();
    await alice.put(`${api}/notification-templates/${stale.id}/draft`, { body: 'changed elsewhere' });
    await page.getByTestId('template-publish').click();
    await expect(page.getByText(/changed while you were editing/)).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect((await alice.get<NotificationTemplateDetail>(`${api}/notification-templates/${stale.id}`)).versions.map((v) => v.status)).toEqual(['draft']);

    // delete of a template that was published meanwhile: the server refuses (409), the editor stays and says why
    await page.getByRole('button', { name: 'doomed_one' }).click();
    await expect(page.getByTestId('template-versions')).toBeVisible();
    await alice.post(`${api}/notification-templates/${doomed.id}/publish`);
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText(/conflicts with the current state/)).toBeVisible();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('dialog').locator('[data-slot=button]', { hasText: 'Close' }).click();

    // a rule for a role deleted after the form loaded: refused (422), nothing is listed
    await page.getByRole('tab', { name: 'Role defaults' }).click();
    await page.getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: 'Temp role' }).click();
    await alice.del(`${api}/roles/temp_role`);
    await page.getByTestId('pref-purpose').fill('order_update');
    await page.getByRole('button', { name: 'Switch off' }).click();
    await expect(page.getByText('Some fields are invalid')).toBeVisible();
    await expect(page.getByTestId('pref-row')).toHaveCount(0);

    // a rule that saves, then a switch whose save fails: the toast says so and the switch goes back to the server's value
    await page.getByRole('combobox', { name: 'Role' }).click();
    await page.getByRole('option', { name: 'Member' }).click();
    await page.getByRole('button', { name: 'Switch off' }).click();
    const sw = page.getByTestId('pref-row').getByRole('switch');
    await expect(sw).not.toBeChecked();
    await page.route('**/notification-preferences', (route) => (route.request().method() === 'PUT' ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'boom' }) }) : route.continue()));
    await sw.click();
    await expect(page.getByText('Something went wrong')).toBeVisible();
    await expect(sw).not.toBeChecked();
    await page.unroute('**/notification-preferences');

    // the template list failing to load is said, not shown as "no templates"
    await page.route('**/notification-templates', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'boom' }) }));
    await page.reload();
    await expect(page.getByText("Couldn't load templates")).toBeVisible();
  });
});
