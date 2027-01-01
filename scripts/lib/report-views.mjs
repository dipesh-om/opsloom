// Report views (the materialized views in the per-workspace data_<key> schemas) across a pg_restore. Shared by the CI stack restore
// (scripts/stack.mjs up --tier) and the live restore (scripts/lib/live-restore.mjs, scripts/seed/live-restore.mjs), so the two cannot drift.
//
// Why: a dump holds a `MATERIALIZED VIEW DATA` entry (a REFRESH) for each populated view. The refresh runs as the view owner (wb_ddl), whose
// report_refresh policies on the source tables read `wb.report_ws`; pg_restore sets row_security=off and nothing sets wb.report_ws, so Postgres
// refuses the refresh ("query would be affected by row-level security policy"). So the restore skips those entries and refreshes each view
// afterwards as wb_ddl with wb.report_ws set to its own workspace.

const MATVIEW_DATA = /^\d+;\s+\d+\s+\d+\s+MATERIALIZED VIEW DATA\s/;

/** Whether a `pg_restore --list` line is a `MATERIALIZED VIEW DATA` entry (the refresh of a populated view). */
export function isMatviewDataEntry(line) {
  return MATVIEW_DATA.test(String(line));
}

/** The `pg_restore --list` text with every `MATERIALIZED VIEW DATA` entry commented out (`;`); every other line is kept as it is. */
export function withoutMatviewData(list) {
  return String(list)
    .split('\n')
    .map((line) => (isMatviewDataEntry(line) ? `;${line}` : line))
    .join('\n');
}

const MATVIEW_DATA_NAME = /^\d+;\s+\d+\s+\d+\s+MATERIALIZED VIEW DATA\s+(\S+)\s+(\S+)/;
const unquote = (x) => x.replace(/^"(.*)"$/, '$1');

/** The `schema.view` names of the `MATERIALIZED VIEW DATA` entries of a `pg_restore --list` (the views the dump holds populated), sorted, once each. */
export function matviewDataNames(list) {
  const out = new Set();
  for (const line of String(list).split('\n')) {
    const m = MATVIEW_DATA_NAME.exec(line);
    if (m) out.add(`${unquote(m[1])}.${unquote(m[2])}`);
  }
  return [...out].sort();
}

/** Every unpopulated report view with its workspace: rows `{ ws, s, v }` (workspace id, schema, view), by schema then view. */
export const UNPOPULATED_REPORT_VIEWS_SQL = `select w.id as ws, m.schemaname as s, m.matviewname as v from pg_matviews m join public.workspaces w on private.workspace_schema_name(w.id) = m.schemaname
        where not m.ispopulated order by 2, 3`;

/**
 * Refreshes each view on `c`, a client that is already wb_ddl (the view owner), one transaction per view with wb.report_ws set to the view's
 * workspace (what the report_refresh policies read). A view that fails is rolled back and named; the error itself (which may quote values)
 * is not kept. Returns the `schema.view` names that could not be refreshed, in order; the caller decides whether that is fatal.
 */
export async function refreshReportViewsIn(c, views) {
  const failed = [];
  for (const { ws, s, v } of views) {
    try {
      await c.query('begin');
      await c.query("select set_config('wb.report_ws', $1, true), set_config('statement_timeout', '600s', true)", [ws]);
      await c.query(`refresh materialized view ${JSON.stringify(s)}.${JSON.stringify(v)}`);
      await c.query('commit');
    } catch {
      await c.query('rollback').catch(() => {});
      failed.push(`${s}.${v}`);
    }
  }
  return failed;
}
