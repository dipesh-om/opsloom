import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';

/**
 * Waits until every finite animation and CSS transition has ended. axe reads the colour of text mid-fade as a blend with
 * what is behind it (color-contrast), and a page under load makes that window long. Infinite animations (spinner, skeleton
 * pulse, caret) are 'running' for good, so they are not waited for: the wait would hang until the test timeout.
 */
export async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity));
}

/** axe (WCAG 2.x A/AA) on `<main>`, then a full-page screenshot into `WB_SHOTS_DIR` when it is set; they are saved locally and never committed. */
export async function axeAndShot(page: Page, label: string, width: number, include: string[][] = [['main']]): Promise<void> {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async (inc) => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } }).axe;
    const r = await axe.run({ include: inc }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(' | ')}`);
  }, include);
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}
