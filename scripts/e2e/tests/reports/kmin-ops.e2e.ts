import { expect, test, type Route } from '@playwright/test';
import { ReportRowsResultSchema, type ReportDTO, type ReportRowsResult } from '@wb/types';
import { WORKSPACE } from '../../support/api';
import { axeAndShot } from '../../support/axe-shot';
import { signIn } from '../../support/auth';

// CE-L4 k_min UI, ops viewer: a blanked cell reads "(too few)"; a refused pivot cell says why. The reports API is STUBBED in the
// browser (like report-page.e2e.ts): the real read path, with a real build and a real k reader, is covered by reports_kmin_e2e.int-spec.ts.
const ID = 'rep_kmin';
const OPS = `/${WORKSPACE.slug}`;
const NOW = '2026-10-04T00:32:00Z';

const definition: ReportDTO['definition'] = {
  version: 1,
  source: { kind: 'table', table: 'trips' },
  joins: [],
  filters: [],
  dimensions: [{ key: 'hub', label: 'Hub', ref: 'hub' }],
  measures: [{ key: 'total', label: 'Total km', fn: 'sum', ref: 'km' }],
  display: { groupBy: ['hub'] },
};
const meta = { id: ID, key: 'kmin', name: 'Km by hub', description: null, definition, status: 'ready', liveHash: 'h', schedule: null, refreshOnChange: false, debounceSeconds: 300, lastRefresh: { at: NOW, rows: 3, ms: 10 }, lastRefreshAt: NOW, nextRefreshAt: null, lockVersion: 1 } as unknown as ReportDTO;
// parsed by the real contract schema, so the stub cannot drift from the shape the server sends
const result: ReportRowsResult = ReportRowsResultSchema.parse({
  columns: [
    { key: 'hub', label: 'Hub', kind: 'dimension', type: 'text', bucket: null, fn: null, unit: null },
    { key: 'total', label: 'Total km', kind: 'measure', type: 'number', bucket: null, fn: 'sum', unit: null },
  ],
  rows: [{ hub: 'H1', total: 60 }, { hub: 'H3', total: 15 }, { hub: 'H2', total: null }],
  suppressed: [[], [], ['total']],
  nextCursor: null,
  total: 3,
  totalIsEstimate: false,
  truncated: false,
  refreshedAt: NOW,
  nextRefreshAt: NOW,
  stale: false,
  failed: false,
  caveats: [],
});

async function stub(page: import('@playwright/test').Page, rows: unknown, status = 200) {
  const reply = async (route: Route, code: number, body: unknown) => {
    const origin = (await route.request().headerValue('origin')) ?? '*';
    await route.fulfill({ status: code, headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  };
  await page.route(/\/v1\/(reports\/|workspaces\/[^/]+\/my-reports)/, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      const origin = (await req.headerValue('origin')) ?? '*';
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' } });
    }
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/my-reports')) return reply(route, 200, [{ id: ID, key: 'kmin', name: 'Km by hub' }]);
    if (path.endsWith(`/reports/${ID}`)) return reply(route, 200, meta);
    if (path.endsWith('/rows')) return reply(route, status, rows);
    return route.continue();
  });
}

test.describe('[reports] ops viewer: small groups @core', () => {
  for (const width of [1280, 375]) test(`a blanked measure cell reads "(too few)" and the other rows keep their numbers @${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 });
    await stub(page, result);
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/reports/${ID}`);
    const cells = page.locator('[role=row][data-row-id] [data-column="total"]');
    await expect.poll(async () => (await cells.allTextContents()).map((t) => t.trim())).toEqual(['60', '15', '(too few)']);
    await axeAndShot(page, 'kmin-viewer', width);
  });

  test('a saved view that the server fixes for the reader says so, with Reset view', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await stub(page, { code: 'k_min_fixed_view', message: 'x' }, 422);
    await signIn(page, 'alice', 'ops');
    await page.goto(`${OPS}/reports/${ID}`);
    await expect(page.getByTestId('report-problem')).toHaveAttribute('data-code', 'k_min_fixed_view');
    await expect(page.getByText('as saved for your role')).toBeVisible();
    await axeAndShot(page, 'kmin-viewer-fixed', 1280);
  });
});
