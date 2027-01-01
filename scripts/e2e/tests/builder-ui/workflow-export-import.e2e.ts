import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO, WorkspaceDTO } from '@wb/types';
import { clickHeaderAction } from '../../support/header-actions';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const BUILDER = () => envUrl('BUILDER_URL');

async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: [[document.querySelector('[role=dialog]') ? '[role=dialog]' : 'body']], exclude: [['[data-sonner-toaster]']] }, // the shell behind a modal is dimmed and not ours; toasts fade in
       { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.describe('[builder-ui] workflow export / import (SP-T4) @core', () => {
  for (const width of [1440, 1024, 375]) test(`export a version to a file, import it as a new workflow, see what is left to fill in @${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Xfer ${uniqueKey('w').slice(-7)}` });
    const key = uniqueKey('e2e_xfer');
    const wf = await alice.post<WorkflowDTO>(`/v1/workspaces/${ws.id}/workflows`, { key, name: 'Transfer me' });

    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows/${wf.id}`);
    const download = page.waitForEvent('download');
    // the header actions must not push the page sideways, even at phone width
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await clickHeaderAction(page, 'Export');
    const file = await download;
    expect(file.suggestedFilename()).toBe(`${key}-v1.workflow.json`);
    const text = fs.readFileSync((await file.path())!, 'utf8');
    expect(JSON.parse(text)).toMatchObject({ format: 'wb.workflow', formatVersion: 1, workflow: { key, name: 'Transfer me' } });

    await page.goto(`${BUILDER()}/w/${ws.slug}/workflows`);
    await clickHeaderAction(page, 'Import');
    const dialog = page.getByRole('dialog');
    // a file that is not an export is refused before anything is sent
    await page.getByLabel('Or paste the file’s text').fill('{"hello":1}');
    await expect(dialog.getByRole('alert')).toContainText('not a workflow export');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
    await axeAndShot(page, 'import-refused', width);

    await page.getByLabel('Or paste the file’s text').fill(text);
    // the key is taken: say so, and let the author change it
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog).toContainText('already exists');
    await dialog.getByLabel('Key', { exact: true }).fill(`${key}_copy`);
    await dialog.getByLabel('Name', { exact: true }).fill('Transfer me (copy)');
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(page.getByTestId('import-result')).toContainText('Imported “Transfer me (copy)”');
    await axeAndShot(page, 'import-done', width);

    await page.getByRole('link', { name: 'Open workflow' }).click();
    await expect(page.getByTestId('version-status')).toHaveText('v1 · draft');
  });
});
