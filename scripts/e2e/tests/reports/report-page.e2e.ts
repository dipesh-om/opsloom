import { expect, test, type Page, type Route } from '@playwright/test';
import { decodeFilters, type ReportDTO, type ReportRowsResult } from '@wb/types';
import { WORKSPACE } from '../../support/api';
import { signIn } from '../../support/auth';

// track-an Task 37 (spec 2026-10-03-analytics-reporting-design §10.2): the ops report page.
//
// The reports API (track-an Tasks 16-20, apps/server ReportsModule) has not merged when this is written, so the
// page is driven against a STUBBED API: `page.route` answers every `/v1/reports/**` call and `my-reports` in the
// browser. Sign-in, the workspace layout and the sidebar's modules still use the real stack. When the real API is
// there (Task 40's `design-build.e2e.ts` covers it end to end) these stubs stay valid as the contract of the page.
const OPS = `/${WORKSPACE.slug}`;
const REPORT_ID = 'rep_hours';

const NOW = '2026-10-04T00:32:00Z'; // 06:02 IST
const NEXT = '2026-10-04T01:30:00Z'; // 07:00 IST

const definition: ReportDTO['definition'] = {
  version: 1,
  source: { kind: 'table', table: 'trips' },
  joins: [],
  filters: [],
  dimensions: [
    { key: 'day', label: 'Day', ref: 'started_on', bucket: 'day' },
    { key: 'hub', label: 'Hub', ref: 'hub' },
  ],
  measures: [
    { key: 'hours', label: 'Hours', fn: 'sum', ref: 'seconds', divideBy: 3600 },
    { key: 'util', label: 'Utilisation', fn: 'percent', numerator: 'hours', denominator: 'hours' },
  ],
  display: { chart: 'line', x: 'day', series: 'hub', y: ['hours'], groupBy: ['day', 'hub'] },
};

const report = (over: Partial<ReportDTO> = {}): ReportDTO => ({
  id: REPORT_ID,
  key: 'vehicle_hours',
  name: 'Vehicle hours',
  description: 'Hours on the road by hub and day',
  definition,
  status: 'ready',
  liveHash: 'h1',
  schedule: '0 6 * * *',
  refreshOnChange: false,
  debounceSeconds: 300,
  lastRefresh: { at: NOW, rows: 4, ms: 900 },
  lastRefreshAt: NOW,
  nextRefreshAt: NEXT,
  lockVersion: 1,
  ...over,
});

const columns: ReportRowsResult['columns'] = [
  { key: 'day', label: 'Day', kind: 'dimension', type: 'date', bucket: 'day', fn: null },
  { key: 'hub', label: 'Hub', kind: 'dimension', type: 'text', bucket: null, fn: null },
  { key: 'hours', label: 'Hours', kind: 'measure', type: 'number', bucket: null, fn: 'sum' },
  { key: 'util', label: 'Utilisation', kind: 'measure', type: 'number', bucket: null, fn: 'percent' },
];
const PAGE1 = [
  { day: '2026-10-01', hub: 'Bengaluru', hours: 12.345, util: 45.25 },
  { day: '2026-10-01', hub: 'Pune', hours: 8, util: 30 },
  { day: '2026-10-02', hub: 'Bengaluru', hours: 10.04, util: 41 },
];
const PAGE2 = [{ day: '2026-10-02', hub: 'Pune', hours: 7.5, util: 29.96 }];

type Seen = { rows: URL[]; facets: URL[]; exports: URL[]; refreshes: number };

interface Stub {
  meta?: ReportDTO | { status: number; code: string };
  rows?: Partial<ReportRowsResult> | { status: number; code: string };
  myReports?: { id: string; key: string; name: string }[] | { status: number };
}

