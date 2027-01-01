import type { CheckFinding, PlanDTO } from '@wb/types';
import { MAX_CELL, MAX_KEY, redactReportText } from './leak-guard';

/**
 * Plan report: markdown with COUNTS AND RECORD KEYS ONLY (`car_drop #48213`), never a field value.
 *
 * Finding convention (what the checks of Tasks 18, 22 and 23 emit, and which section reads them):
 *   - verdict `blocks`  -> "Blocks" table (any check, including unknown ones)
 *   - verdict `warns`   -> "Warns" table  (any check, including unknown ones)
 *   - check `replay`      with objectId `workflow:<key>` and `count` (rows replayed)   -> "Replay and live state"
 *   - check `live_state`  with objectId `workflow:<key>` and `count` (rows in flight)  -> "Replay and live state"
 *   - check `access`      (any objectId)                                             -> "Access changes", plus plan changes whose kind contains "access" (keys only)
 *   - check `schedule`    objectId `invoker:<key>`, message holds the next runs (ISO text) -> "Schedules"
 *   - check `webhook`     objectId `invoker:<key>`                                    -> "New webhook invokers": the KEY only; message, URL and token are never shown
 * A finding with verdict `safe` shows only in its own section. Unknown checks show only in Blocks / Warns.
 * Every free-text cell passes `redactReportText`; record keys are sorted, capped at 20 per finding (`… and N more`) and 100 characters each.
 * Output is deterministic: findings are sorted by objectId, code, check, message.
 */

export const MAX_RECORD_KEYS = 20;
const NONE = 'none';
const COLUMNS = ['object', 'code', 'message', 'count', 'record keys'] as const;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byFinding = (a: CheckFinding, b: CheckFinding): number => cmp(a.objectId, b.objectId) || cmp(a.code, b.code) || cmp(a.check, b.check) || cmp(a.message, b.message);

/**
 * One table cell: redacted, capped, and safe inside a GFM table. Backslash-escapes `\`, `|`, backtick and `<>[]()` (one pass, so the backslash
 * is escaped first and never doubled): no html, link, image or code span can form from report text.
 */
const cell = (s: string, max: number = MAX_CELL): string => redactReportText(s, max).replace(/\r?\n|\r/g, ' ').replace(/[\\|`<>[\]()]/g, '\\$&');

function keysCell(keys: readonly string[] | undefined): string {
  if (keys === undefined || keys.length === 0) return '';
  const shown = [...keys].sort(cmp).slice(0, MAX_RECORD_KEYS).map((k) => cell(k, MAX_KEY));
  const more = keys.length - shown.length;
  return more > 0 ? `${shown.join(', ')} … and ${more} more` : shown.join(', ');
}

const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]): string =>
  [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');
const section = (title: string, body: string | null): string => `## ${title}\n\n${body ?? NONE}`;

const findingRow = (f: CheckFinding): string[] => [cell(f.objectId), cell(f.code), cell(f.message), f.count === undefined ? '' : String(f.count), keysCell(f.recordKeys)];
const findingTable = (fs: readonly CheckFinding[]): string | null => (fs.length === 0 ? null : table(COLUMNS, fs.map(findingRow)));
const keyOf = (objectId: string, prefix: string): string => (objectId.startsWith(prefix) ? objectId.slice(prefix.length) : objectId);

function replaySection(fs: readonly CheckFinding[]): string | null {
  const per = new Map<string, { replay: string; live: string }>();
  for (const f of fs) {
    if (f.check !== 'replay' && f.check !== 'live_state') continue;
    const key = keyOf(f.objectId, 'workflow:');
    const e = per.get(key) ?? { replay: '', live: '' };
    const n = f.count === undefined ? '' : String(f.count);
    if (f.check === 'replay') e.replay = n;
    else e.live = n;
    per.set(key, e);
  }
  if (per.size === 0) return null;
  const rows = [...per.entries()].sort((a, b) => cmp(a[0], b[0])).map(([k, v]) => [cell(k), v.replay, v.live]);
  return table(['workflow', 'replayed', 'live in flight'], rows);
}

export function renderPlanReport(plan: PlanDTO): string {
  const findings = [...plan.findings].sort(byFinding);
  const n = (op: string): number => plan.changes.filter((c) => c.op === op).length;
  const blocks = findings.filter((f) => f.verdict === 'blocks');
  const warns = findings.filter((f) => f.verdict === 'warns');

  const accessChanges = plan.changes
    .filter((c) => /access/i.test(c.kind))
    .map((c) => `${cell(c.op)} ${cell(c.kind)} ${cell(c.key)}`)
    .sort();
  const accessFindings = findings.filter((f) => f.check === 'access');
  const access = accessChanges.length + accessFindings.length === 0 ? null : [...accessChanges.map((c) => `- ${c}`), findingTable(accessFindings)].filter((x) => x !== null && x !== '').join('\n\n');

  const schedules = findings.filter((f) => f.check === 'schedule');
  const webhooks = findings.filter((f) => f.check === 'webhook');

  return (
    [
      `**Plan summary:** ${n('add')} adds, ${n('change')} changes, ${n('rename')} renames, ${n('remove')} removes; ${blocks.length} blocks, ${warns.length} warns`,
      section('Blocks', findingTable(blocks)),
      section('Warns', findingTable(warns)),
      section('Replay and live state', replaySection(findings)),
      section('Access changes', access),
      section('Schedules', schedules.length === 0 ? null : table(['schedule', 'code', 'next runs'], schedules.map((f) => [cell(keyOf(f.objectId, 'invoker:')), cell(f.code), cell(f.message)]))),
      section('New webhook invokers', webhooks.length === 0 ? null : table(['invoker key', 'code'], webhooks.map((f) => [cell(keyOf(f.objectId, 'invoker:')), cell(f.code)]))),
    ].join('\n\n') + '\n'
  );
}
