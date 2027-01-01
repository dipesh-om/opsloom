import { expect, test } from '@playwright/test';
import type { EmitterInput, RunDTO, WorkflowDTO } from '@wb/types';
import { PlatformHttpError } from '@wb/core/platform/client';
import { signIn } from '../../support/auth';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { envUrl } from '../../support/urls';

// Platform e2e scenario D (coordinator plan e2e-builder-platform.md): runs. A standalone workflow (Start → Done) is
// published, a run is started from the builder, driven through its transition, and the run detail, the Events page and
// the stored run agree. A transition on a finished run is refused with a message and writes nothing. Dead-job retry and
// cancel are covered in runs-events.e2e.ts.
const WS = WORKSPACE.slug;

const MOCKS = envUrl('MOCKS_URL');
// a run only leaves events when the workflow has an emitter: a webhook on entering the start state
const hook: EmitterInput = {
  emitOn: 'state_enter',
  stateKey: 'start',
  target: 'webhook',
  config: { url: `${MOCKS}/dl-verify` },
  condition: null,
  payloadMapping: {},
  retry: { max: 3, backoff: 'fixed', baseSeconds: 1 },
  onFailure: null,
  writeBack: null,
  transform: null,
  enabled: true,
};

async function publishedStandalone(label: string, emitters: EmitterInput[] = []) {
  const api = await platformAs('alice');
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_d'), name: `${label} ${uniqueKey('n').slice(-6)}` });
  const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
  for (const e of emitters) await api.post(`/v1/workflow-versions/${draftId}/emitters`, e);
  const report = await api.post<{ ok: boolean; problems: unknown[] }>(`/v1/workflow-versions/${draftId}/validate`);
  expect(report.ok, JSON.stringify(report.problems)).toBe(true);
  await api.post(`/v1/workflow-versions/${draftId}/publish`);
  return { api, wf };
}

test.describe('[builder-ui] platform D: runs @core', () => {
  test('D1 start from the builder, fire its transition, see the timeline, the Events page and the stored run agree', async ({ page }) => {
    const { api, wf } = await publishedStandalone('D1 run', [hook]);
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs?workflow=${wf.id}`);
    await page.getByRole('button', { name: 'Start run', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Start a run' });
    await dialog.getByRole('combobox', { name: 'Workflow', exact: true }).click();
    await page.getByRole('option', { name: wf.name, exact: true }).click();
    await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
    const row = page.getByTestId('run-row').first();
    await expect(row.getByTestId('run-status')).toHaveText('Running', { timeout: 20_000 });
    const run = (await api.get<{ items: RunDTO[] }>(`/v1/workspaces/${WS}/runs`, { workflow: wf.id })).items[0]!;
    expect(run.status, 'stored status').toBe('running');

    // drive the run through its only transition
    const available = await api.get<{ key: string }[]>(`/v1/runs/${run.id}/available-transitions`);
    expect(available.map((t) => t.key), 'finish is offered').toContain('finish');
    await api.post(`/v1/runs/${run.id}/transitions/finish`, { input: {} });
    const after = await api.get<RunDTO>(`/v1/runs/${run.id}`);
    expect(after.status, 'stored status after the transition').toBe('completed');

    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${run.id}`);
    await expect(page.getByTestId('run-status')).toHaveText('Completed', { timeout: 20_000 });
    const entries = page.getByTestId('run-timeline').getByTestId('timeline-entry');
    await expect(entries.first()).toContainText('Started');
    expect(await entries.count(), 'the timeline lists the start and the transition').toBeGreaterThanOrEqual(2);
    await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toHaveCount(0);

    // the Events page, filtered to this run, lists its events and links back
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/events?run=${run.id}`);
    await expect.poll(async () => (await api.get<{ items: unknown[] }>(`/v1/workspaces/${WS}/events`, { run: run.id })).items.length, { message: 'the run has stored events', timeout: 30_000 }).toBeGreaterThan(0);
    await page.reload();
    const events = page.getByTestId('event-row');
    await expect(events.first()).toBeVisible({ timeout: 20_000 });
    const types = await events.locator('td:nth-child(2)').allInnerTexts();
    expect(types.length, 'events for this run').toBeGreaterThan(0);
    await expect(events.first().getByRole('link')).toHaveAttribute('href', new RegExp(`/runs/${run.id}$`));
    // an id that is not a run id is called out, not silently dropped
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/events?run=not-an-id`);
    await expect(page.getByRole('alert').filter({ hasText: 'not a run id' })).toBeVisible();
  });

  test('D2 a transition on a finished run is refused with a message and nothing is written', async ({ page }) => {
    const { api, wf } = await publishedStandalone('D2 blocked');
    const run = await api.post<RunDTO>(`/v1/workflows/${wf.id}/runs`, { input: {} });
    await api.post(`/v1/runs/${run.id}/transitions/finish`, { input: {} });
    const before = await api.get<RunDTO>(`/v1/runs/${run.id}`);
    const refused = await api.post(`/v1/runs/${run.id}/transitions/finish`, { input: {} }).catch((e: unknown) => e);
    expect(refused, 'the second fire is refused').toBeInstanceOf(PlatformHttpError);
    const err = refused as PlatformHttpError;
    expect([409, 422], `status ${err.status} ${err.code}`).toContain(err.status);
    expect(err.message.length, 'the refusal says why').toBeGreaterThan(8);
    expect((await api.get<RunDTO>(`/v1/runs/${run.id}`)).status).toBe(before.status);
    // an unknown transition key is also refused, not a 500
    const unknown = await api.post(`/v1/runs/${run.id}/transitions/nope`, { input: {} }).catch((e: unknown) => e);
    expect((unknown as PlatformHttpError).status).toBeLessThan(500);

    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${run.id}`);
    await expect(page.getByTestId('run-status')).toHaveText('Completed');
  });
});
