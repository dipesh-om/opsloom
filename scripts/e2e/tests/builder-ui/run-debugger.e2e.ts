import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { EmitterInput, JobDTO, Page as ApiPage, RunDetailDTO, RunDTO, WorkflowDTO, WorkflowGraphDTO } from '@wb/types';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { adminSql } from '../../support/db';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';

// SP2-03: the run page as a debugger. A dead post-action job shows where it came from and can be retried (same job, same
// idempotency key); a past move can be replayed as a dry run (nothing written), also once the run has ended.
const WS = WORKSPACE.slug;
const MOCKS = envUrl('MOCKS_URL');

async function axeAndShot(page: Page, label: string, width: number) {
  await settled(page);
  await page.evaluate(fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
    const r = await axe.run({ include: [['main']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    return r.violations.map((v) => v.id);
  }, undefined);
  expect(violations, `${label} @${width}`).toEqual([]);
  const dir = process.env.WB_SHOTS_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${label}-${width}.png`), fullPage: true });
  }
}

/** The seeded workspace's data schema has no grants until it holds a table (a first standalone run 500s otherwise). */
async function grantSchema(api: Awaited<ReturnType<typeof platformAs>>) {
  const mod = await api.post<{ id: string }>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E dbg ${uniqueKey('m').slice(-6)}` });
  await api.post(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: 'Debugger grants' });
}

const hook: EmitterInput = {
  emitOn: 'state_enter', stateKey: 'start', target: 'webhook', config: { url: `${MOCKS}/dl-verify` }, condition: null, payloadMapping: {},
  retry: { max: 3, backoff: 'fixed', baseSeconds: 1 }, onFailure: null, writeBack: null, transform: null, enabled: true,
};

