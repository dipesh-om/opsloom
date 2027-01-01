import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { RunDTO, WorkflowDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { adminSql } from '../../support/db';
import { emailFor } from '../../support/tenant';
import { envUrl } from '../../support/urls';

// SP1-06 slice 2: a workflow trigger (a `notify` emitter, channel email) sends mail; Mailpit receives it and the delivery log says Sent.
// Needs the mail stack (`MAILPIT_URL`); verify does not run it, so it skips without one.

const BUILDER = () => envUrl('BUILDER_URL');
const MAILPIT = () => (process.env.MAILPIT_URL ?? '').replace(/\/+$/, '');

const mailpitHits = async (to: string, subject: string): Promise<{ Subject: string }[]> => {
  const r = await fetch(`${MAILPIT()}/api/v1/search?query=${encodeURIComponent(`to:"${to}" subject:"${subject}"`)}&limit=50`);
  return ((await r.json()) as { messages?: { Subject: string }[] }).messages ?? [];
};

test.describe('[builder-ui] settings: a workflow trigger sends mail that is delivered (SP1-06 slice 2) @core', () => {
  for (const width of [1440, 1024, 375]) test(`a notify emitter mails the member; Mailpit gets it; the log says Sent @${width}`, async ({ page }) => {
    test.skip(!MAILPIT(), 'MAILPIT_URL (this stack) is not set');
    test.setTimeout(180_000);
    const alice = await platformAs('alice');
    const email = emailFor('alice');
    const [{ id: userId }] = (await adminSql(`select id from identity.users where email = $1`, [email])) as { id: string }[];
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Mail ${uniqueKey('w').slice(-7)}` });
    // a fresh workspace's data schema has no grants until it holds a table (a first run 500s otherwise)
    const mod = await alice.post<{ id: string }>(`/v1/workspaces/${ws.id}/modules`, { key: uniqueKey('e2e_m'), name: 'Mail grants' });
    await alice.post(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Mail grants table' });

    const subject = `Order ready ${uniqueKey('s').slice(-8)}`;
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_mail'), name: 'Mail on start' });
    const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
    await alice.post(`/v1/workflow-versions/${draftId}/emitters`, {
      emitOn: 'state_enter', stateKey: 'start', target: 'notify',
      config: { to: { kind: 'user', value: userId }, title: subject, channel: 'email' },
      condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true,
    });
    const report = await alice.post<{ ok: boolean; problems: unknown[] }>(`/v1/workflow-versions/${draftId}/validate`);
    expect(report.ok, JSON.stringify(report.problems)).toBe(true);
    await alice.post(`/v1/workflow-versions/${draftId}/publish`);
    const before = (await mailpitHits(email, subject)).length;
    await alice.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });

    // the mail reaches Mailpit with the rendered subject
    await expect.poll(async () => (await mailpitHits(email, subject)).length, { timeout: 60_000 }).toBe(before + 1);

    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/notifications`);
    await page.getByRole('tab', { name: 'Delivery log' }).click();
    const row = page.getByTestId('delivery-row').filter({ hasText: 'workflow.notify' });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Sent');
    await expect(row).not.toContainText(email); // the recipient is masked
    await expect(row).toHaveAttribute('data-status', 'sent');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    const dir = process.env.WB_SHOTS_DIR;
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: path.join(dir, `notify-delivered-${width}.png`) });
    }
  });
});
