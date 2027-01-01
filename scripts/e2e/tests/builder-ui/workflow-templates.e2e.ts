import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO, WorkflowGraphDTO, WorkspaceDTO } from '@wb/types';
import { emailFor } from '../../support/tenant';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { clickHeaderAction, expectHeaderActionEnabled } from '../../support/header-actions';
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

test.describe('[builder-ui] workflow templates (SP-T4) @core', () => {
  for (const width of [1440, 1024, 375]) test(`save a workflow as a template and start a new one from it @${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Tpl ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_tpl'), name: 'Approval flow' });
    await alice.post(`/v1/workflow-versions/${wf.versions[0]!.id}/states`, { key: 'review', name: 'Review', kind: 'normal' });

    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
    await expectHeaderActionEnabled(page, 'Save as template');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await clickHeaderAction(page, 'Save as template');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Approval flow');
    await dialog.getByLabel('Description (optional)').fill('Two reviewers, then done');
    await axeAndShot(page, 'template-save', width);
    await dialog.getByRole('button', { name: 'Save template' }).click();
    await expect(page.getByText('Saved as template')).toBeVisible();
    await expect(dialog).toBeHidden();
    // the same name again is refused in the dialog
    await clickHeaderAction(page, 'Save as template');
    await dialog.getByRole('button', { name: 'Save template' }).click();
    await expect(dialog.getByRole('alert')).toContainText('already exists');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows`);
    await clickHeaderAction(page, 'From template');
    await expect(page.getByTestId('template-info')).toContainText('Two reviewers, then done');
    await expect(page.getByTestId('template-info')).toContainText('3 states');
    await dialog.getByLabel('Key', { exact: true }).fill('from_template');
    await dialog.getByLabel('Name', { exact: true }).fill('Made from the template');
    await axeAndShot(page, 'template-new', width);
    await dialog.getByRole('button', { name: 'Create workflow' }).click();
    await expect(page.getByTestId('import-result')).toContainText('Created “Made from the template”');
    await axeAndShot(page, 'template-created', width);
    await dialog.getByRole('link', { name: 'Open workflow' }).click();
    await expect(page.getByTestId('version-status')).toHaveText('v1 · draft');
    const made = (await alice.get<{ id: string; key: string }[]>(`/v1/workspaces/${ws.id}/workflows`)).find((w) => w.key === 'from_template')!;
    const full = await alice.get<WorkflowDTO>(`/v1/workflows/${made.id}`);
    expect((await alice.get<WorkflowGraphDTO>(`/v1/workflow-versions/${full.versions[0]!.id}`)).states.map((x) => x.key).sort()).toEqual(['done', 'review', 'start']);

    // deleting the template from the picker
    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows`);
    await clickHeaderAction(page, 'From template');
    await dialog.getByRole('button', { name: 'Delete template' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByTestId('no-templates')).toBeVisible();
    await axeAndShot(page, 'template-none', width);
  });

  test('a member without design_workflows does not get From template @1440', async ({ page }) => {
    test.setTimeout(180_000);
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Tpl ro ${uniqueKey('w').slice(-6)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_tpl'), name: 'Read only' });
    // mohan joins with a role that can see the workflow but not design it
    await alice.put(`/v1/workspaces/${ws.slug}/roles/viewer`, { name: 'Viewer', description: null, permissions: ['manage_forms'] });
    await alice.put(`/v1/workflows/${wf.id}/access/viewer`, { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false });
    const [r] = await alice.post<{ link: string }[]>(`/v1/workspaces/${ws.slug}/invitations`, { emails: [emailFor('mohan')], role: 'member', roleKeys: ['viewer'], attributes: {} });
    await (await platformAs('mohan')).post(`/v1/invitations/${r!.link.split('/').pop()!}/accept`);
    await signIn(page, 'mohan', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows`);
    await expect(page.getByText('Read only')).toBeVisible();
    await expect(page.getByTestId('new-from-template')).toHaveCount(0);
  });
});
