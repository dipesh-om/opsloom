import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { EmitterInput, MemberDTO, MeDTO, ModuleDTO, RunDTO, TableDTO, TableWorkflowDTO, WorkflowDTO, JobDTO, Page as ApiPage } from '@wb/types';
import { signIn } from '../../support/auth.ts';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api.ts';
import { adminSql } from '../../support/db.ts';
import { envUrl } from '../../support/urls';
import { settled } from '../../support/axe-shot';
import { emailFor } from '../../support/tenant';

const WS = WORKSPACE.slug;
type Api = Awaited<ReturnType<typeof platformAs>>;
// Track N's mock APIs (scripts/mocks, `npm run mocks`): POST /dl-verify answers 200. The server under test must run with
// INTEGRATIONS_ALLOW_PRIVATE=true, or the webhook to this loopback address is refused as permanent (like transition-pipeline).
const MOCKS = envUrl('MOCKS_URL');
// Workflows have no delete or archive endpoint yet (gap in 02 §3), so the workflows these cases publish stay in the workspace;
// tables and modules are removed (archive, purge, delete) and started runs are cancelled.
const label = (p: string) => `${p} ${uniqueKey('n').slice(-7)}`;

/** A standalone workflow (start to done), validated and published; optionally with extra emitters added to its draft first. */
async function makeStandalone(api: Api, name: string, emitters: EmitterInput[] = []) {
  const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_rw'), name });
  const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
  for (const e of emitters) await api.post(`/v1/workflow-versions/${draftId}/emitters`, e);
  const report = await api.post<{ ok: boolean; problems: unknown[] }>(`/v1/workflow-versions/${draftId}/validate`);
  expect(report.ok, JSON.stringify(report.problems)).toBe(true);
  await api.post(`/v1/workflow-versions/${draftId}/publish`);
  return { wf, draftId };
}

/** A bound workflow on a fresh table, published, with one row. */
async function makeBound(api: Api, name: string) {
  const mod = await api.post<ModuleDTO>(`/v1/workspaces/${WS}/modules`, { key: uniqueKey('e2e_m'), name: `E2E runs ${uniqueKey('m').slice(-6)}` });
  const table = await api.post<TableDTO>(`/v1/modules/${mod.id}/tables`, { key: uniqueKey('e2e_t'), name: label('Table') });
  const binding = await api.post<TableWorkflowDTO>(`/v1/tables/${table.id}/workflows`, {
    workflowKey: uniqueKey('e2e_bw'),
    workflowName: name,
    statusColumn: { key: uniqueKey('e2e_st'), label: 'Stage' },
    startPolicy: 'manual',
    restartPolicy: 'never',
  });
  const wf = await api.get<WorkflowDTO>(`/v1/workflows/${binding.workflowId}`);
  const draftId = wf.versions.find((v) => v.status === 'draft')!.id;
  const report = await api.post<{ ok: boolean; problems: unknown[] }>(`/v1/workflow-versions/${draftId}/validate`);
  expect(report.ok, JSON.stringify(report.problems)).toBe(true);
  await api.post(`/v1/workflow-versions/${draftId}/publish`);
  const row = await api.post<{ id: string }>(`/v1/tables/${table.id}/rows`, { values: {} });
  return { mod, table, binding, wf, rowId: row.id };
}

const startStandalone = (api: Api, workflowId: string) => api.post<RunDTO>(`/v1/workflows/${workflowId}/runs`, { input: {} });

/** Removes a test's table and module. D may refuse to purge a table that still has a bound workflow, so failures are logged, not thrown. */
async function removeTable(api: Api, moduleId: string, tableId: string) {
  for (const step of [() => api.post(`/v1/tables/${tableId}/archive`), () => api.post(`/v1/tables/${tableId}/purge`), () => api.del(`/v1/modules/${moduleId}`)]) {
    await step().catch((e: unknown) => console.warn('e2e cleanup:', (e as Error).message));
  }
}

/** Best effort: cancel what a test started (workflows and tables have no delete endpoint yet, so they stay in the workspace). */
async function cancelAll(api: Api, runs: RunDTO[]) {
  for (const r of runs) await api.post(`/v1/runs/${r.id}/cancel`, {}).catch(() => {});
}