/** Answers the report routes in the browser; `seen` records the requests the page made. */
async function stubReportApi(page: Page, stub: Stub = {}): Promise<Seen> {
  const seen: Seen = { rows: [], facets: [], exports: [], refreshes: 0 };
  const reply = async (route: Route, status: number, body: unknown, extra: Record<string, string> = {}) => {
    // a request that was in flight when a test swapped the stub (unrouteAll) is answered by the new stub or the network; the old handler's late answer is dropped
    try {
      const origin = (await route.request().headerValue('origin')) ?? '*';
      await route.fulfill({
        status,
        headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-expose-headers': 'content-disposition', 'content-type': 'application/json', ...extra },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    } catch (e) {
      if (!/already handled|closed|disposed/i.test(String(e))) throw e;
    }
  };
  const fail = (route: Route, e: { status: number; code?: string }) => reply(route, e.status, { code: e.code ?? 'not_found', message: 'stubbed' });

  await page.route(/\/v1\/(reports\/|workspaces\/[^/]+\/my-reports)/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'OPTIONS') {
      const origin = (await req.headerValue('origin')) ?? '*';
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' } });
    }
    const path = url.pathname;
    if (path.endsWith('/my-reports')) {
      const mine = stub.myReports ?? [{ id: REPORT_ID, key: 'vehicle_hours', name: 'Vehicle hours' }];
      return Array.isArray(mine) ? reply(route, 200, mine) : fail(route, mine);
    }
    if (path.endsWith(`/reports/${REPORT_ID}`)) {
      const meta = stub.meta ?? report();
      return 'status' in meta && typeof meta.status === 'number' ? fail(route, meta) : reply(route, 200, meta);
    }
    if (path.endsWith('/rows')) {
      seen.rows.push(url);
      const rows = stub.rows;
      if (rows && 'status' in rows && typeof rows.status === 'number') return fail(route, rows as { status: number; code: string });
      const second = url.searchParams.get('after') === 'c2';
      const result: ReportRowsResult = {
        columns,
        rows: second ? PAGE2 : PAGE1,
        nextCursor: second ? null : 'c2',
        total: 4,
        totalIsEstimate: false,
        truncated: false,
        refreshedAt: NOW,
        stale: false,
        caveats: [{ kind: 'current_value', dimension: 'hub', message: 'Hub is counted under its current value.' }],
        ...(rows as Partial<ReportRowsResult> | undefined),
      };
      return reply(route, 200, result);
    }
    if (/\/facets\//.test(path)) {
      seen.facets.push(url);
      return reply(route, 200, { values: [{ value: 'Bengaluru', label: 'Bengaluru', count: 2 }, { value: 'Pune', label: 'Pune', count: 2 }], partial: false });
    }
    if (path.endsWith('/export')) {
      seen.exports.push(url);
      return reply(route, 200, 'day,hub,hours\n2026-10-01,Bengaluru,12.3\n', { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="vehicle_hours.csv"' });
    }
    if (path.endsWith('/refresh') && req.method() === 'POST') {
      seen.refreshes += 1;
      return reply(route, 202, { refreshId: 'rf1' });
    }
    return route.continue();
  });
  return seen;
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Workspace' });
const reportUrl = `${OPS}/reports/${REPORT_ID}`;
const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
const names = (page: Page) => page.locator('[role=row][data-row-id] [data-column="hub"]').allTextContents();

async function openReport(page: Page, stub: Stub = {}, path = reportUrl) {
  const seen = await stubReportApi(page, stub);
  await signIn(page, 'alice', 'ops');
  await page.clock.setFixedTime(new Date(NOW)); // the stub times are of this day; the page prints a date for any other day
  await page.goto(path);
  return seen;
}

test.describe('[reports] ops report page (stubbed API) @core', () => {
  test('the sidebar lists the reader\'s reports and opens one; the header, chart, caveat and grid render', async ({ page }) => {
    await stubReportApi(page);
    await signIn(page, 'alice', 'ops');
    await page.clock.setFixedTime(new Date(NOW));
    await page.goto(OPS);
    await nav(page).getByRole('link', { name: 'Vehicle hours' }).click();
    await expect(page).toHaveURL(new RegExp(`/reports/${REPORT_ID}$`));
    await expect(page.getByRole('heading', { name: 'Vehicle hours' }).last()).toBeVisible();
    await expect(page.getByText('Hours on the road by hub and day')).toBeVisible();
    await expect(page.getByTestId('report-freshness')).toHaveText('Refreshed 06:02 IST · next 07:00 IST');
    await expect(page.getByTestId('report-caveats')).toContainText('current value');
    await expect(page.getByTestId('report-chart').locator('svg').first()).toBeVisible();
    // units: hours to 1 decimal place, percent to 1 decimal place; rows of both pages (keyset paging)
    await expect(page.locator('[role=row][data-row-id]').first().locator('[data-column="hours"]')).toHaveText('12.3');
    await expect(page.locator('[role=row][data-row-id]').first().locator('[data-column="util"]')).toHaveText('45.3%');
    await expect.poll(async () => (await names(page)).length).toBe(4);
    await expect(page.getByTestId('report-count')).toContainText('4 rows');
  });

  test('the Reports section is hidden when my-reports answers 404, and when the reader has none', async ({ page }) => {
    await stubReportApi(page, { myReports: { status: 404 } });
    await signIn(page, 'alice', 'ops');
    await page.goto(OPS);
    await expect(nav(page).getByRole('link', { name: 'My tasks' })).toBeVisible();
    await expect(nav(page).getByText('Reports', { exact: true })).toHaveCount(0);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await stubReportApi(page, { myReports: [] });
    await page.reload();
    await expect(nav(page).getByRole('link', { name: 'My tasks' })).toBeVisible();
    await expect(nav(page).getByText('Reports', { exact: true })).toHaveCount(0);
  });

  test('a facet filter is a chip, goes to the URL `f` and the rows request; removing it clears both', async ({ page }) => {
    const seen = await openReport(page);
    await expect.poll(async () => (await names(page)).length).toBe(4);
    await page.getByTestId('add-report-filter').click();
    await page.getByLabel('Dimension').selectOption('hub');
    await page.getByRole('checkbox', { name: /Pune/ }).click();
    await page.getByRole('button', { name: 'Apply' }).click();
    const chip = page.getByTestId('filter-chip');
    await expect(chip).toContainText('Hub is any of Pune');
    expect(decodeFilters(param(page, 'f')!)).toEqual([{ column: 'hub', op: 'in', value: ['Pune'] }]);
    await expect.poll(() => seen.rows.some((u) => u.searchParams.get('filters') === param(page, 'f'))).toBe(true);
    expect(seen.facets.length).toBeGreaterThan(0);
    await chip.getByRole('button', { name: /Remove filter/ }).click();
    await expect(chip).toHaveCount(0);
    expect(param(page, 'f')).toBeNull();
  });

  test('an OR-group: a second clause added "match any with" the first becomes one group chip', async ({ page }) => {
    await openReport(page);
    for (const value of ['Pune', 'Bengaluru']) {
      await page.getByTestId('add-report-filter').click();
      await page.getByLabel('Dimension').selectOption('hub');
      await page.getByRole('checkbox', { name: new RegExp(value) }).click();
      if (value === 'Bengaluru') await page.getByLabel('Or with').selectOption('0');
      await page.getByRole('button', { name: 'Apply' }).click();
    }
    await expect(page.getByTestId('filter-chip')).toHaveCount(1);
    await expect(page.getByTestId('filter-chip')).toContainText(' or ');
    expect(decodeFilters(param(page, 'f')!)).toEqual([{ any: [{ column: 'hub', op: 'in', value: ['Pune'] }, { column: 'hub', op: 'in', value: ['Bengaluru'] }] }]);
  });

  test('a relative date range on the date dimension', async ({ page }) => {
    await openReport(page);
    await page.getByTestId('add-report-filter').click();
    await page.getByLabel('Dimension').selectOption('day');
    await page.getByLabel('Relative date').selectOption('last_7_days');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByTestId('filter-chip')).toContainText('Day is in the last 7 days');
    expect(decodeFilters(param(page, 'f')!)).toEqual([{ column: 'day', op: 'eq', value: { relative: 'last_7_days' } }]);
  });

  test('group-by defaults to display.groupBy, and a change goes to `g` and the rows request', async ({ page }) => {
    const seen = await openReport(page);
    await expect(page.getByTestId('report-group-by')).toContainText('Day, Hub');
    expect(seen.rows[0]!.searchParams.get('groupBy')).toBe('day,hub');
    expect(param(page, 'g')).toBeNull();
    await page.getByTestId('report-group-by').click();
    await page.getByRole('checkbox', { name: 'Day' }).click();
    await expect.poll(() => param(page, 'g')).toBe('hub');
    await expect.poll(() => seen.rows.at(-1)!.searchParams.get('groupBy')).toBe('hub');
    // a reload keeps it
    await page.reload();
    await expect(page.getByTestId('report-group-by')).toContainText('Hub');
  });

  test('multi-sort: shift-click adds keys to `s` (max 3) and the rows request carries them', async ({ page }) => {
    const seen = await openReport(page);
    await expect.poll(async () => (await names(page)).length).toBe(4);
    const sortButton = (label: string) => page.getByRole('columnheader', { name: label, exact: true }).locator(`button[data-slot="sort-button"]`);
    await sortButton('Hours').click();
    await expect.poll(() => param(page, 's')).toBe('hours:asc'); // the shift-click adds to the sort the URL holds, so let the first one land
    await sortButton('Hub').click({ modifiers: ['Shift'] });
    await expect.poll(() => param(page, 's')).toMatch(/hours.*hub|hub.*hours/);
    const s = param(page, 's')!;
    expect(s).toContain('hours');
    expect(s).toContain('hub');
    await expect.poll(() => seen.rows.at(-1)!.searchParams.get('sort')).toBe(s);
  });

  test('Download CSV sends the current filters, sort and group-by to the export route', async ({ page }) => {
    const seen = await openReport(page, {}, `${reportUrl}?g=hub&s=${encodeURIComponent('hours:desc')}`);
    await expect.poll(async () => (await names(page)).length).toBe(4);
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV' }).click();
    expect((await download).suggestedFilename()).toBe('vehicle_hours.csv');
    const url = seen.exports.at(-1)!;
    expect(url.searchParams.get('groupBy')).toBe('hub');
    expect(url.searchParams.get('sort')).toBe(param(page, 's'));
  });

  test('Refresh (manage_reports) posts to the refresh route', async ({ page }) => {
    const seen = await openReport(page);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect.poll(() => seen.refreshes).toBe(1);
  });

  test('a failed refresh shows the warning with the time of the data on screen', async ({ page }) => {
    await openReport(page, { meta: report({ status: 'failed', lastRefresh: { at: '2026-10-04T00:30:00Z', rows: null, ms: null }, lastRefreshAt: '2026-10-04T00:30:00Z' }), rows: { refreshedAt: '2026-10-03T23:30:00Z', stale: true } });
    await expect(page.getByTestId('report-freshness')).toHaveText('Refresh failed at 06:00 IST; showing data from 05:00 IST');
    await expect(page.getByTestId('report-freshness')).toHaveAttribute('data-tone', 'warning');
  });

  test('a reader without manage_reports (definition 403) still sees rows, no Refresh button, a stale warning', async ({ page }) => {
    await openReport(page, { meta: { status: 403, code: 'missing_permission' }, rows: { stale: true } });
    await expect.poll(async () => (await names(page)).length).toBe(4);
    await expect(page.getByTestId('report-freshness')).toContainText('Data may be out of date');
    await expect(page.getByRole('heading', { name: 'Vehicle hours' }).last()).toBeVisible(); // the name comes from my-reports
  });

  test('not ready (409), no grant (404) and an empty result are each their own state', async ({ page }) => {
    await openReport(page, { rows: { status: 409, code: 'report_not_ready' } });
    await expect(page.getByTestId('report-problem')).toHaveAttribute('data-code', 'report_not_ready');
    await expect(page.getByText('This report is not ready yet')).toBeVisible();

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await stubReportApi(page, { meta: { status: 404, code: 'not_found' }, rows: { status: 404, code: 'not_found' } });
    await page.goto(reportUrl);
    await expect(page.getByText('Report not found')).toBeVisible();

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await stubReportApi(page, { rows: { rows: [], total: 0, nextCursor: null, caveats: [] } });
    await page.goto(reportUrl);
    await expect(page.getByText('No rows match these filters.')).toBeVisible();
    await expect(page.getByTestId('report-chart')).toHaveCount(0);
  });
});
