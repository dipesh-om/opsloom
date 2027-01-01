import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ERROR_CODES, PERMISSION_KEYS, REPORT_JOB_KINDS, REPORT_KEY_RE, REPORT_LIMITS, ReportAccessDTOSchema, ReportDTOSchema,
  ReportDefinitionSchema, ReportRefreshDTOSchema, ReportRowsParamsSchema, ReportRowsResultSchema, ReportSummaryDTOSchema,
  WorkspaceSettingsSchema, MyReportItemSchema, ReportAccessPutRequestSchema, ReportCreateRequestSchema,
  ReportDefinitionPutRequestSchema, ReportDefinitionSaveDTOSchema, ReportListQuerySchema, ReportScheduleRequestSchema,
} from './index.ts';

// Spec 2026-10-03-analytics-reporting-design.md §14.1 (the worked example), key form.
const VEHICLE_UTILISATION = {
  version: 1,
  source: { kind: 'state_time', table: 'vehicles', statusColumn: 'lifecycle', windowDays: 35 },
  joins: [{ as: 'hub', from: 'source', link: 'hub' }],
  filters: [],
  dimensions: [
    { key: 'day', label: 'Day', ref: 'state.day' },
    { key: 'vehicle', label: 'Vehicle', ref: 'id' },
    { key: 'registration', label: 'Registration', ref: 'registration' },
    { key: 'hub', label: 'Hub', ref: 'hub' },
    { key: 'hub_name', label: 'Hub name', ref: 'hub.name' },
    { key: 'hub_code', label: 'Hub code', ref: 'hub_code', scope: true },
    { key: 'city_code', label: 'City code', ref: 'city_code', scope: true },
  ],
  measures: [
    { key: 'on_road_hours', label: 'On-road hours', fn: 'sum', ref: 'state.seconds', divideBy: 3600,
      where: [{ column: 'state.key', op: 'in', value: ['on_road'] }] },
    { key: 'available_hours', label: 'Available hours', fn: 'sum', ref: 'state.seconds', divideBy: 3600,
      where: [{ column: 'state.key', op: 'in', value: ['reserved', 'on_road', 'temp_dropped'] }] },
    { key: 'utilisation', label: 'Utilisation %', fn: 'percent', numerator: 'on_road_hours', denominator: 'available_hours' },
  ],
  display: { chart: 'line', x: 'day', series: 'hub_name', y: ['utilisation'], groupBy: ['day', 'hub', 'hub_name', 'hub_code', 'city_code'] },
};

type Def = typeof VEHICLE_UTILISATION;
// without the saved grouping: tests that swap the dimensions would otherwise leave it naming dimensions that are gone
const clone = (): Def => {
  const d = structuredClone(VEHICLE_UTILISATION);
  delete (d.display as { groupBy?: string[] }).groupBy;
  return d;
};
const parses = (d: unknown) => ReportDefinitionSchema.safeParse(d).success;
const withDims = (n: number) => ({ ...clone(), dimensions: Array.from({ length: n }, (_, i) => ({ key: `d${i}`, label: `D${i}`, ref: 'registration' })) });
const withMeasures = (n: number) => ({
  ...clone(),
  measures: Array.from({ length: n }, (_, i) => ({ key: `m${i}`, label: `M${i}`, fn: 'count' })),
});
const withJoins = (n: number) => ({ ...clone(), joins: Array.from({ length: n }, (_, i) => ({ as: `j${i}`, from: 'source', link: 'hub' })) });
const withWindow = (windowDays: number) => ({ ...clone(), source: { kind: 'state_time', table: 'vehicles', statusColumn: 'lifecycle', windowDays } });

