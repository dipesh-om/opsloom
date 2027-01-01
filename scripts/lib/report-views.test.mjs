import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { restoreListFilter } from './live-restore.mjs';
import { isMatviewDataEntry, matviewDataNames, refreshReportViewsIn, UNPOPULATED_REPORT_VIEWS_SQL, withoutMatviewData } from './report-views.mjs';

const LIST = [
  ';',
  '; Archive created at 2026-11-01 00:00:00 UTC',
  '214; 1259 16410 TABLE public workspaces wb_owner',
  '494; 1259 24790 MATERIALIZED VIEW data_aa r_one wb_ddl',
  '495; 1259 24791 MATERIALIZED VIEW data_bb r_two wb_ddl',
  '300; 0 16410 TABLE DATA public workspaces wb_owner',
  '8705; 0 24790 MATERIALIZED VIEW DATA data_aa r_one wb_ddl',
  '8706; 0 24791 MATERIALIZED VIEW DATA "data_bb" "r_two" wb_ddl',
  '8707; 0 24790 MATERIALIZED VIEW DATA data_aa r_one wb_ddl',
  '8710; 0 0 COMMENT - MATERIALIZED VIEW DATA data_aa r_one',
].join('\n');

describe('[platform] report views across a restore', () => {
  test('only MATERIALIZED VIEW DATA entries are matched: not the view itself, not a comment, not table data', () => {
    assert.equal(isMatviewDataEntry('8705; 0 24790 MATERIALIZED VIEW DATA data_aa r_one wb_ddl'), true);
    assert.equal(isMatviewDataEntry('494; 1259 24790 MATERIALIZED VIEW data_aa r_one wb_ddl'), false);
    assert.equal(isMatviewDataEntry(';8705; 0 24790 MATERIALIZED VIEW DATA data_aa r_one wb_ddl'), false);
    assert.equal(isMatviewDataEntry('300; 0 16410 TABLE DATA public workspaces wb_owner'), false);
    assert.equal(isMatviewDataEntry('8710; 0 0 COMMENT - MATERIALIZED VIEW DATA data_aa r_one'), false);
  });

  test('the filter comments out each data entry and keeps every other line byte for byte', () => {
    const inLines = LIST.split('\n');
    const out = withoutMatviewData(LIST).split('\n');
    assert.equal(out.length, inLines.length);
    out.forEach((line, i) => assert.equal(line, isMatviewDataEntry(inLines[i]) ? `;${inLines[i]}` : inLines[i]));
    assert.deepEqual(out.filter((l) => l.startsWith(';8')), [
      ';8705; 0 24790 MATERIALIZED VIEW DATA data_aa r_one wb_ddl',
      ';8706; 0 24791 MATERIALIZED VIEW DATA "data_bb" "r_two" wb_ddl',
      ';8707; 0 24790 MATERIALIZED VIEW DATA data_aa r_one wb_ddl',
    ]);
    assert.equal(withoutMatviewData(withoutMatviewData(LIST)), withoutMatviewData(LIST), 'a filtered list is left as it is');
    assert.equal(withoutMatviewData(''), '');
  });

  test('the live restore drops exactly the same data entries (one implementation)', () => {
    const live = restoreListFilter(LIST, { extensions: [], schemas: [] }).split('\n');
    const ours = withoutMatviewData(LIST).split('\n');
    LIST.split('\n').forEach((line, i) => { if (isMatviewDataEntry(line)) assert.equal(live[i], ours[i]); });
  });

  test('the populated views are named once each, sorted, unquoted', () => {
    assert.deepEqual(matviewDataNames(LIST), ['data_aa.r_one', 'data_bb.r_two']);
    assert.deepEqual(matviewDataNames('214; 1259 16410 TABLE public workspaces wb_owner'), []);
  });

  test('the unpopulated-views query joins each data_<key> view to its workspace', () => {
    assert.match(UNPOPULATED_REPORT_VIEWS_SQL, /from pg_matviews m join public\.workspaces w on private\.workspace_schema_name\(w\.id\) = m\.schemaname/);
    assert.match(UNPOPULATED_REPORT_VIEWS_SQL, /where not m\.ispopulated order by 2, 3$/);
  });

  test('each view is refreshed in its own transaction with wb.report_ws set to its workspace; a failure is named and the rest go on', async () => {
    const log = [];
    const c = {
      async query(q, params) {
        log.push(params ? `${q} ${JSON.stringify(params)}` : q);
        if (/refresh materialized view "data_bb"/.test(q)) throw new Error('row value 42 leaked');
        return { rows: [] };
      },
    };
    const failed = await refreshReportViewsIn(c, [{ ws: 'w1', s: 'data_aa', v: 'r_one' }, { ws: 'w2', s: 'data_bb', v: 'r_two' }, { ws: 'w3', s: 'data_cc', v: 'r_three' }]);
    assert.deepEqual(failed, ['data_bb.r_two']);
    assert.deepEqual(log, [
      'begin', `select set_config('wb.report_ws', $1, true), set_config('statement_timeout', '600s', true) ["w1"]`, 'refresh materialized view "data_aa"."r_one"', 'commit',
      'begin', `select set_config('wb.report_ws', $1, true), set_config('statement_timeout', '600s', true) ["w2"]`, 'refresh materialized view "data_bb"."r_two"', 'rollback',
      'begin', `select set_config('wb.report_ws', $1, true), set_config('statement_timeout', '600s', true) ["w3"]`, 'refresh materialized view "data_cc"."r_three"', 'commit',
    ]);
    assert.deepEqual(await refreshReportViewsIn(c, []), []);
  });
});
