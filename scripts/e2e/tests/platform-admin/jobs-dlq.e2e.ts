import { expect, test } from '@playwright/test';
import { signIn } from '../../support/auth';
import { adminSql } from '../../support/db';
import { WORKSPACE } from '../../support/api';
import { emailFor } from '../../support/tenant';

// Task 14 / D8: jobs and dead letters in the console (admin, :3005). quinn = platform_admin, vera = platform_viewer.
// Needs /v1/platform/jobs* and /v1/platform/queues* (Task 8) on the API under test.
const REASON = 'e2e retry check, safe to ignore';

test.describe('[platform-admin] jobs and dead letters @full', () => {
  test('dead jobs of two workspaces are listed; bulk retry moves them to pending', async ({ page }) => {
    const slug = `e2e-jobs-${Date.now().toString(36)}`;
    const [other] = await adminSql<{ id: string }>(
      `insert into public.workspaces (name, slug, key, owner_id) select 'E2E jobs', $1, replace($1, '-', '_'), id from identity.users where email = $2 returning id`,
      [slug, emailFor('alice')],
    );
    // a routed kind: retry looks the queue up (unknown kinds are refused); the unique idempotency key tells the rows apart
    const kind = 'webhook';
    const tag = `e2e.dead.${Date.now().toString(36)}`;
    const ids: string[] = [];
    try {
      for (const ws of [WORKSPACE.id, other.id]) {
        const [row] = await adminSql<{ id: string }>(
          `insert into public.jobs (workspace_id, kind, queue, status, phase, dead_reason, attempts, idempotency_key)
           values ($1, $2, 'wb_jobs', 'dead', 'failed', 'max_attempts', 10, $3) returning id`,
          [ws, kind, `${tag}.${ws}`],
        );
        ids.push(row.id);
      }
      await signIn(page, 'quinn', 'admin');
      await page.goto('/jobs');
      await page.getByLabel('Job kind').fill(kind);
      for (const id of ids) await expect(page.getByTestId(`job-${id}`)).toBeVisible();

      for (const id of ids) await page.getByTestId(`job-${id}`).getByRole('checkbox').check();
      await page.getByRole('button', { name: /Retry selected \(2\)/ }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toBeDisabled();
      await dialog.getByLabel('Reason').fill(REASON);
      await dialog.getByRole('button', { name: 'Retry', exact: true }).click();

      // retried: the ledger resets `attempts` (seeded 10). A live worker may pick the empty job up at once and kill it again
      // (status dead, attempts 1), so the status alone cannot tell a retry from no retry.
      await expect
        .poll(async () => (await adminSql<{ attempts: number }>(`select attempts from public.jobs where id = any($1::uuid[])`, [ids])).map((r) => r.attempts))
        .not.toContain(10);
      // every selected job was retried, none lost: the row count still equals the ids we seeded
      const rows = await adminSql<{ id: string }>(`select id from public.jobs where id = any($1::uuid[])`, [ids]);
      expect(rows).toHaveLength(ids.length);
    } finally {
      await adminSql(`delete from public.jobs where id = any($1::uuid[])`, [ids]);
      await adminSql(`delete from public.workspaces where id = $1`, [other.id]);
    }
  });

  test('a viewer sees no retry, replay or discard buttons', async ({ page }) => {
    await signIn(page, 'vera', 'admin');
    await page.goto('/jobs');
    await expect(page.getByRole('table', { name: 'Queues' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Retry selected/ })).toHaveCount(0);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await page.goto('/jobs/dlq');
    await expect(page.getByRole('heading', { name: 'wb_dlq' })).toBeVisible();
    for (const name of ['Replay', 'Discard']) await expect(page.getByRole('button', { name })).toHaveCount(0);
  });
});