describe('[reports] definition', () => {
  test('the worked example parses', () => assert.equal(ReportDefinitionSchema.safeParse(VEHICLE_UTILISATION).success, true));

  test('a table source parses, and unknown fields are refused (strict)', () => {
    const d = { ...clone(), source: { kind: 'table', table: 'vehicles' }, display: undefined };
    assert.equal(parses(d), true);
    assert.equal(parses({ ...clone(), extra: 1 }), false);
    assert.equal(parses({ ...clone(), version: 2 }), false);
    assert.equal(parses({ ...clone(), source: { kind: 'table', table: 'vehicles', statusColumn: 'x' } }), false);
  });

  test('keys with __ are refused; source/state aliases are reserved', () => {
    const dim = clone();
    dim.dimensions[0]!.key = 'day__s';
    assert.equal(parses(dim), false);
    const meas = clone();
    meas.measures[2]!.key = 'util__x'; // the ratio is nobody's numerator, so only the __ rule can refuse it
    assert.equal(parses(meas), false);
    const okRename = clone();
    okRename.measures[2]!.key = 'util_x';
    assert.equal(parses(okRename), true);
    const long = clone();
    long.dimensions[0]!.key = `a${'b'.repeat(40)}`;
    assert.equal(parses(long), false);
    const upper = clone();
    upper.dimensions[0]!.key = 'Day';
    assert.equal(parses(upper), false);
    const dup = clone();
    dup.measures[2]!.key = 'day';
    assert.equal(parses(dup), false, 'dimension and measure keys are unique together');
    const dimDup = clone();
    dimDup.dimensions[1]!.key = 'day';
    assert.equal(parses(dimDup), false, 'dimension keys are unique');
    const measDup = clone();
    measDup.measures[2]!.key = 'available_hours';
    assert.equal(parses(measDup), false, 'measure keys are unique');
    for (const as of ['source', 'state', 'a__b', 'Hub']) {
      assert.equal(parses({ ...clone(), joins: [{ as, from: 'source', link: 'hub' }] }), false, as);
    }
    assert.equal(parses({ ...clone(), joins: [{ as: 'hub', from: 'later', link: 'hub' }] }), false, 'from must be an earlier alias');
    assert.equal(parses({ ...clone(), joins: [{ as: 'hub', from: 'source', link: 'hub' }, { as: 'hub', from: 'source', link: 'x' }] }), false);
    assert.equal(parses({ ...clone(), joins: [{ as: 'hub', from: 'source', link: 'hub' }, { as: 'city', from: 'hub', link: 'city' }] }), true);
  });

  test('report keys: 2-40 characters, single underscores', () => {
    for (const k of ['vehicle_utilisation', 'ab', 'a1_b2']) assert.equal(REPORT_KEY_RE.test(k), true, k);
    for (const k of ['a', 'a__b', '_a', 'a_', '1a', 'A', 'a-b']) assert.equal(REPORT_KEY_RE.test(k), false, k);
    assert.equal(REPORT_KEY_RE.test('a'.repeat(40)), true);
    assert.equal(REPORT_KEY_RE.test('a'.repeat(41)), false);
  });

  test('percent ratio names two earlier measures; scope with bucket is refused', () => {
    const later = clone();
    later.measures = [later.measures[2]!, later.measures[0]!, later.measures[1]!];
    assert.equal(parses(later), false, 'the ratio comes before its parts');
    const unknown = clone();
    (unknown.measures[2] as { numerator: string }).numerator = 'nope';
    assert.equal(parses(unknown), false);
    const notCountOrSum = clone();
    notCountOrSum.measures[0] = { key: 'on_road_hours', label: 'x', fn: 'avg', ref: 'state.seconds' } as never;
    assert.equal(parses(notCountOrSum), false, 'a ratio part is a count or a sum');
    const share = { key: 'share', label: 'Share', fn: 'percent', where: [{ column: 'state.key', op: 'eq', value: 'on_road' }] };
    assert.equal(parses({ ...clone(), measures: [share] }), true);
    assert.equal(parses({ ...clone(), measures: [{ ...share, where: [] }] }), false, 'a share needs a where');
    const countRatio = [
      { key: 'a', label: 'A', fn: 'count' }, { key: 'b', label: 'B', fn: 'count' },
      { key: 'r', label: 'R', fn: 'percent', numerator: 'a', denominator: 'b' },
    ];
    assert.equal(parses({ ...clone(), measures: countRatio }), true);
    assert.equal(parses({ ...clone(), measures: [{ ...share, numerator: 'a', denominator: 'b' }] }), false);

    const bucketed = { ...clone(), dimensions: [{ key: 'created', label: 'Created', ref: 'created_at', bucket: 'day' }] };
    assert.equal(parses(bucketed), true);
    assert.equal(parses({ ...bucketed, dimensions: [{ ...bucketed.dimensions[0]!, bucket: 'quarter' }] }), true);
    assert.equal(parses({ ...bucketed, dimensions: [{ ...bucketed.dimensions[0]!, bucket: 'year' }] }), true);
    assert.equal(parses({ ...bucketed, dimensions: [{ ...bucketed.dimensions[0]!, bucket: 'decade' }] }), false);
    assert.equal(parses({ ...bucketed, dimensions: [{ ...bucketed.dimensions[0]!, scope: true }] }), false);
    assert.equal(parses({ ...bucketed, dimensions: [{ ...bucketed.dimensions[0]!, scope: false }] }), true);
  });

  test('limits: 8 dimensions, 20 measures, 5 joins, windowDays 1-400', () => {
    assert.deepEqual(
      [REPORT_LIMITS.maxDimensions, REPORT_LIMITS.maxMeasures, REPORT_LIMITS.maxJoins, REPORT_LIMITS.maxHops, REPORT_LIMITS.windowDaysMin, REPORT_LIMITS.windowDaysMax],
      [8, 20, 5, 3, 1, 400],
    );
    assert.equal(parses(withDims(0)), true);
    assert.equal(parses(withDims(8)), true);
    assert.equal(parses(withDims(9)), false);
    assert.equal(parses(withMeasures(1)), true);
    assert.equal(parses(withMeasures(20)), true);
    assert.equal(parses(withMeasures(21)), false);
    assert.equal(parses(withMeasures(0)), false);
    assert.equal(parses(withJoins(5)), true);
    assert.equal(parses(withJoins(6)), false);
    for (const [w, ok] of [[0, false], [1, true], [400, true], [401, false], [1.5, false]] as const) assert.equal(parses(withWindow(w)), ok, String(w));
  });

  test('[reports] display.groupBy: at most the dimension limit, only dimension keys, none twice', () => {
    const dims = withDims(3).dimensions.map((d) => d.key);
    const withGroup = (groupBy: string[]) => ({ ...withDims(3), display: { groupBy } });
    assert.equal(parses(withGroup(dims)), true);
    assert.equal(parses(withGroup([])), true);
    assert.equal(parses(withGroup([dims[0]!, dims[0]!])), false);
    assert.equal(parses(withGroup([dims[0]!, 'nope'])), false);
    assert.equal(ReportDefinitionSchema.safeParse(VEHICLE_UTILISATION).success, true); // the seeded 5-key grouping
  });

  test('divideBy is a positive integer of at most 86,400; fn decides the shape', () => {
    const m = (extra: object) => ({ ...clone(), measures: [{ key: 'm', label: 'M', fn: 'sum', ref: 'state.seconds', ...extra }] });
    assert.equal(parses(m({ divideBy: 86_400 })), true);
    for (const divideBy of [0, -1, 86_401, 1.5]) assert.equal(parses(m({ divideBy })), false, String(divideBy));
    assert.equal(parses({ ...clone(), measures: [{ key: 'm', label: 'M', fn: 'sum' }] }), false, 'sum needs a ref');
    assert.equal(parses({ ...clone(), measures: [{ key: 'm', label: 'M', fn: 'count' }] }), true);
    assert.equal(parses({ ...clone(), measures: [{ key: 'm', label: 'M', fn: 'median', ref: 'x' }] }), false);
  });

  test('atTimeOf and at: at_time are for table sources, at most 2 at-time dimensions', () => {
    const table = { ...clone(), source: { kind: 'table', table: 'vehicles' } };
    assert.equal(parses({ ...table, atTimeOf: 'created_at' }), true);
    assert.equal(parses({ ...clone(), atTimeOf: 'created_at' }), false);
    assert.equal(parses({ ...table, dimensions: [{ key: 'h', label: 'H', ref: 'hub_code', at: 'at_time' }] }), false, 'at_time on a table source needs atTimeOf');
    assert.equal(parses({ ...table, atTimeOf: 'created_at', dimensions: [{ key: 'h', label: 'H', ref: 'hub_code', at: 'at_time' }] }), true);
    const at = (n: number) => ({ ...table, dimensions: Array.from({ length: n }, (_, i) => ({ key: `d${i}`, label: 'D', ref: 'hub_code', at: 'at_time' })) });
    assert.equal(parses({ ...at(2), atTimeOf: 'created_at' }), true);
    assert.equal(parses({ ...at(3), atTimeOf: 'created_at' }), false);
  });
});

