import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

const OPS = () => envUrl('OPS_URL');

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

const bodyStyle = (page: Page) =>
  page.evaluate(() => {
    const s = getComputedStyle(document.body);
    return { background: s.backgroundColor, color: s.color, font: s.fontFamily };
  });

test.describe('[ops-ui] workspace theme (UX-T1) @core', () => {
  for (const width of [1440, 1024, 375]) test(`a themed workspace paints the page, a plain one keeps the defaults @${width}`, async ({ page }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    const alice = await platformAs('alice');
    const tag = uniqueKey('w').slice(-7);
    const themed = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Themed ${tag}` });
    const plain = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Plain ${tag}` });
    await alice.patch(`/v1/workspaces/${themed.id}`, {
      settings: { branding: { primaryColor: '#4318ff', textColor: '#1b254b', pageBackground: '#f4f7fe', font: 'dm_sans', gradient: { from: '#868cff', to: '#4318ff' } } },
    });

    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS()}/${themed.slug}`);
    await expect(page.getByTestId('workspace-theme')).toBeAttached();
    await page.waitForTimeout(500);
    const t = await bodyStyle(page);
    expect(t.background).toBe('rgb(244, 247, 254)');
    expect(t.color).toBe('rgb(27, 37, 75)');
    expect(t.font).toContain('DM Sans');
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary').trim())).toBe('#4318ff');
    await axeAndShot(page, 'ops-themed', width);

    await page.goto(`${OPS()}/${plain.slug}`);
    await expect(page.getByTestId('workspace-theme')).toHaveCount(0);
    const p = await bodyStyle(page);
    expect(p.background).not.toBe('rgb(244, 247, 254)');
    expect(p.font).not.toContain('DM Sans');
    await axeAndShot(page, 'ops-default', width);
  });
});
