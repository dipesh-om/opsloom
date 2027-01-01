import { expect, test } from '@playwright/test';
import type { ModuleDTO, TableDTO, WorkflowDTO, WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';

// Config as code, Task 27: a locked workspace says where its configuration is managed from and the table designer refuses edits;
// an owner's break-glass unlock changes the banner and brings the edit controls back. Own throwaway workspace, so nothing to clean up.
const WIDTHS = [1440, 1024, 375] as const;

test.describe('[builder-ui] config lock banner @core', () => {
  test('locked workspace shows the banner and disables Save in the table designer', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Lock ws ${uniqueKey('w').slice(-7)}` });
    const mod = await alice.post<ModuleDTO>(`/v1/workspaces/${ws.id}/modules`, { key: uniqueKey('e2e_m'), name: 'Lock module' });
    const table = await alice.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Lock table' });
    await signIn(page, 'alice', 'builder');
    const designer = `${process.env.BUILDER_URL}/w/${ws.slug}/tables/${table.id}`;

    await page.goto(designer);
    await expect(page.getByTestId('config-lock-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add column' })).toBeVisible();

    await alice.post(`/v1/workspaces/${ws.id}/config/lock`, { mode: 'locked' });
    await page.goto(designer);
    const banner = page.getByTestId('config-lock-banner');
    await expect(banner).toHaveAttribute('data-state', 'locked');
    await expect(banner).toContainText('Managed from git');
    await expect(banner).toContainText('Changes go through a reviewed deploy.');
    await expect(page.getByRole('button', { name: 'Add column' })).toHaveCount(0);
    // the workflow list and the workspace settings are read-only too
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/workflows`);
    await expect(banner).toHaveAttribute('data-state', 'locked');
    await expect(page.getByRole('button', { name: 'New workflow' })).toHaveCount(0);
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/settings/workspace`);
    await expect(page.getByLabel('Name')).toBeDisabled();
    await expect(page.getByTestId('workspace-form').getByRole('button', { name: 'Save' })).toBeDisabled();

    await alice.post(`/v1/workspaces/${ws.id}/config/unlock`, { minutes: 5, reason: 'fictional urgent fix' });
    await page.goto(designer);
    await expect(banner).toHaveAttribute('data-state', 'unlocked');
    await expect(banner).toContainText('edits will show as drift.');
    await expect(banner).not.toContainText('fictional urgent fix');
    await expect(page.getByRole('button', { name: 'Add column' })).toBeVisible();
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/workflows`);
    await expect(page.getByRole('button', { name: 'New workflow' }).first()).toBeVisible();
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/settings/workspace`);
    await expect(page.getByLabel('Name')).toBeEnabled();
  });

  test('the workflow editor drops its editing actions while locked and brings them back on unlock', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Lock wf ${uniqueKey('w').slice(-7)}` });
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key: uniqueKey('e2e_lk'), name: 'Locked editor' });
    const v1 = wf.versions[0]!.id;
    await alice.post(`/v1/workflow-versions/${v1}/states`, { key: 'open', name: 'Open', kind: 'normal' });
    await alice.post(`/v1/workflow-versions/${v1}/publish`, {});
    await alice.post(`/v1/workflows/${wf.id}/draft`, {}); // a v2 draft: the editing actions show
    await signIn(page, 'alice', 'builder');
    await page.setViewportSize({ width: 1440, height: 900 });
    const editor = `${process.env.BUILDER_URL}/w/${ws.slug}/workflows/${wf.id}`;
    const header = page.locator('[data-slot=page-header]');
    const editing = ['Publish'];
    const moreEditing = ['Add state', 'Add transition']; // under More since the canvas change
    const inMore = async () => { await page.getByRole('button', { name: 'More actions' }).click(); };

    await page.goto(editor);
    await expect(page.getByTestId('version-status')).toHaveText('v2 · draft');
    for (const name of editing) await expect(header.getByRole('button', { name, exact: true })).toBeVisible();
    await inMore();
    for (const name of moreEditing) await expect(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');

    await alice.post(`/v1/workspaces/${ws.id}/config/lock`, { mode: 'locked' });
    await page.goto(editor);
    await expect(page.getByTestId('config-lock-banner')).toHaveAttribute('data-state', 'locked');
    await expect(page.getByTestId('version-status')).toHaveText('v2 · draft');
    for (const name of editing) await expect(header.getByRole('button', { name, exact: true })).toHaveCount(0);
    await inMore();
    for (const name of moreEditing) await expect(page.getByRole('menuitem', { name, exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('save-template')).toHaveCount(0);

    await alice.post(`/v1/workspaces/${ws.id}/config/unlock`, { minutes: 5, reason: 'fictional editor check' });
    await page.goto(editor);
    for (const name of editing) await expect(header.getByRole('button', { name, exact: true })).toBeVisible();
    await inMore();
    for (const name of moreEditing) await expect(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
  });

  test('the controls close again when the unlock window ends (the clock, no reload)', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Lock clock ${uniqueKey('w').slice(-7)}` });
    await alice.post(`/v1/workspaces/${ws.id}/config/lock`, { mode: 'locked' });
    await alice.post(`/v1/workspaces/${ws.id}/config/unlock`, { minutes: 1, reason: 'fictional clock check' });
    await signIn(page, 'alice', 'builder');
    await page.clock.install();
    await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/settings/workspace`);
    await expect(page.getByTestId('config-lock-banner')).toHaveAttribute('data-state', 'unlocked');
    await expect(page.getByLabel('Name')).toBeEnabled();
    await page.clock.fastForward('02:00');
    await expect(page.getByTestId('config-lock-banner')).toHaveAttribute('data-state', 'locked');
    await expect(page.getByLabel('Name')).toBeDisabled();
  });

  test('the banner passes axe and fits at 1440, 1024 and 375', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Lock shots ${uniqueKey('w').slice(-7)}` });
    await alice.post(`/v1/workspaces/${ws.id}/config/lock`, { mode: 'locked' });
    await signIn(page, 'alice', 'builder');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/settings/workspace`);
      await expect(page.getByTestId('config-lock-banner')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll @${width}`).toBe(true);
      await axeAndShot(page, 'config-lock-banner-locked', width, [['main'], ['[data-testid=config-lock-banner]']]);
    }
    await alice.post(`/v1/workspaces/${ws.id}/config/unlock`, { minutes: 5, reason: 'fictional screenshot' });
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${process.env.BUILDER_URL}/w/${ws.slug}/settings/workspace`);
      await expect(page.getByTestId('config-lock-banner')).toHaveAttribute('data-state', 'unlocked');
      await axeAndShot(page, 'config-lock-banner-unlocked', width, [['main'], ['[data-testid=config-lock-banner]']]);
    }
  });
});
