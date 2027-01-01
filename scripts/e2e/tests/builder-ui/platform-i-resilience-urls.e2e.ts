import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { WorkflowDTO } from '@wb/types';
import { platformAs, uniqueKey, WORKSPACE } from '../../support/api';
import { appUrl, isLoopbackDbUrl, signIn } from '../../support/auth';
import { adminSql } from '../../support/db';
import { archiveFixtures } from '../../support/cleanup';
import { makeEveryTypeTable } from '../../support/every-type-table';

// Platform e2e scenario I (coordinator plan e2e-builder-platform.md): resilience and URLs.
//  I1  a 429 on the workspace layout read shows the busy page (PR #514) and recovers on Try again.
//  I2/I3 at 375 px and 1280 px no main page scrolls sideways (document.documentElement.scrollWidth <= clientWidth).
//  Every page visit also records each request and websocket the browser opens (.test-results/e2e-network-<page>.txt) and
//  asserts every request and websocket goes to the stack's own origins (builder, ops, API) and nowhere else (any host). A request to another localhost port is a product bug (pre-prod localhost bug).
const WS = WORKSPACE.slug;
const LOG_DIR = path.resolve(__dirname, '../../../../.test-results');

const originOf = (u: string) => new URL(u).origin;
const builderOrigin = () => originOf(appUrl('builder'));
const opsOrigin = () => originOf(appUrl('ops'));
const apiOrigin = () => originOf(process.env.NEXT_PUBLIC_PLATFORM_URL ?? process.env.PLATFORM_URL ?? '');

const ZED = '99999999-9999-9999-9999-999999999999';
const GLOBEX = 'bbbbbbbb-0000-0000-0000-000000000001';
const ZED_BUCKET = `user:${ZED}`;
const localDb = () => {
  const url = process.env.DB_URL ?? process.env.DATABASE_URL_DIRECT;
  return !!url && isLoopbackDbUrl(url);
};
/** Direct SQL runs only against a loopback database (never a shared or remote one). */
async function localSql(sql: string, params: unknown[]): Promise<void> {
  if (!localDb()) throw new Error('refusing direct SQL: the database URL is not a loopback one');
  await adminSql(sql, params);
}
const releaseZed = () => localSql('delete from public.rate_buckets where workspace_id = $1::uuid and bucket_key = $2', [GLOBEX, ZED_BUCKET]);
const madeWorkflows: string[] = [];

test.afterEach(async () => {
  // a timeout skips a test body's finally: release zed's bucket and remove the workflows here too
  if (localDb()) {
    await releaseZed().catch((e) => console.warn(`e2e cleanup: release rate bucket failed: ${String(e)}`));
    for (const id of madeWorkflows.splice(0)) {
      await localSql('delete from public.workflows where id = $1::uuid', [id]).catch((e) => console.warn(`e2e cleanup: delete workflow ${id} failed: ${String(e)}`));
    }
  }
  madeWorkflows.length = 0;
  await archiveFixtures();
});

