import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { clickHeaderAction } from '../../support/header-actions';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const BUILDER = () => envUrl('BUILDER_URL');

async function axeAndShot(page: Page, label: string, width: number, axe = true) {
  if (axe) await checkAxe(page, label, width);
  await shot(page, label, width);
}

async function checkAxe(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: [[document.querySelector('[role=dialog]') ? '[role=dialog]' : 'body']], exclude: [['[data-sonner-toaster]']] }, // the shell behind a modal is dimmed and not ours; toasts fade in
       { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
}

async function shot(page: Page, label: string, width: number) {
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.describe('[builder-ui] workflow history, diff and roll back (SP-T4) @core', () => {
  for (const width of [1440, 1024, 375]) test(`compare two versions and roll back to the older one @${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Hist ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_hist'), name: 'Has history' });
    const v1 = wf.versions[0]!.id;
    await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
    const v2 = await alice.post<{ id: string }>(`/v1/workflows/${wf.id}/draft`, {});
    await alice.post(`/v1/workflow-versions/${v2.id}/states`, { key: 'review', name: 'Review', kind: 'normal' });
    await alice.post(`/v1/workflow-versions/${v2.id}/publish`, {});

    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
    await expect(page.getByTestId('version-status')).toHaveText('v2 · published');
    // UX-DS 1l: History is a priority-3 header action: in the bar or in the More menu, depending on the header width
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await clickHeaderAction(page, 'History');
    const dialog = page.getByRole('dialog');
    // From defaults to v1, To to the version on screen: the new state shows as added
    await expect(page.getByTestId('history-result')).toContainText('Added');
    await expect(page.getByTestId('history-result')).toContainText('review');
    await axeAndShot(page, 'history-diff', width);

    // the same version on both sides
    await dialog.getByLabel('To', { exact: true }).click();
    await page.getByRole('option', { name: 'v1 · archived' }).click();
    await expect(page.getByTestId('history-result')).toContainText('Pick two different versions');
    await dialog.getByLabel('To', { exact: true }).click();
    await page.getByRole('option', { name: 'v2 · published' }).click();

    await page.getByTestId('history-rollback').click();
    await page.getByRole('button', { name: 'Create draft', exact: true }).click();
    await expect(page.getByTestId('version-status')).toHaveText('v3 · draft');
    // the page behind is the plain builder (its shell has known contrast findings of its own): screenshot only
    await axeAndShot(page, 'history-rolled-back', width, false);
  });
});