test.describe('[builder-ui] SP2-03 run debugger @full', () => {
  for (const width of [1440, 1024, 375]) {
    test(`a dead job names its origin and Retry failed step queues the same job again @${width}`, async ({ page }) => {
      const mock = await fetch(`${MOCKS}/dl-verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
      test.skip(!mock?.ok, `needs the mock APIs at ${MOCKS}`);
      const api = await platformAs('alice');
      await grantSchema(api);
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_dbg'), name: `Debugger ${uniqueKey('n').slice(-6)}` });
      const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
      await api.post(`/v1/workflow-versions/${draftId}/emitters`, hook);
      expect((await api.post<{ ok: boolean }>(`/v1/workflow-versions/${draftId}/validate`)).ok).toBe(true);
      await api.post(`/v1/workflow-versions/${draftId}/publish`);
      const run = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      const jobOf = async () => (await api.get<ApiPage<JobDTO>>(`/v1/workspaces/${WS}/jobs`, { run: run.id })).items.find((j) => j.kind === 'webhook');
      await expect.poll(async () => (await jobOf())?.status, { timeout: 30_000 }).toBe('done');
      const job = (await jobOf())!;
      await adminSql(`update public.jobs set status = 'dead', dead_reason = 'max_attempts', phase = 'failed', last_error = $2 where id = $1::uuid`, [job.id, 'e2e: gave up']);

      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${run.id}`);
      const card = page.getByTestId('run-job').first();
      await expect(card.getByTestId('job-status')).toContainText('Dead');
      await expect(card).toContainText('On entering start');
      await axeAndShot(page, 'run-debugger-dead-job', width);

      const retried = page.waitForResponse((r) => r.url().includes(`/v1/jobs/${job.id}/retry`) && r.request().method() === 'POST');
      await card.getByTestId('job-retry').click();
      expect((await retried).status()).toBe(200);
      await expect(card.getByTestId('job-status')).toContainText('Done', { timeout: 30_000 });
      await expect(card.getByTestId('job-retry')).toHaveCount(0);
      const after = (await jobOf())!;
      expect(after.id, 'the same job').toBe(job.id);
      expect(after.idempotencyKey, 'the same idempotency key').toBe(job.idempotencyKey);
    });

    test(`a connector job shows its scrubbed outcome and nothing the upstream said @${width}`, async ({ page }) => {
      const mock = await fetch(`${MOCKS}/dl-verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
      test.skip(!mock?.ok, `needs the mock APIs at ${MOCKS}`);
      const api = await platformAs('alice');
      await grantSchema(api);
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_cn'), name: `Connector ${uniqueKey('n').slice(-6)}` });
      const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
      await api.post(`/v1/workflow-versions/${draftId}/emitters`, hook);
      expect((await api.post<{ ok: boolean }>(`/v1/workflow-versions/${draftId}/validate`)).ok).toBe(true);
      await api.post(`/v1/workflow-versions/${draftId}/publish`);
      const run = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      const jobOf = async () => (await api.get<ApiPage<JobDTO>>(`/v1/workspaces/${WS}/jobs`, { run: run.id })).items.find((j) => j.kind === 'webhook');
      await expect.poll(async () => (await jobOf())?.status, { timeout: 30_000 }).toBe('done');
      const job = (await jobOf())!;
      // The page reads a connector job's outcome from its `post_action` ledger rows. Turn the finished job into a dead connector job
      // and give it three failed calls whose inputs, output and error text carry markers that must never reach the page.
      const leak = `LEAK-${uniqueKey('m').slice(-8)}`;
      await adminSql(
        `update public.jobs set kind = 'connector', status = 'dead', dead_reason = 'max_attempts', phase = 'failed', last_error = $2,
           payload = payload || '{"operation":"pay.charge"}'::jsonb, updated_at = now() where id = $1::uuid`,
        [job.id, 'e2e: gave up'],
      );
      for (let i = 0; i < 3; i++) {
        await adminSql(
          `insert into public.integration_calls (workspace_id, connector_key, operation_key, run_id, context, inputs, ok, status_code, output, error, duration_ms)
           select workspace_id, 'pay', 'charge', run_id, 'post_action', $2::jsonb, false, 502, $2::jsonb, $3, 120 from public.jobs where id = $1::uuid`,
          [job.id, JSON.stringify({ secret: leak }), leak],
        );
      }

      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${run.id}`);
      const card = page.getByTestId('run-job').first();
      await expect(card.getByTestId('job-status')).toContainText('Dead');
      const line = card.getByTestId('job-connector');
      await expect(line).toHaveAttribute('data-outcome', 'failed');
      await expect(line).toContainText('pay.charge: failed (http_502)');
      await expect(line).toContainText('3 calls');
      await expect(line).toContainText('3 failed');
      expect(await page.locator('main').innerText(), 'no payload, call input/output or upstream error text on the page').not.toContain(leak);
      await axeAndShot(page, 'run-debugger-connector-outcome', width);
    });

    test(`a past move replays as a dry run that writes nothing, also once the run has ended @${width}`, async ({ page }) => {
      const api = await platformAs('alice');
      await grantSchema(api);
      const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_rp'), name: `Replay ${uniqueKey('n').slice(-6)}` });
      const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
      const graph = await api.get<WorkflowGraphDTO>(`/v1/workflow-versions/${draftId}`);
      const start = graph.states.find((s) => s.kind === 'initial')!;
      const touch = await api.post<{ id: string }>(`/v1/workflow-versions/${draftId}/transitions`, { key: 'touch', name: 'Touch', fromStateKey: start.key, toStateKey: start.key });
      await api.patch(`/v1/transitions/${touch.id}`, { checks: [{ key: 'amount_pos', label: 'Amount', rule: { '>': [{ var: 'input.amount' }, 0] }, message: 'Amount must be positive', severity: 'block' }] });
      expect((await api.post<{ ok: boolean; problems: unknown[] }>(`/v1/workflow-versions/${draftId}/validate`)).ok).toBe(true);
      await api.post(`/v1/workflow-versions/${draftId}/publish`);
      const run = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
      await api.post(`/v1/runs/${run.id}/transitions/touch`, { input: { amount: 5 } });
      const before = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);

      await page.setViewportSize({ width, height: 900 });
      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${run.id}`);
      const entry = page.getByTestId('timeline-entry').filter({ hasText: 'Touch' });
      await expect(entry.getByTestId('timeline-step').first()).toBeVisible();
      await entry.getByTestId('replay-dry-run').click();
      const panel = page.getByTestId('dry-run-panel');
      await expect(panel.getByTestId('dry-run-input')).toHaveValue(/"amount": 5/);
      await expect(panel.getByTestId('dry-run-move')).toContainText('Touch');
      await panel.getByTestId('dry-run-go').click();
      await expect(panel.getByTestId('dry-run-outcome')).toHaveAttribute('data-kind', 'ok', { timeout: 20_000 });
      await page.waitForTimeout(500);
      await axeAndShot(page, 'run-debugger-replay', width);
      const same = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      expect(same.history.length, 'replay wrote no history').toBe(before.history.length);
      expect(same.status).toBe('running');
      await page.keyboard.press('Escape');

      // an ended run still replays: the server judges the move from the state the entry left
      await api.post(`/v1/runs/${run.id}/cancel`, { reason: 'e2e' });
      const cancelled = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      await page.reload();
      const ended = page.getByTestId('timeline-entry').filter({ hasText: 'Touch' });
      await expect(ended.getByTestId('replay-dry-run')).toBeEnabled();
      await ended.getByTestId('replay-dry-run').click();
      await expect(panel.getByTestId('dry-run-input')).toHaveValue(/"amount": 5/);
      await panel.getByTestId('dry-run-go').click();
      await expect(panel.getByTestId('dry-run-outcome')).toHaveAttribute('data-kind', 'ok', { timeout: 20_000 });
      await page.waitForTimeout(500);
      await axeAndShot(page, 'run-debugger-replay-ended', width);
      const after = await api.get<RunDetailDTO>(`/v1/runs/${run.id}`);
      expect(after.history.length, 'the replay of an ended run wrote no history').toBe(cancelled.history.length);
      expect(after.status).toBe('cancelled');
    });
  }
});