/** What the screens under test call for every case. */
const UI_BASE: [string, string][] = [
  ['/v1/workspaces/{ws}/runs', 'get'],
  ['/v1/runs/{id}', 'get'],
  ['/v1/workspaces/{ws}/workflows', 'get'],
  ['/v1/workflows/{id}', 'get'],
  ['/v1/workflow-versions/{id}', 'get'],
  ['/v1/workspaces/{ws}/members', 'get'],
  ['/v1/workspaces/{ws}/modules', 'get'],
];
const STANDALONE: [string, string][] = [
  ['/v1/workspaces/{ws}/workflows', 'post'],
  ['/v1/workflow-versions/{id}/validate', 'post'],
  ['/v1/workflow-versions/{id}/publish', 'post'],
  ['/v1/workflows/{id}/runs', 'post'],
  ['/v1/runs/{id}/cancel', 'post'],
];

test.describe('[builder-ui] runs and events @full', () => {
  // Each test skips (before creating anything) only when the server's OpenAPI document lacks an endpoint IT calls, or
  // its helpers or the screens under test do. Once they are there the test runs for real, and a regression that removes
  // one fails the `expect` in `requireEndpoints` instead of skipping. Path parameter names are ignored.
  async function requireEndpoints(extra: [string, string][]) {
    const platform = envUrl('PLATFORM_URL', 'NEXT_PUBLIC_PLATFORM_URL');
    const res = await fetch(`${platform}/v1/openapi.json`);
    expect(res.ok, 'GET /v1/openapi.json').toBe(true);
    const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
    const norm = (p: string) => p.replace(/\{[^}]+\}/g, '{}');
    const have = new Map(Object.entries(doc.paths).map(([p, m]) => [norm(p), m]));
    const missing = extra.filter(([path, method]) => !have.get(norm(path))?.[method]);
    test.skip(missing.length > 0, `Task 12 waits on Tracks D, E and N: ${missing.map(([p, m]) => `${m.toUpperCase()} ${p}`).join(', ')} not on this server yet`);
  }

  const openRuns = async (page: Page, query = '') => {
    await signIn(page, 'alice', 'builder');
    await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs${query}`);
  };

  test('a standalone run started from the builder appears live and its detail shows the timeline', async ({ page }) => {
    await requireEndpoints([...UI_BASE, ...STANDALONE]);
    const api = await platformAs('alice');
    const name = label('Live flow');
    const { wf } = await makeStandalone(api, name);
    const started: RunDTO[] = [];
    try {
      await openRuns(page, `?workflow=${wf.id}`);
      await expect(page.getByText('No runs match', { exact: true })).toBeVisible(); // the list has loaded, and is empty

      // Started from the dialog: the row appears with status Running.
      await page.getByRole('button', { name: 'Start run', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Start a run' });
      await dialog.getByRole('combobox', { name: 'Workflow', exact: true }).click();
      await page.getByRole('option', { name, exact: true }).click();
      await expect(dialog.getByText('This workflow takes no input.', { exact: true })).toBeVisible();
      await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
      await expect(dialog).toBeHidden();
      const row = page.getByTestId('run-row').first();
      await expect(row).toBeVisible();
      await expect(row.getByTestId('run-status')).toHaveText('Running');
      const first = (await api.get<ApiPage<RunDTO>>(`/v1/workspaces/${WS}/runs`, { workflow: wf.id })).items[0]!;
      started.push(first);
      await expect(row).toHaveAttribute('data-run-id', first.id);

      // A run started elsewhere shows up without a reload (realtime run_changed). Realtime starts a tenant's broadcast
      // listener lazily, so the first broadcasts after a cold start can be lost (see realtime.int-spec's warm-up). The page
      // refetches when it (re)joins, but that happens before such a loss, so nothing on the client can cover it: a further
      // run is started if the first did not arrive.
      let seen = false;
      for (let attempt = 0; attempt < 3 && !seen; attempt++) {
        started.push(await startStandalone(api, wf.id));
        try {
          await expect(page.getByTestId('run-row')).toHaveCount(started.length, { timeout: 8_000 });
          seen = true;
        } catch {
          /* try again with another run */
        }
      }
      expect(seen, 'a run started through the API appears in the list without a reload').toBe(true);

      // The detail page: timeline with the start entry; cancelling adds a Cancelled entry and flips the status.
      await page.locator(`[data-testid="run-row"][data-run-id="${first.id}"]`).getByRole('link').first().click();
      await expect(page).toHaveURL(new RegExp(`/runs/${first.id}$`));
      const timeline = page.getByTestId('run-timeline');
      await expect(timeline.getByTestId('timeline-entry').first()).toContainText('Started');
      await expect(page.getByTestId('run-status')).toHaveText('Running');
      await page.getByRole('button', { name: 'Cancel run', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: 'Cancel this run?' });
      await confirm.getByRole('button', { name: 'Cancel this run', exact: true }).click();
      await expect(page.getByTestId('run-status')).toHaveText('Cancelled');
      await expect(timeline.getByTestId('timeline-entry').last()).toContainText('Cancelled');
      // Once cancelled the run can no longer be cancelled (the button is gone).
      await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toHaveCount(0);
    } finally {
      await cancelAll(api, started);
    }
  });

  test('the runs list filters by workflow and status; a bound run links to its ops record', async ({ page }) => {
    await requireEndpoints([...UI_BASE, ...STANDALONE, ['/v1/workspaces/{ws}/me', 'get'], ['/v1/workspaces/{ws}/modules', 'post'], ['/v1/modules/{id}/tables', 'post'], ['/v1/tables/{id}/workflows', 'post'], ['/v1/tables/{id}/rows', 'post'], ['/v1/tables/{id}/rows/{rowId}/runs/{statusColumnId}', 'post'], ['/v1/tables/{id}/archive', 'post'], ['/v1/tables/{id}/purge', 'post'], ['/v1/modules/{id}', 'delete']]);
    const api = await platformAs('alice');
    const me = await api.get<MeDTO>(`/v1/workspaces/${WS}/me`);
    const standaloneName = label('Filter standalone');
    const boundName = label('Filter bound');
    const standalone = await makeStandalone(api, standaloneName);
    const bound = await makeBound(api, boundName);
    const started: RunDTO[] = [];
    try {
      const cancelled = await startStandalone(api, standalone.wf.id);
      started.push(cancelled);
      await api.post(`/v1/runs/${cancelled.id}/cancel`, { reason: 'e2e' });
      const running = await startStandalone(api, standalone.wf.id);
      started.push(running);
      const boundRun = await api.post<RunDTO>(`/v1/tables/${bound.table.id}/rows/${bound.rowId}/runs/${bound.binding.statusColumnId}`, { input: {} });
      started.push(boundRun);

      await openRuns(page);
      const rows = page.getByTestId('run-row');
      const byId = (id: string) => page.locator(`[data-testid="run-row"][data-run-id="${id}"]`);

      // Workflow filter: only that workflow's runs, in the URL.
      await page.getByRole('combobox', { name: 'Filter by workflow', exact: true }).click();
      await page.getByRole('option', { name: standaloneName, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`workflow=${standalone.wf.id}`));
      await expect(rows).toHaveCount(2);
      await expect(byId(boundRun.id)).toHaveCount(0);

      // Status filter on top: cancelled only, then running only, then none.
      await page.getByRole('combobox', { name: 'Filter by status', exact: true }).click();
      await page.getByRole('option', { name: 'Cancelled', exact: true }).click();
      await expect(page).toHaveURL(/status=cancelled/);
      await expect(rows).toHaveCount(1);
      await expect(byId(cancelled.id)).toBeVisible();
      await expect(byId(running.id)).toHaveCount(0);
      await page.getByRole('combobox', { name: 'Filter by status', exact: true }).click();
      await page.getByRole('option', { name: 'Failed', exact: true }).click();
      await expect(page.getByText('No runs match')).toBeVisible();
      await expect(rows).toHaveCount(0);

      // The filters live in the URL: a reload keeps them.
      await page.getByRole('combobox', { name: 'Filter by status', exact: true }).click();
      await page.getByRole('option', { name: 'Running', exact: true }).click();
      await expect(byId(running.id)).toBeVisible();
      await page.reload();
      await expect(page.getByRole('combobox', { name: 'Filter by status', exact: true })).toContainText('Running');
      await expect(page.getByRole('combobox', { name: 'Filter by workflow', exact: true })).toContainText(standaloneName);
      await expect(rows).toHaveCount(1);
      await expect(byId(running.id)).toBeVisible();

      // The bound run: detail links to its row in the ops app, built from ids (never from free text).
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs?workflow=${bound.wf.id}`);
      await expect(rows).toHaveCount(1);
      await rows.first().getByRole('link').first().click();
      await expect(page).toHaveURL(new RegExp(`/runs/${boundRun.id}$`));
      const link = page.getByRole('link', { name: 'Open record in ops', exact: true });
      const opsOrigin = (envUrl('OPS_URL')).replace(/\/+$/, '');
      await expect(link).toHaveAttribute('href', `${opsOrigin}/${me.workspaceId}/t/${bound.table.id}/r/${bound.rowId}`);
      // UX-DS 1k: the header actions follow the priority rule. Wide: all in the bar. Phone: the links move into More.
      const header = page.locator('[data-slot=page-header]');
      const shotDir = process.env.WB_SHOTS_DIR;
      for (const width of [1440, 1280, 1024, 375]) {
        await page.setViewportSize({ width, height: 800 });
        if (shotDir) await header.screenshot({ path: `${shotDir}/run-header-${width}.png` });
        // the primary action stays in the bar at every width, named (icon-only on a phone)
        await expect(header.getByRole('button', { name: 'Cancel run', exact: true })).toBeInViewport({ ratio: 1 });
        if (width >= 1280) {
          await expect(header.getByRole('link', { name: 'Open workflow', exact: true })).toBeInViewport({ ratio: 1 }); // all in the bar, none scrolled out
          await expect(header.getByTestId('toolbar-more')).toHaveCount(0);
        } else {
          await expect(header.getByRole('link', { name: 'Open workflow', exact: true })).toHaveCount(0);
          await expect(header.getByTestId('toolbar-more')).toBeInViewport({ ratio: 1 }); // the menu is reachable, not scrolled out of the box
        }
      }
      await expect(header.getByRole('link', { name: 'Open record in ops', exact: true })).toHaveCount(0);
      await settled(page);
      await page.evaluate(readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c?: unknown, o?: unknown) => Promise<{ violations: { id: string }[] }> } }).axe;
        const r = await axe.run('[data-slot=page-header]', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return r.violations.map((v) => v.id);
      });
      expect(violations, 'run header axe @375').toEqual([]);
      await header.getByTestId('toolbar-more').click();
      await expect(page.getByRole('menuitem', { name: 'Open record in ops' })).toBeVisible();
      await page.getByRole('menuitem', { name: 'Open workflow' }).click();
      await expect(page).toHaveURL(new RegExp(`/workflows/${bound.wf.id}`));
      await page.goBack();
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(header.getByRole('link', { name: 'Open workflow', exact: true })).toBeVisible();
      await expect(header.getByTestId('toolbar-more')).toHaveCount(0);
      // A standalone run has no record to open.
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs/${running.id}`);
      await expect(page.getByTestId('run-status')).toHaveText('Running');
      await expect(page.getByRole('link', { name: 'Open record in ops', exact: true })).toHaveCount(0);
    } finally {
      await cancelAll(api, started);
      await removeTable(api, bound.mod.id, bound.table.id);
    }
  });

  test('a dead job can be retried by a monitor_runs holder', async ({ page }) => {
    await requireEndpoints([
      ...STANDALONE,
      ['/v1/workflow-versions/{id}/emitters', 'post'],
      ['/v1/workspaces/{ws}/jobs', 'get'],
      ['/v1/jobs/{id}/retry', 'post'],
    ]);
    // The retried job must be able to succeed: a webhook to the mock API (a 2xx endpoint), so the retry ends pending -> done.
    const mock = await fetch(`${MOCKS}/dl-verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
    test.skip(!mock?.ok, `Task 12 needs the mock APIs at ${MOCKS} (npm run mocks; the server with INTEGRATIONS_ALLOW_PRIVATE=true)`);
    const api = await platformAs('alice');
    // A webhook emitter on the initial state: starting a run queues one webhook job.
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
    const { wf } = await makeStandalone(api, label('Dead job flow'), [hook]);
    const run = await startStandalone(api, wf.id);
    const jobOf = async () => (await api.get<ApiPage<JobDTO>>(`/v1/workspaces/${WS}/jobs`, { run: run.id })).items.find((j) => j.kind === 'webhook');
    try {
      // Let the worker deliver it once, then mark it dead the way exhausted retries would: no worker race remains.
      await expect.poll(async () => (await jobOf())?.status, { timeout: 30_000 }).toBe('done');
      const job = (await jobOf())!;
      await adminSql(`update public.jobs set status = 'dead', dead_reason = 'max_attempts', phase = 'failed', last_error = $2 where id = $1::uuid`, [job.id, 'e2e: gave up']);

      await signIn(page, 'alice', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/events?tab=jobs&run=${run.id}`);
      const row = page.locator(`[data-testid="job-row"][data-job-id="${job.id}"]`);
      await expect(row.getByTestId('job-status')).toContainText('Dead');
      await expect(row).toContainText('e2e: gave up');
      const retried = page.waitForResponse((r) => r.url().includes(`/v1/jobs/${job.id}/retry`) && r.request().method() === 'POST');
      await row.getByRole('button', { name: 'Retry', exact: true }).click();
      const response = await retried;
      expect(response.ok()).toBe(true);
      expect(((await response.json()) as JobDTO).status).toBe('pending');
      // The worker delivers it again: the row ends Done (from the refetch or the job_changed broadcast), with no Retry left.
      await expect(row.getByTestId('job-status')).toHaveText('Done', { timeout: 30_000 });
      await expect(row.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
      expect((await jobOf())!.status).toBe('done');
    } finally {
      await cancelAll(api, [run]);
    }
  });

  // The seed's carol may hold monitor_runs (I's demo roles) or nothing at all (then the builder refuses her outright), so for
  // this describe she gets a role with one permission that opens the builder but gates no page: export_data. Setup and
  // restore are hooks; a restore that fails fails the test loudly.
  test.describe('a member without monitor_runs', () => {
    let restore: (() => Promise<void>) | null = null;

    test.beforeEach(async () => {
      await requireEndpoints([['/v1/workspaces/{ws}/roles/{key}', 'put'], ['/v1/workspaces/{ws}/roles/{key}', 'delete'], ['/v1/workspaces/{ws}/members', 'get'], ['/v1/workspaces/{ws}/members/{userId}', 'patch']]);
      const api = await platformAs('alice');
      const carol = (await api.get<MemberDTO[]>(`/v1/workspaces/${WS}/members`)).find((m) => m.email === emailFor('carol'));
      test.skip(!carol || carol.role !== 'member' || carol.status !== 'active', `carol is not an active plain member (${carol?.role}, ${carol?.status}); the seed changed`);
      const role = uniqueKey('e2e_export', 41);
      await api.put(`/v1/workspaces/${WS}/roles/${role}`, { name: role, description: null, permissions: ['export_data'] });
      try {
        await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: [role] });
      } catch (e) {
        await api.del(`/v1/workspaces/${WS}/roles/${role}`);
        throw e;
      }
      restore = async () => {
        // Back to her own roles first: a role that is still assigned cannot be deleted.
        await api.patch(`/v1/workspaces/${WS}/members/${carol!.userId}`, { roleKeys: carol!.roleKeys });
        await api.del(`/v1/workspaces/${WS}/roles/${role}`);
      };
    });

    test.afterEach(async () => {
      const r = restore;
      restore = null;
      await r?.();
    });

    test('carol (no monitor_runs) does not see the Events & jobs page', async ({ page }) => {
      const requests: string[] = [];
      page.on('request', (r) => requests.push(new URL(r.url()).pathname));
      await signIn(page, 'carol', 'builder');
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/events`);
      await expect(page.getByText("You don't have access to Events", { exact: true })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Builder' }).getByRole('link', { name: 'Events', exact: true })).toHaveCount(0);
      await expect(page.getByRole('navigation', { name: 'Builder' }).getByRole('link', { name: 'Runs', exact: true })).toBeVisible();
      expect(requests.filter((p) => /\/v1\/workspaces\/[^/]+\/(events|jobs)$/.test(p) || /\/v1\/jobs\//.test(p))).toEqual([]);
      // The runs list stays open to every member.
      await page.goto(`${process.env.BUILDER_URL}/w/${WS}/runs`);
      await expect(page.getByRole('button', { name: 'Start run', exact: true })).toBeVisible();
    });
  });
});