describe('[reports] phase 2 variant', () => {
  test('spec 14.7 (hub at the time, state_time source) parses', () => {
    const d = clone() as Record<string, unknown>;
    d.joins = [{ as: 'hub_then', dimension: 'hub' }];
    d.dimensions = [
      { key: 'day', label: 'Day', ref: 'state.day' },
      { key: 'vehicle', label: 'Vehicle', ref: 'id' },
      { key: 'registration', label: 'Registration', ref: 'registration' },
      { key: 'hub', label: 'Hub (at the time)', ref: 'hub', at: 'at_time' },
      { key: 'hub_name', label: 'Hub name', ref: 'hub_then.name' },
      { key: 'hub_code', label: 'Hub code (at the time)', ref: 'hub_code', at: 'at_time', scope: true },
      { key: 'city_code', label: 'City code', ref: 'city_code', scope: true },
    ];
    assert.equal(ReportDefinitionSchema.safeParse(d).success, true);
  });
});

describe('[reports] DTOs and params', () => {
  test('ReportRowsParamsSchema is strict string params', () => {
    assert.equal(ReportRowsParamsSchema.safeParse({ filters: '[]', sort: 'day', after: 'x', limit: '50', groupBy: 'day,hub' }).success, true);
    assert.equal(ReportRowsParamsSchema.safeParse({}).success, true);
    assert.equal(ReportRowsParamsSchema.safeParse({ search: 'x' }).success, false);
  });

  // #957: the one-report read names the refresh time like the list model does (`lastRefreshAt`); `lastRefresh` (the object) stays for a release.
  test('the one-report DTO carries lastRefreshAt like the list model, next to lastRefresh', () => {
    const base = {
      id: 'r1', key: 'k', name: 'N', description: null, definition: VEHICLE_UTILISATION, status: 'ready', liveHash: 'abc', draftDiffers: false,
      schedule: null, refreshOnChange: false, debounceSeconds: 300, nextRefreshAt: null, lockVersion: 0,
    };
    const parsed = ReportDTOSchema.parse({ ...base, lastRefresh: { at: '2026-10-03T00:00:00Z', rows: 10, ms: 40 }, lastRefreshAt: '2026-10-03T00:00:00Z' });
    assert.equal(parsed.lastRefreshAt, '2026-10-03T00:00:00Z');
    assert.deepEqual(parsed.lastRefresh, { at: '2026-10-03T00:00:00Z', rows: 10, ms: 40 });
    assert.equal(ReportDTOSchema.parse({ ...base, lastRefresh: null, lastRefreshAt: null }).lastRefreshAt, null);
  });

  test('the DTOs parse their documented shapes', () => {
    const report = {
      id: 'r1', key: 'vehicle_utilisation', name: 'Vehicle utilisation', description: null, definition: VEHICLE_UTILISATION,
      status: 'ready', liveHash: 'abc', draftDiffers: false, schedule: '0 * * * *', refreshOnChange: false, debounceSeconds: 300,
      lastRefresh: { at: '2026-10-03T00:00:00Z', rows: 10, ms: 40 }, lastRefreshAt: '2026-10-03T00:00:00Z', nextRefreshAt: null, lockVersion: 0,
    };
    assert.equal(ReportDTOSchema.safeParse(report).success, true);
    assert.equal(ReportDTOSchema.safeParse({ ...report, status: 'weird' }).success, false);
    assert.equal(
      ReportSummaryDTOSchema.safeParse({ id: 'r1', key: 'k1', name: 'N', description: null, source: 'vehicles', status: 'draft', lastRefreshAt: null, nextRefreshAt: null, rows: null }).success,
      true,
    );
    assert.equal(
      ReportRefreshDTOSchema.safeParse({ id: 'f1', reportId: 'r1', trigger: 'manual', status: 'failed', requestedBy: null, startedAt: null, finishedAt: null, rows: null, ms: null, error: { code: 'report_too_large', message: 'm' }, createdAt: 'x' }).success,
      true,
    );
    assert.equal(
      ReportRowsResultSchema.safeParse({
        columns: [{ key: 'day', label: 'Day', kind: 'dimension', type: 'date', bucket: null, fn: null, unit: null }, { key: 'u', label: 'Utilisation', kind: 'measure', type: 'number', bucket: null, fn: 'percent', unit: 'percent' }],
        rows: [{ day: '2026-10-01' }], nextCursor: null, total: 1, totalIsEstimate: false, truncated: false,
        refreshedAt: null, nextRefreshAt: null, stale: false, failed: false, caveats: [{ kind: 'current_value', dimension: 'hub', message: 'Hub is current' }],
      }).success,
      true,
    );
    assert.equal(
      ReportAccessDTOSchema.safeParse({
        grants: [{ roleKey: 'city_manager', actions: ['view', 'export'] }],
        overrides: [{ measureKey: 'utilisation', roleKey: 'city_manager', kMin: 5 }],
        coverage: [{ roleKey: 'city_manager', ok: true, reasons: [] }],
      }).success,
      true,
    );
  });
});

