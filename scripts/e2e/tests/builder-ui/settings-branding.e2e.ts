import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { WorkspaceDTO } from '@wb/types';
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
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
  });
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

test.describe('[builder-ui] settings: branding theme (UX-T1) @core', () => {
  for (const width of [1440, 1024, 375]) test(`save the Sample look, refuse low contrast, keep the other branding fields @${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Brand ${uniqueKey('w').slice(-7)}` });
    await alice.patch(`/v1/workspaces/${ws.id}`, { settings: { branding: { displayName: 'Sample', primaryColor: '#4318ff' } } });

    await signIn(page, 'alice', 'builder');
    await page.goto(`${BUILDER()}/w/${ws.slug}/settings/branding`);
    await expect(page.getByTestId('branding-form')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Branding' })).toBeVisible();

    // a pale text colour is refused with the contrast rule, and nothing is sent
    await page.getByLabel('Text colour').fill('#999999');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText(/Too light on white cards/)).toBeVisible();
    const still = await alice.get<WorkspaceDTO>(`/v1/workspaces/${ws.id}`);
    expect(still.settings.branding).toEqual({ displayName: 'Sample', primaryColor: '#4318ff' });

    await page.getByLabel('Text colour').fill('#4B465C');
    await page.getByLabel('Page background').fill('#f4f7fe');
    await page.getByLabel('Font').click();
    await page.getByRole('option', { name: 'DM Sans' }).click();
    await page.getByLabel('From', { exact: true }).fill('#868cff');
    await page.getByLabel('To', { exact: true }).fill('#4318ff');
    await expect(page.getByTestId('theme-contrast')).toContainText(':1');
    await page.waitForTimeout(500);
    await axeAndShot(page, 'branding-form', width);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Branding saved')).toBeVisible();

    const saved = await alice.get<WorkspaceDTO>(`/v1/workspaces/${ws.id}`);
    expect(saved.settings.branding).toEqual({
      displayName: 'Sample',
      primaryColor: '#4318ff',
      textColor: '#4b465c',
      pageBackground: '#f4f7fe',
      font: 'dm_sans',
      gradient: { from: '#868cff', to: '#4318ff' },
    });

    // the server refuses what the form would also refuse (a direct write)
    await expect(alice.patch(`/v1/workspaces/${ws.id}`, { settings: { branding: { pageBackground: '#9c98c4' } } })).rejects.toMatchObject({ status: 422 });

    await page.reload();
    await expect(page.getByLabel('Page background')).toHaveValue('#f4f7fe');
    await expect(page.getByLabel('Font')).toContainText('DM Sans');
  });
});
