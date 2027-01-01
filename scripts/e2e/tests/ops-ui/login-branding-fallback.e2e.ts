import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { settled } from '../../support/axe-shot';

// CE-A2 UI: the ops login page renders with the default look when the branding lookup gives nothing usable (here the
// slug names no workspace, so the lookup answers 404 on any tier; a 429 takes the same path, covered by the unit test).
const axeSource = () => fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

test.describe('[ops-ui] branded login fallback (CE-A2) @core', () => {
for (const width of [1280, 375]) {
  test(`login page keeps default branding when the lookup yields none @${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    await page.goto(`/login?next=${encodeURIComponent('/no-such-workspace-e2e/')}`);
    await expect(page.getByRole('heading', { name: 'Sign in to Opsloom' })).toBeVisible();
    await expect(page.getByLabel('Email')).toBeVisible();
    await settled(page);
    await page.evaluate(axeSource());
    const violations = await page.evaluate(async () => {
      const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
      const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
      return r.violations.map((v) => v.id);
    });
    expect(violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    const dir = process.env.WB_SHOTS_DIR;
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: path.join(dir, `login-default-${width}.png`) });
    }
  });
}
});