describe('[reports] platform surface', () => {
  test('manage_reports is the 20th permission', () => {
    assert.equal(PERMISSION_KEYS[19], 'manage_reports');
  });
  test('error codes', () => {
    assert.deepEqual(ERROR_CODES.report_not_ready, { family: 'PT409', status: 409 });
    assert.deepEqual(ERROR_CODES.report_scope_unsupported, { family: 'PT403', status: 403 });
    assert.deepEqual(ERROR_CODES.report_too_large, { family: 'PT422', status: 422 });
    assert.deepEqual(ERROR_CODES.in_use_by_report, { family: 'PT409', status: 409 });
  });
  test('the reports workspace flag', () => {
    assert.equal(WorkspaceSettingsSchema.safeParse({ reports: { enabled: true } }).success, true);
    assert.equal(WorkspaceSettingsSchema.safeParse({ reports: {} }).success, true);
    assert.equal(WorkspaceSettingsSchema.safeParse({ reports: { enabled: 'yes' } }).success, false);
  });
  test('job kinds', () => assert.deepEqual([...REPORT_JOB_KINDS], ['build_report', 'refresh_report', 'requeue_blanked_reports']));
  test('REPORT_LIMITS carries the spec 11.3 values', () => {
    assert.deepEqual({ ...REPORT_LIMITS }, {
      keyMin: 2, keyMax: 40, maxReportsPerWorkspace: 50, maxDimensions: 8, maxMeasures: 20, maxHops: 3, maxJoins: 5,
      windowDaysMin: 1, windowDaysMax: 400, divideByMax: 86_400, maxAtTimeDimensions: 2, maxRows: 5_000_000,
      maxExtraIndexes: 3, refreshTimeoutMs: 600_000, concurrentRefreshesPerWorkspace: 1, concurrentRefreshesPerBox: 2,
      scheduleMinIntervalMinutes: 15, manualRefreshPerReportPerMinute: 1, manualRefreshPerWorkspacePerHour: 20,
      debounceSecondsMin: 60, debounceSecondsMax: 3600, debounceSecondsDefault: 300, changeRefreshMinGapMinutes: 5,
      rollupMaxGroups: 10_000, previewRows: 200, previewTimeoutMs: 15_000, readTimeoutMs: 1500, pageSizeDefault: 100,
      pageSizeMax: 500, maxSortKeys: 3, refreshLogKept: 100, kMinMin: 2, kMinMax: 100, kMinFloor: 5, trackedColumnsPerTable: 10,
    });
  });
});

