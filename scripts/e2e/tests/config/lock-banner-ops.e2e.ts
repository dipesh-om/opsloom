import { expect, test } from '@playwright/test';
import type { WorkspaceDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';

// Config as code, Task 27: the ops shell shows the same banner (read-only for everyone there: ops edits no configuration). Own throwaway workspace.
test.describe('[ops-ui] lock banner in ops @core', () => {
  test('a locked workspace shows the banner in the ops shell, at three widths, with no axe violations', async ({ page }) => {
    const alice = await platformAs('alice');
    const ws = await alice.post<WorkspaceDTO>('/v1/workspaces', { name: `Lock ops ${uniqueKey('w').slice(-7)}` });
    await alice.post(`/v1/workspaces/${ws.id}/config/lock`, { mode: 'locked' });
    await signIn(page, 'alice', 'ops');
    for (const width of [1440, 1024, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${process.env.OPS_URL}/${ws.slug}`);
      const banner = page.getByTestId('config-lock-banner');
      await expect(banner).toHaveAttribute('data-state', 'locked');
      await expect(banner).toContainText('Changes go through a reviewed deploy.');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll @${width}`).toBe(true);
      await axeAndShot(page, 'config-lock-banner-ops', width, [['main'], ['[data-testid=config-lock-banner]']]);
    }
  });
});
