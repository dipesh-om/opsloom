import { expect, test } from '@playwright/test';
import type { RunDTO, StateDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { adminSql } from '../../support/db';
import { runCronJob } from '../../support/time';
import { currentTier, tenantFor } from '../../support/tenant';

// SP3-00 R9-4: the workflow's SLA page lists the runs that wait on a state timer, per state, with the server's verdict.
const WS = tenantFor(currentTier()).slug;

/**
 * Arms the run's live timer `armedAgoMin` minutes ago and due `dueInMin` minutes from now (negative = late). A timer that is already
 * due is set `enqueued`, the state the minute sweep (`private.enqueue_due_timers`) gives it: the sweep then leaves it alone, so it
 * stays a live late timer instead of being fired (and dropped from the list) whenever a tick lands during the test.
 */
const shift = (runId: string, armedAgoMin: number, dueInMin: number) =>
  adminSql(
    `update run_timers set created_at = now() - make_interval(mins => $2), due_at = now() + make_interval(mins => $3),
       status = case when $3::int < 0 then 'enqueued' else status end
     where run_id = $1 and status in ('pending','enqueued')`,
    [runId, armedAgoMin, dueInMin],
  );

test.describe('[builder-ui] workflow SLA page @core', () => {
  for (const width of [1440, 1024, 375]) {
    test(`runs are told apart as late, at risk and on track, per state, and filter @${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const api = await platformAs('alice');
      // the seeded workspace's data schema has no grants until it holds a table (a first standalone run 500s otherwise)
      const mod = await api.post<{ id: string }>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E sla ${uniqueKey('m').slice(-6)}` });
      await api.post(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Sla grants' });
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_sla'), name: `Sla ${uniqueKey('n').slice(-6)}` });
      const v = wf.versions.find((x) => x.status === 'draft')!.id;
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${v}`);
      const start = graph.states.find((s) => s.kind === 'initial')!;
      const done = graph.states.find((s) => s.kind === 'final')!;
      const review = await api.post<StateDTO>(`/v1/workflow-versions/${v}/states`, { key: 'review', name: 'Review', kind: 'normal' });
      await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'send', name: 'Send', fromStateKey: start.key, toStateKey: review.key });
      await api.post(`/v1/workflow-versions/${v}/transitions`, { key: 'wrap_up', name: 'Wrap up', fromStateKey: review.key, toStateKey: done.key });
      await api.post(`/v1/workflow-versions/${v}/timers`, { stateKey: start.key, key: 'first', afterMinutes: 60, businessHours: false, action: 'notify', transitionKey: null, roles: [] });
      await api.post(`/v1/workflow-versions/${v}/timers`, { stateKey: review.key, key: 'second', afterMinutes: 120, businessHours: false, action: 'notify', transitionKey: null, roles: [] });
      expect((await api.post<{ ok: boolean }>(`/v1/workflow-versions/${v}/validate`)).ok).toBe(true);
      await api.post(`/v1/workflow-versions/${v}/publish`);
      const late = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      const ok = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      const risk = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      await api.post(`/v1/runs/${risk.id}/transitions/send`, { input: {} });
      await shift(late.id, 60, -5);
      await shift(ok.id, 10, 50);
      await shift(risk.id, 100, 10);
      // the system scheduler ticks every minute (here: now, and again when the page is up): a timer that is already due must not
      // leave the list on a tick, as it did when the tick landed between this setup and the assertions
      await runCronJob('wb_due_timers');

      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/workflows/${wf.id}/sla`);
      const row = (id: string) => page.locator(`[data-testid=sla-row][data-run-id="${id}"]`);
      await expect(page.getByTestId('sla-row')).toHaveCount(3);
      await expect(row(late.id).getByTestId('sla-chip')).toHaveText('Late');
      await expect(row(late.id)).toContainText(/late by [5-9] min/);
      await expect(row(risk.id).getByTestId('sla-chip')).toHaveText('At risk');
      await expect(row(ok.id).getByTestId('sla-chip')).toHaveText('On track');
      // grouped by state: two runs wait in the first state, one in Review
      await expect(page.locator(`[data-testid=sla-state][data-state="${start.key}"] [data-testid=sla-row]`)).toHaveCount(2);
      await expect(page.locator('[data-testid=sla-state][data-state="review"] [data-testid=sla-row]')).toHaveCount(1);
      await axeAndShot(page, 'workflow-sla', width, [['main']]);

      // the status filter lives in the address
      await page.getByRole('combobox', { name: 'Filter by SLA status' }).click();
      await page.getByRole('option', { name: 'Late' }).click();
      await expect(page).toHaveURL(/status=breached/);
      await expect(page.getByTestId('sla-row')).toHaveCount(1);
      await expect(row(late.id)).toBeVisible();
      await page.getByRole('combobox', { name: 'Filter by SLA status' }).click();
      await page.getByRole('option', { name: 'Any status' }).click();
      await expect(page.getByTestId('sla-row')).toHaveCount(3);
      await page.getByRole('combobox', { name: 'Filter by state' }).click();
      await page.getByRole('option', { name: 'Review', exact: true }).click();
      await expect(page).toHaveURL(/state=review/);
      await expect(page.getByTestId('sla-row')).toHaveCount(1);
      await expect(row(risk.id)).toBeVisible();

      // a row links to its run
      await row(risk.id).getByRole('link', { name: /Run #/ }).click();
      await expect(page).toHaveURL(new RegExp(`/runs/${risk.id}`));
    });
  }
});