describe('[reports] request schemas', () => {
  const def = () => ({ ...clone(), source: { kind: 'table', table: 'vehicles' }, display: undefined });
  test('create takes key, name, optional description, a definition; unknown fields are refused', () => {
    assert.equal(ReportCreateRequestSchema.safeParse({ key: 'util', name: 'Util', definition: def() }).success, true);
    assert.equal(ReportCreateRequestSchema.safeParse({ key: 'util', name: 'Util', description: null, definition: def() }).success, true);
    assert.equal(ReportCreateRequestSchema.safeParse({ key: 'util', name: ' ', definition: def() }).success, false);
    assert.equal(ReportCreateRequestSchema.safeParse({ key: 'util', name: 'U', definition: def(), extra: 1 }).success, false);
    // a bad key is the server's invalid_key, so the schema only bounds its length
    assert.equal(ReportCreateRequestSchema.safeParse({ key: 'Bad Key', name: 'U', definition: def() }).success, true);
    assert.equal(ReportCreateRequestSchema.safeParse({ key: 'util', name: 'U', definition: { ...def(), measures: [] } }).success, false);
  });
  test('put definition needs a non-negative integer lockVersion', () => {
    assert.equal(ReportDefinitionPutRequestSchema.safeParse({ definition: def(), lockVersion: 0 }).success, true);
    assert.equal(ReportDefinitionPutRequestSchema.safeParse({ definition: def(), lockVersion: -1 }).success, false);
    assert.equal(ReportDefinitionPutRequestSchema.safeParse({ definition: def(), lockVersion: 1.5 }).success, false);
    assert.equal(ReportDefinitionPutRequestSchema.safeParse({ definition: def() }).success, false);
  });
  test('save result and list query', () => {
    assert.equal(ReportDefinitionSaveDTOSchema.safeParse({ report: {}, problems: [] }).success, false);
    assert.equal(ReportListQuerySchema.safeParse({ q: 'x', status: 'ready' }).success, true);
    assert.equal(ReportListQuerySchema.safeParse({ status: 'nope' }).success, false);
  });
  test('schedule: cron or null, debounce within 60-3600', () => {
    assert.equal(ReportScheduleRequestSchema.safeParse({ cron: '0 6 * * *', refreshOnChange: false }).success, true);
    assert.equal(ReportScheduleRequestSchema.safeParse({ cron: null, refreshOnChange: true, debounceSeconds: 300 }).success, true);
    assert.equal(ReportScheduleRequestSchema.safeParse({ cron: null, refreshOnChange: true, debounceSeconds: 59 }).success, false);
    assert.equal(ReportScheduleRequestSchema.safeParse({ cron: null, refreshOnChange: true, debounceSeconds: 3601 }).success, false);
    assert.equal(ReportScheduleRequestSchema.safeParse({ cron: '', refreshOnChange: true }).success, false);
    assert.equal(ReportScheduleRequestSchema.safeParse({ cron: null }).success, false);
  });
  test('access put: view and export only; k_min 2-100 or null', () => {
    assert.equal(ReportAccessPutRequestSchema.safeParse({ grants: [{ roleKey: 'ops', actions: ['view', 'export'] }] }).success, true);
    assert.equal(ReportAccessPutRequestSchema.safeParse({ grants: [{ roleKey: 'ops', actions: ['edit'] }] }).success, false);
    const o = (kMin: number | null) => ({ grants: [], overrides: [{ measureKey: 'on_road_hours', roleKey: 'ops', kMin }] });
    assert.equal(ReportAccessPutRequestSchema.safeParse(o(null)).success, true);
    assert.equal(ReportAccessPutRequestSchema.safeParse(o(2)).success, true);
    assert.equal(ReportAccessPutRequestSchema.safeParse(o(1)).success, false);
    assert.equal(ReportAccessPutRequestSchema.safeParse(o(101)).success, false);
  });
  test('my-reports item', () => {
    const item = { id: 'a', key: 'k', name: 'n', refreshedAt: null, nextRefreshAt: null, failed: false, dimensions: [{ key: 'hub', label: 'Hub' }] };
    assert.equal(MyReportItemSchema.safeParse(item).success, true);
    assert.equal(MyReportItemSchema.safeParse({ id: 'a', key: 'k', name: 'n', refreshedAt: null }).success, false);
  });
});
