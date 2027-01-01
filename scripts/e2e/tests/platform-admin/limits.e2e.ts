import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { WORKSPACE, platformAsSeeingLimits } from '../../support/api';
import { settled } from '../../support/axe-shot';

// SP1-04: the read-only limits viewer in the console. quinn = platform_admin, vera = platform_viewer; both hold view_platform.

/**
 * Spends alice's `api-keys` route bucket (60 per caller, refilled at 60 a minute) on revokes of a key that does not exist until the API answers 429.
 * The client must not wait out a 429 (`platformAs` does since 88dd63a68, so this probe never saw one), and the revokes go out 20 at a time:
 * one by one, a loaded server (about 150 ms a request) refills the bucket nearly as fast as they drain it.
 */
async function force429(): Promise<void> {
  const alice = await platformAsSeeingLimits('alice');
  const revoke = () =>
    alice
      .post(`/v1/workspaces/${WORKSPACE.slug}/api-keys/aaaaaaaa-0000-0000-0000-00000000dead/revoke`, { reason: 'e2e limits probe' })
      .then(() => 200, (e: { status?: number }) => e.status ?? 0);
  for (let burst = 0; burst < 6; burst++) {
    const outcomes = await Promise.all(Array.from({ length: 20 }, revoke));
    if (outcomes.includes(429)) return;
  }
  throw new Error('the API never answered 429');
}

test.describe('[platform-admin] limits @full', () => {
  test('shows the configured limits and a forced 429 within a minute', async ({ page }) => {
    // sign in first: an e2e sign-in on a test stack empties the rate buckets (E2E_CLEAR_RATE_LIMITS=1), which would wipe the bucket looked up below
    await signIn(page, 'quinn', 'admin');
    await force429();
    await page.goto('/limits');
    for (const [bucket, cap] of [['api', '600'], ['user', '300'], ['apikey', '300']] as const) {
      const row = page.getByTestId(`limit-${bucket}`);
      await expect(row).toBeVisible();
      await expect(row.getByRole('cell').nth(1)).toHaveText(cap);
      await expect(row.getByRole('cell').nth(2)).toHaveText(cap);
    }
    await expect(page.getByTestId('job-limit-concurrency').getByRole('cell').nth(1)).toHaveText('2');
    const recent = page.getByTestId('recent-429').filter({ hasText: 'api-keys' }).first();
    await expect(recent).toBeVisible();
    await expect(recent).toContainText(WORKSPACE.id);

    // Show puts the workspace into the lookup and lists its buckets, route bucket first-class, ids cut
    await recent.getByRole('button', { name: `Show buckets of ${WORKSPACE.id}` }).click();
    await expect(page.getByLabel('Workspace id')).toHaveValue(WORKSPACE.id);
    const table = page.getByRole('table', { name: 'Workspace buckets' });
    await expect(table).toBeVisible();
    await expect(table.getByTestId('bucket-row').first()).toBeVisible();
    await expect(table.getByText(/api-keys/).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Jobs' }).first()).toBeVisible();
  });

  test('a short workspace id asks for the full one; an unknown one shows the error', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    await page.goto('/limits');
    await page.getByLabel('Workspace id').fill('abc');
    await expect(page.getByText('Enter the full workspace id.')).toBeVisible();
    await page.getByLabel('Workspace id').fill('bbbbbbbb-0000-0000-0000-00000000ffff');
    await expect(page.getByRole('alert').filter({ hasText: /./ }).first()).toBeVisible();
  });

  test('a viewer can read the page', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto('/limits');
    await expect(page.getByRole('table', { name: 'Rate limits' })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Job limits' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Edit|Save|Delete|Reset)/ })).toHaveCount(0);
  });

  test('375 / 1024 / 1440: no sideways scroll, axe clean', async ({ page }) => {
    await signIn(page, 'quinn', 'admin'); // before the 429: a sign-in empties the rate buckets on a test stack
    await force429();
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto('/limits');
      await expect(page.getByRole('table', { name: 'Rate limits' })).toBeVisible();
      await expect(page.getByTestId('recent-429').first()).toBeVisible();
      await page.getByLabel('Workspace id').fill(WORKSPACE.id);
      await expect(page.getByRole('table', { name: 'Workspace buckets' })).toBeVisible();
      await settled(page);
      await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
        const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return r.violations.map((v) => v.id);
      });
      expect(violations, `@${width}`).toEqual([]);
      // narrow screens: every column of the tables is on screen, none hides in a sideways scroll
      for (const name of ['Rate limits', 'Job limits', 'Recent 429s', 'Workspace buckets']) {
        const wide = await page.getByRole('table', { name }).evaluate((t) => (t.parentElement as HTMLElement).scrollWidth - (t.parentElement as HTMLElement).clientWidth);
        expect(wide, `${name} @${width} scrolls sideways`).toBeLessThanOrEqual(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `@${width} scrolls sideways`).toBeLessThanOrEqual(0);
      const dir = process.env.WB_SHOTS_DIR;
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: path.join(dir, `limits-${width}-top.png`) });
        await page.getByRole('table', { name: 'Workspace buckets' }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(dir, `limits-${width}-buckets.png`) });
      }
    }
  });
});