test.describe('[builder-ui] platform I: resilience and URLs @full', () => {
  test('I1 a 429 on the workspace layout shows the busy page and recovers on retry', async ({ page }) => {
    // The layout read is made by the Next server, so the browser cannot intercept it. The platform's own per-user token bucket
    // (public.rate_buckets, key user:<id>, 300/min) is exhausted for zed in the globex tenant (nobody else works there), which
    // makes the real API answer 429 with Retry-After; the retry (250 ms to 3 s) is denied too, so the layout renders the busy page.
    test.skip(!localDb(), 'I1 writes public.rate_buckets directly: it only runs against a loopback database');
    test.setTimeout(120_000);
    const key = ZED_BUCKET;
    const exhaust = async () => {
      await releaseZed(); // delete the key first, then insert it exhausted
      await localSql(
        `insert into public.rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1::uuid, $2, 0, now() + interval '1 hour')
         on conflict (workspace_id, bucket_key) do update set tokens = 0, updated_at = now() + interval '1 hour'`,
        [GLOBEX, key],
      );
    };
    const release = releaseZed;
    await signIn(page, 'zed', 'builder');
    try {
      await exhaust();
      await page.goto(`${appUrl('builder')}/w/globex-test/workflows`);
      const busy = page.getByTestId('workspace-busy');
      await expect(busy).toBeVisible({ timeout: 30_000 });
      await expect(busy).toContainText('The workspace is busy');
      await expect(page.getByText('Something went wrong')).toHaveCount(0);
      // still busy while the budget is used up: Try again does not pretend
      await busy.getByRole('button', { name: 'Try again' }).click();
      // the pending state (PR #514 review fix) or, when the refresh was quick, the already-recovered one (enabled again)
      await expect
        .poll(
          async () => {
            if (await busy.getByRole('button', { name: 'Trying…' }).isVisible().catch(() => false)) return 'pending';
            if (await busy.getByRole('button', { name: 'Try again' }).isEnabled().catch(() => false)) return 'recovered';
            return 'other';
          },
          { timeout: 10_000 },
        )
        .toMatch(/^(pending|recovered)$/);
      await expect(busy.getByRole('button', { name: 'Try again' })).toBeEnabled({ timeout: 30_000 }); // the refresh finished, refused again
      await expect(busy).toBeVisible();
      // the budget comes back: Try again renders the page
      await release();
      await busy.getByRole('button', { name: 'Try again' }).click();
      await expect(busy).toHaveCount(0, { timeout: 30_000 });
      await expect(page.getByRole('heading', { name: 'Workflows', exact: true }).first()).toBeVisible();
    } finally {
      await release();
    }
  });

  // --- pages ---
  type Fixture = { tableId: string; moduleKey: string; moduleId: string; rowId: string; wfId: string };
  let fx: Fixture;
  // made inside each page test (not in a beforeAll): afterEach archives the fixtures, which would strip them before the later test
  async function makeFixtures() {
    mkdirSync(LOG_DIR, { recursive: true });
    const t = await makeEveryTypeTable();
    const api = await platformAs('alice');
    const wf = await api.post<WorkflowDTO>(`/v1/workspaces/${WS}/workflows`, { key: uniqueKey('e2e_i'), name: `I pages ${uniqueKey('n').slice(-6)}` });
    madeWorkflows.push(wf.id);
    fx = { tableId: t.itemsId, moduleKey: t.moduleKey, moduleId: t.moduleId, rowId: t.rows.apple!, wfId: wf.id };
  }

  const builderPages = (): [string, string][] => [
    ['builder-home', ''],
    ['builder-workflows', '/workflows'],
    ['builder-modules', '/modules'],
    ['builder-forms', '/forms'],
    ['builder-reports', '/reports'],
    ['builder-rules', '/rules'],
    ['builder-runs', '/runs'],
    ['builder-events', '/events'],
    ['builder-functions', '/functions'],
    ['builder-connections', '/connections'],
    ['builder-integrations', '/integrations'],
    ['builder-settings', '/settings'],
    ['builder-settings-members', '/settings/members'],
    ['builder-settings-roles', '/settings/roles'],
    ['builder-settings-api-keys', '/settings/api-keys'],
    ['builder-table', `/tables/${fx.tableId}`],
    ['builder-workflow', `/workflows/${fx.wfId}`],
  ].map(([n, p]) => [n!, `${appUrl('builder')}/w/${WS}${p}`]);
  const opsPages = (): [string, string][] => [
    ['ops-home', `${appUrl('ops')}/${WS}`],
    ['ops-module', `${appUrl('ops')}/${WS}/m/${fx.moduleKey}`],
    ['ops-table', `${appUrl('ops')}/${WS}/t/${fx.tableId}`],
    ['ops-record', `${appUrl('ops')}/${WS}/t/${fx.tableId}/r/${fx.rowId}`],
    ['ops-runs', `${appUrl('ops')}/${WS}/runs`],
    ['ops-tasks', `${appUrl('ops')}/${WS}/tasks`],
  ];

  type Hit = { kind: 'request' | 'websocket'; method: string; url: string; status: string };
  /** Opens `url`, waits for it to settle and returns everything the browser asked for. */
  async function visit(page: Page, url: string): Promise<Hit[]> {
    const hits: Hit[] = [];
    const onRequest = (r: import('@playwright/test').Request) => {
      if (/^https?:/.test(r.url())) hits.push({ kind: 'request', method: r.method(), url: r.url(), status: '' });
    };
    const onWs = (ws: import('@playwright/test').WebSocket) => hits.push({ kind: 'websocket', method: 'WS', url: ws.url(), status: '' });
    page.on('request', onRequest);
    page.on('websocket', onWs);
    try {
      // the workspace home redirects client-side to the last/first section, which can cut the next goto short: settle and go again
      const go = () => page.goto(url, { waitUntil: 'load', timeout: 90_000 });
      await go().catch(async (e: unknown) => {
        if (!/interrupted by another navigation|net::ERR_ABORTED/.test(String(e))) throw e;
        await page.waitForLoadState('load');
        await go();
      });
      // a live channel can keep the page from idling: bounded wait, and the timeout is logged (the requests so far are still checked)
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch((e: unknown) => console.warn(`[e2e] ${url}: network not idle after 30 s (${String(e).split('\n')[0]})`));
    } finally {
      page.off('request', onRequest);
      page.off('websocket', onWs);
    }
    return hits;
  }

  /** Every request or websocket whose origin is not the builder, ops or API origin (any host). data:/blob: URLs are never listed. */
  function violations(hits: Hit[]): string[] {
    const own = new Set([builderOrigin(), opsOrigin(), apiOrigin()]);
    const bad: string[] = [];
    for (const h of hits) {
      const u = new URL(h.url);
      if (u.protocol === 'data:' || u.protocol === 'blob:') continue;
      const origin = u.protocol === 'ws:' || u.protocol === 'wss:' ? `${u.protocol === 'ws:' ? 'http:' : 'https:'}//${u.host}` : u.origin;
      if (!own.has(origin)) bad.push(`${h.kind} ${h.method} ${redact(h.url)} (origin ${origin} is not the builder ${builderOrigin()}, ops ${opsOrigin()} or API ${apiOrigin()})`);
    }
    return bad;
  }

  /** Drops the query string and fragment: tokens and signatures travel there and must not reach the log. */
  function redact(url: string): string {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname}${u.search ? '?<redacted>' : ''}`;
    } catch {
      return '<unparseable url>';
    }
  }

  function writeLog(name: string, vw: number, url: string, hits: Hit[], overflow: number, bad: string[]) {
    const file = path.join(LOG_DIR, `e2e-network-${name}-${vw}.txt`); // one file per page and width, rewritten on every run
    const head = `# ${name} @ ${vw}px  ${redact(url)}  (${new Date().toISOString()})  scroll overflow ${overflow}px  requests ${hits.length}  violations ${bad.length}\n`;
    const body = hits.map((h) => `${h.kind === 'websocket' ? 'WS ' : h.method.padEnd(6)} ${redact(h.url)}`).join('\n');
    const section = `${head}${body}\n${bad.length ? `!! ${bad.join('\n!! ')}\n` : ''}\n`;
    writeFileSync(file, section);
  }

  for (const vw of [375, 1280]) {
    test(`I${vw === 375 ? 2 : 3} at ${vw}px no page scrolls sideways and no request leaves the stack's own origins`, async ({ page }) => {
      test.setTimeout(900_000);
      await makeFixtures();
      await page.setViewportSize({ width: vw, height: vw === 375 ? 800 : 900 });
      await signIn(page, 'alice', 'builder');
      for (const [name, url] of [...builderPages(), ...opsPages()]) {
        const hits = await visit(page, url);
        // a transient reflow while data loads is tolerated for 3 s; a persistent one is the failure
        let overflow = 0;
        await expect
          .poll(async () => (overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)), { timeout: 3_000 })
          .toBeLessThanOrEqual(0)
          .catch(() => {}); // not swallowed: `overflow` holds the last value and the soft expect below fails on it
        const bad = violations(hits);
        writeLog(name, vw, url, hits, overflow, bad);
        expect.soft(await page.getByText(/this page could not be found|page not found/i).count(), `${name} is a real page, not a 404`).toBe(0);
        expect.soft(page.url(), `${name} stayed on its page (not redirected to login/404)`).not.toMatch(/\/login(\?|$)/);
        expect.soft(overflow, `${name} @ ${vw}px: document scrollWidth - clientWidth`).toBeLessThanOrEqual(0);
        expect.soft(bad, `${name} @ ${vw}px: requests outside the stack's own origins`).toEqual([]);
      }
    });
  }
});
