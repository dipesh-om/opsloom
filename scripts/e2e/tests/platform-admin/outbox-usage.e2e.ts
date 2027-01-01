import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from '../../support/auth';
import { WORKSPACE } from '../../support/api';
import { adminSql } from '../../support/db';
import { settled } from '../../support/axe-shot';

// SP1-07: the outbox monitor and a workspace's 30-day usage charts. The numbers are seeded straight into the tables the console reads.

const MARK = '{"e2e":"sp1-07"}';
const PEAK_ROWS = 987_654;
const utcDayLabel = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(5, 10);

let priorUsage: { day: string; rows: string }[] = [];

test.beforeAll(async () => {
  await adminSql(`delete from public.queue_outbox where message = $1::jsonb`, [MARK]);
  for (let i = 0; i < 3; i++) {
    await adminSql(`insert into public.queue_outbox (workspace_id, queue, message, state, available_at) values ($1, 'wb_platform', $2::jsonb, 'pending', now() + interval '1 hour')`, [WORKSPACE.id, MARK]);
  }
  priorUsage = await adminSql<{ day: string; rows: string }>(`select day::text, rows::text from public.inflow_usage where workspace_id = $1 and day = (now() at time zone 'utc')::date - 2`, [WORKSPACE.id]);
  await adminSql(`insert into public.inflow_usage (workspace_id, day, rows) values ($1, (now() at time zone 'utc')::date - 2, $2) on conflict (workspace_id, day) do update set rows = excluded.rows`, [WORKSPACE.id, PEAK_ROWS]);
});
test.afterAll(async () => {
  await adminSql(`delete from public.queue_outbox where message = $1::jsonb`, [MARK]);
  if (priorUsage[0]) await adminSql(`update public.inflow_usage set rows = $2 where workspace_id = $1 and day = (now() at time zone 'utc')::date - 2`, [WORKSPACE.id, priorUsage[0].rows]);
  else await adminSql(`delete from public.inflow_usage where workspace_id = $1 and day = (now() at time zone 'utc')::date - 2`, [WORKSPACE.id]);
});

async function axeClean(page: Page, width: number): Promise<void> {
  await page.waitForTimeout(500); // let colour transitions (tabs, badges) settle before axe samples them
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => `${v.id}: ${(v as unknown as { nodes: { target: string[] }[] }).nodes.map((n) => n.target.join(' ')).join(' | ')}`);
  });
  expect(violations, `@${width}`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `@${width} scrolls sideways`).toBeLessThanOrEqual(0);
}

test.describe('[platform-admin] outbox and usage @full', () => {
  test('the outbox page shows pending, dispatched and the lag of the oldest due message; the queue filter narrows it', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto('/jobs');
    await page.getByRole('link', { name: 'Outbox' }).click();
    await expect(page).toHaveURL(/\/jobs\/outbox$/);
    const row = page.getByTestId(`outbox-${WORKSPACE.slug}-wb_platform`);
    await expect(row).toBeVisible();
    const cells = row.getByRole('cell');
    await expect(cells.nth(2)).toContainText(/^\d/); // pending: at least our 3 (future-dated, so the running relay leaves them alone)
    expect(Number((await cells.nth(2).innerText()).replace(/,/g, ''))).toBeGreaterThanOrEqual(3);
    await expect(cells.nth(3)).toHaveText('-'); // not due yet: waiting, not lag (the live relay would dispatch anything due, so lag ages are covered by the integration spec)
    await expect(row.getByRole('link', { name: WORKSPACE.slug })).toHaveAttribute('href', `/workspaces/${WORKSPACE.id}`);

    await page.locator('#outbox-queue').click();
    await page.getByRole('option', { name: 'wb_jobs' }).click();
    await expect(page.getByTestId(`outbox-${WORKSPACE.slug}-wb_platform`)).toHaveCount(0);
    await page.locator('#outbox-queue').click();
    await page.getByRole('option', { name: 'wb_platform' }).click();
    await expect(page.getByTestId(`outbox-${WORKSPACE.slug}-wb_platform`)).toBeVisible();
    await expect(page.getByRole('button', { name: /Delete|Retry|Purge/ })).toHaveCount(0);
  });

  test('the Usage tab charts 30 days of rows against the quota and states the peak', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto(`/workspaces/${WORKSPACE.id}`);
    await page.getByRole('tab', { name: 'Usage' }).click();
    const rows = page.getByTestId('usage-rows');
    await expect(rows).toBeVisible();
    await expect(page.getByTestId('usage-rows-summary')).toContainText(`Peak ${PEAK_ROWS.toLocaleString('en-US')} rows at ${utcDayLabel(2)}`);
    await expect(page.getByTestId('usage-runs')).toBeVisible();
    await expect(page.getByTestId('usage-runs-summary')).toContainText(/runs/);
    await expect(page.getByTestId('usage-syncs')).toContainText('Syncs configured');
    // the chart is also a table for screen readers: 30 day rows
    await expect(rows.locator('table tbody tr')).toHaveCount(30);
  });

  test('375 / 1024 / 1440: axe clean, no sideways scroll, screenshots', async ({ page }) => {
    await signIn(page, 'quinn', 'admin');
    const dir = process.env.WB_SHOTS_DIR;
    if (dir) fs.mkdirSync(dir, { recursive: true });
    for (const width of [375, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
      await page.goto('/jobs/outbox');
      await expect(page.getByTestId(`outbox-${WORKSPACE.slug}-wb_platform`)).toBeVisible();
      await axeClean(page, width);
      if (width < 600) {
        const h = await page.getByRole('button', { name: 'Refresh' }).evaluate((b) => b.getBoundingClientRect().height);
        expect(h, 'Refresh touch target').toBeGreaterThanOrEqual(44);
      }
      if (dir) await page.screenshot({ path: path.join(dir, `outbox-${width}.png`) });

      await page.goto(`/workspaces/${WORKSPACE.id}`);
      await page.getByRole('tab', { name: 'Usage' }).click();
      await expect(page.getByTestId('usage-rows-summary')).toBeVisible();
      await axeClean(page, width);
      if (dir) await page.screenshot({ path: path.join(dir, `usage-${width}.png`), fullPage: true });
    }
  });
});
