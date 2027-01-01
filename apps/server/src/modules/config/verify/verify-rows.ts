import type { EffectiveAccess, SyncPreviewDTO, TableAction, VerifyAccessTest, VerifyDTO, WorkflowSampleRunResult } from '@wb/types';
import { MAX_KEY, redactReportText } from '../plan/leak-guard';

export type VerifyRow = VerifyDTO['rows'][number];
export type VerifyStatus = VerifyRow['status'];

/** The most rows one verify stores; past it one `skipped` row says how many were left out. */
export const MAX_ROWS = 500;

/** Control characters and the bidi overrides/isolates (U+202A-202E, U+2066-2069): a stored text never carries them. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export const row = (objectId: string, check: string, status: VerifyStatus, detail: string): VerifyRow => ({ objectId, check, status, detail });

/**
 * A `skipped` row. `blocking` marks a skip that hides a possible problem (the deadline, a missing right, a rate limit, a limit reached, a kind with no
 * check): `wb verify` exits 1 on it. Without it the skip is neutral (by design: a write operation, a paused schedule, no samples, replay not available).
 */
export const skip = (objectId: string, check: string, detail: string, blocking = false): VerifyRow => ({ ...row(objectId, check, 'skipped', detail), ...(blocking ? { blocking: true } : {}) });

/**
 * A row as it is stored and shown. Every detail is composed of codes, keys and counts, and still passes through the leak guard: a value that got into a
 * detail by mistake (an email, a phone number, a secret-shaped token, a URL) is replaced before it is stored or printed.
 */
export function safeRow(r: VerifyRow): VerifyRow {
  const t = (s: string): string => s.replace(UNSAFE_CHARS, ' ');
  return { objectId: redactReportText(t(r.objectId), MAX_KEY), check: redactReportText(t(r.check), MAX_KEY), status: r.status, detail: redactReportText(t(r.detail)), ...(r.blocking === true ? { blocking: true } : {}) };
}

export function capRows(rows: readonly VerifyRow[]): VerifyRow[] {
  const safe = rows.map(safeRow);
  if (safe.length <= MAX_ROWS) return safe;
  return [...safe.slice(0, MAX_ROWS), skip('deployment', 'verify', `${safe.length - MAX_ROWS} more rows are not shown`, true)];
}

/** Saved samples of one workflow: counts of the outcomes only (a sample's name and snapshot are not in the row). */
export function sampleRow(workflowKey: string, results: readonly Pick<WorkflowSampleRunResult, 'outcome'>[]): VerifyRow {
  const id = `workflow:${workflowKey}`;
  if (results.length === 0) return row(id, 'samples', 'skipped', 'no saved samples');
  const n = (o: string): number => results.filter((r) => r.outcome === o).length;
  const failed = n('fail');
  const counts = `${n('pass')} pass, ${failed} fail, ${n('stale')} stale, ${n('restricted')} restricted, ${n('skipped')} skipped of ${results.length}`;
  if (failed > 0) return row(id, 'samples', 'failing', counts);
  if (n('pass') === 0) return row(id, 'samples', 'skipped', counts);
  return row(id, 'samples', 'working', counts);
}

/** `report:<key>`: only a broken (or failed) build is failing; a report still building, in draft or waiting for its rebuild is not judged. */
export function reportRow(key: string, status: string): VerifyRow {
  const id = `report:${key}`;
  if (status === 'broken' || status === 'failed') return row(id, 'report_build', 'failing', `report status ${status}`);
  if (status === 'ready') return row(id, 'report_build', 'working', 'report status ready');
  return row(id, 'report_build', 'skipped', `report status ${status}`);
}

/** The outcome of one connector test call: the status and the class only, never the error text, the output or the raw exchange (upstream text can carry values). */
export function connectorCallRow(connector: string, operation: string, r: { ok: boolean; status: number | null; responseClass?: string | undefined }): VerifyRow {
  const id = `connector:${connector}`;
  const check = `connector_test:${operation}`;
  if (r.ok) return row(id, check, 'working', `read-only call answered${r.status !== null ? ` (HTTP ${r.status})` : ''}`);
  return row(id, check, 'failing', `read-only call failed${r.status !== null ? ` (HTTP ${r.status})` : ''}${r.responseClass ? `, ${r.responseClass}` : ''}`);
}

/**
 * One row per expectation of an access test, against the effective access of the role (view-as). `actions` says whether the role can do each action,
 * `columns` which level it gets. A column the table does not have is failing (a typo would otherwise pass for "hidden").
 */
export function accessRows(test: Pick<VerifyAccessTest, 'key' | 'actions' | 'columns'>, access: Pick<EffectiveAccess, 'actions' | 'columns'>): VerifyRow[] {
  const id = `accessTest:${test.key}`;
  const out: VerifyRow[] = [];
  for (const [action, want] of Object.entries(test.actions ?? {}) as [TableAction, boolean][]) {
    const can = access.actions.includes(action);
    out.push(row(id, `access:${action}`, can === want ? 'working' : 'failing', can === want ? `${want ? 'can' : 'cannot'} ${action}` : `expected ${want ? 'can' : 'cannot'} ${action}, got ${can ? 'can' : 'cannot'}`));
  }
  for (const [column, want] of Object.entries(test.columns ?? {})) {
    const got = Object.hasOwn(access.columns, column) ? access.columns[column] : undefined;
    if (got === undefined) out.push(row(id, `access:column:${column}`, 'failing', `column ${column} is not in the table`));
    else out.push(row(id, `access:column:${column}`, got === want ? 'working' : 'failing', got === want ? `column ${column} is ${want}` : `expected column ${column} ${want}, got ${got}`));
  }
  if (out.length === 0) out.push(row(id, 'access', 'skipped', 'the expectation names no action or column'));
  return out;
}

/** The 20-row preview of an inflow sync: the number of rows, the number with errors and the column keys that failed. Never a cell value or a source record. */
export function previewRow(inflowKey: string, p: Pick<SyncPreviewDTO, 'rows'>): VerifyRow {
  const id = `inflow:${inflowKey}`;
  const bad = new Set<string>();
  let withErrors = 0;
  for (const r of p.rows) {
    const keys = [...Object.keys(r.errors ?? {}), ...(r.checks ?? []).filter((c) => !c.ok && c.severity === 'block').map((c) => c.key)];
    if (keys.length > 0) withErrors++;
    for (const k of keys) bad.add(k);
  }
  const counts = `${p.rows.length} rows previewed, ${withErrors} with errors`;
  if (withErrors > 0) return row(id, 'inflow_preview', 'failing', `${counts}; columns: ${[...bad].sort().slice(0, 10).join(', ')}`);
  return row(id, 'inflow_preview', 'working', counts);
}

/** The failures an apply recorded, kept as they are: `post_commit` (work after the commit) and `apply` (a failed attempt). Nothing else of a previous value. */
export function carriedRows(previous: VerifyDTO | null): VerifyRow[] {
  const said = 'post-commit work failed: ';
  return (previous?.rows ?? [])
    .filter((r) => (r.check === 'post_commit' || r.check === 'apply') && r.status === 'failing')
    .map((r) => (r.check === 'post_commit' ? row(r.objectId, 'post_commit', 'failing', r.detail.startsWith(said) ? r.detail : `${said}${r.detail}`) : r));
}

/** The rows a verify starts from: what the apply recorded as failed stays failing (a failed deployment never becomes clean by being verified); a deployment with no post-commit failure says so. */
export function postCommitRows(previous: VerifyDTO | null): VerifyRow[] {
  const carried = carriedRows(previous);
  return carried.some((r) => r.check === 'post_commit') ? carried : [row('deployment', 'post_commit', 'working', 'no post-commit failure recorded'), ...carried];
}

/** The objects to check: the ones the deployment changed and every caller (a workflow, form, rule, report or inflow that uses it) of a changed function. */
export function affected(changed: readonly string[], usedBy: (id: string) => readonly string[]): string[] {
  const out = new Set(changed);
  for (const id of changed) if (id.startsWith('function:')) for (const user of usedBy(id)) out.add(user);
  return [...out].sort();
}

/** Kinds with a check in `ConfigVerifyService.verify`. */
export const CHECKED_KINDS: ReadonlySet<string> = new Set(['workflow', 'report', 'connector', 'inflow', 'form']);
/** Kinds whose own change verify has nothing to test (plan and apply checked them: tests, lint, schema, the access matrix); a changed one gets one neutral row per kind. */
const STRUCTURAL_KINDS: ReadonlySet<string> = new Set(['table', 'column', 'rule', 'function', 'role', 'attribute', 'settings', 'rows', 'view', 'tableAccess', 'accessTest']);

const kindOf = (id: string): string => id.slice(0, Math.max(0, id.indexOf(':')));

/**
 * A row for every object verify has no check for, so none passes unchecked in silence:
 *  - a CALLER of a changed function (a rule, a calc column, anything) is blocking, one row per object: it may now be broken and nobody looked;
 *  - a changed object of a structural kind is one neutral row per kind (`<kind>:*`, with the count);
 *  - a changed object of any other kind is blocking, one row per object.
 */
export function unhandledRows(changed: readonly string[], callers: readonly string[]): VerifyRow[] {
  const out: VerifyRow[] = [];
  const said = new Set<string>();
  const callerSet = new Set(callers);
  for (const id of [...callerSet].sort()) {
    const kind = kindOf(id);
    if (!CHECKED_KINDS.has(kind)) {
      said.add(id);
      out.push(skip(id, 'verify_check', `no verify check for kind ${kind}: it uses a changed function and was not checked`, true));
    }
  }
  const counts = new Map<string, number>();
  for (const id of [...new Set(changed)].sort()) {
    const kind = kindOf(id);
    if (CHECKED_KINDS.has(kind) || said.has(id)) continue;
    if (STRUCTURAL_KINDS.has(kind)) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    else out.push(skip(id, 'verify_check', `no verify check for kind ${kind || 'unknown'}`, true));
  }
  for (const [kind, n] of [...counts].sort()) out.push(skip(`${kind}:*`, 'verify_check', `no verify check for kind ${kind} (${n} changed; plan and apply checked them)`));
  return out;
}
