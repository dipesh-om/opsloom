import { isDeepStrictEqual } from 'node:util';
import type { Change, PackageModel } from '@wb/config-format';
import { REPORT_LIMITS, type CheckFinding, type FilterItem } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { assertScheduleInterval } from '../../reports/report-schedule';
import { nextRunAt } from '../../inflow/syncs/schedule';
import { countSource } from '../../rows/query/compile';
import { countStatement } from '../../rows/query/total';
import { withRole } from '../../tables/ddl/ddl-executor';
import { TableCatalog } from '../../tables/table-catalog';
import type { CheckInput, PlanCheck } from '../plan/checks';
import { finding } from './finding';

const catalog = new TableCatalog();

/** A schedule that fires within this long of the plan is warned about. */
const SOON_MS = 10 * 60_000;
/** A fan-out that starts more runs than this is warned about. */
const FAN_OUT_MAX = 500;
/** The row count of a fan-out is bounded (a count of a huge table is not worth the time): the finding says "at least" past this. */
const COUNT_CAP = 10_000;
const COUNT_TIMEOUT_MS = 30_000;
const IST_MS = 330 * 60_000;

/** `2026-10-21 09:30 IST`. */
export const istText = (d: Date): string => `${new Date(d.getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' ')} IST`;

interface Sched {
  /** The id the schedule gate uses (`workflow:<wf>.<invoker>`, `inflow:<key>`, `report:<key>`). */
  id: string;
  cron: string;
  enabled: boolean;
  /** A report's refresh schedule (it has a minimum interval of its own). */
  report?: boolean;
  fanOut?: { table: string; filters?: FilterItem[] };
}

type Invoker = PackageModel['workflows'][string]['workflow']['invokers'][number];
const scheduleOf = (inv: Invoker): { cron: string } | undefined => (inv.kind === 'schedule' && typeof inv.config.cron === 'string' ? { cron: inv.config.cron } : undefined);

/** The schedules a plan adds or changes, as the environment lets them run (the desired model is the gated one: a paused schedule is `enabled: false`; a paused report is named by `paused`). */
function changed(i: CheckInput): Sched[] {
  const out: Sched[] = [];
  for (const c of i.changes as Change[]) {
    if (c.op !== 'add' && c.op !== 'change' && c.op !== 'rename') continue;
    const from = c.op === 'rename' && c.fromKey !== undefined ? c.fromKey : c.key;
    if (c.kind === 'workflow') {
      for (const inv of i.desired.workflows[c.key]?.workflow.invokers ?? []) {
        const s = scheduleOf(inv);
        if (!s) continue;
        const was = i.current.workflows[from]?.workflow.invokers?.find((x) => x.key === inv.key);
        if (was !== undefined && isDeepStrictEqual(was, inv)) continue;
        const fan = inv.config.fanOut as { table?: unknown; filters?: unknown } | null | undefined;
        out.push({
          id: `workflow:${c.key}.${inv.key}`,
          cron: s.cron,
          enabled: inv.enabled !== false,
          ...(fan && typeof fan.table === 'string' ? { fanOut: { table: fan.table, ...(Array.isArray(fan.filters) ? { filters: fan.filters as FilterItem[] } : {}) } } : {}),
        });
      }
    } else if (c.kind === 'inflow') {
      const sync = i.desired.inflows[c.key]?.sync;
      if (!sync || sync.trigger !== 'schedule' || sync.scheduleCron === null) continue;
      const was = i.current.inflows[from]?.sync;
      if (was !== undefined && was.trigger === sync.trigger && was.scheduleCron === sync.scheduleCron && was.enabled === sync.enabled) continue;
      out.push({ id: `inflow:${c.key}`, cron: sync.scheduleCron, enabled: sync.enabled });
    } else if (c.kind === 'report') {
      // the schedule as the package says it (`resolved`): where the environment pauses a report the gated `desired` has none, and a bad cron must still be found in dev and QA
      const cron = i.resolved.reports?.[c.key]?.schedule;
      if (cron == null) continue;
      if (i.current.reports?.[from]?.schedule === cron) continue;
      out.push({ id: `report:${c.key}`, cron, enabled: true, report: true });
    }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The rows a fan-out would start a run for, bounded; null when the table, or a column the filters name, is not in the target yet (any other error is thrown). */
export async function fanOutRows(i: CheckInput, f: NonNullable<Sched['fanOut']>): Promise<number | null> {
  const t = (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${i.ctx.workspaceId}::uuid and key = ${f.table} and archived_at is null`.execute(i.tx)).rows[0];
  if (!t) return null;
  try {
    // read committed, where the schema-version guard of the catalog can run (the plan's own transaction is a snapshot)
    return await i.reader(async (tx) => {
      const meta = await catalog.load(tx, t.id, { workspaceId: i.ctx.workspaceId });
      const src = countSource(meta, { filters: f.filters ?? [] }, null);
      // a slow filter on a big table must not stall the plan or an apply: the count is cancelled after COUNT_TIMEOUT_MS and the setting is put back (same pattern as the data checks)
      const before = (await sql<{ v: string }>`select current_setting('statement_timeout') v`.execute(tx)).rows[0]?.v ?? '0';
      await sql`select set_config('statement_timeout', ${String(COUNT_TIMEOUT_MS)}, true)`.execute(tx);
      const n = await withRole(tx, 'wb_app', async () => Number((await countStatement(src.rel, src.where, COUNT_CAP).execute(tx)).rows[0]?.n ?? 0));
      await sql`select set_config('statement_timeout', ${before}, true)`.execute(tx);
      return n;
    });
  } catch (err) {
    // only the expected case: a filter on a column the target lacks (a new column; the apply creates it first), so there is nothing to count today.
    // Anything else (a permission, a compile or a database error) fails the check, and so the plan, with its code
    if (err instanceof PlatformError && err.code === 'unknown_column') return null;
    throw err;
  }
}

/**
 * Each schedule the plan adds or changes (workflow schedule invokers, inflow syncs on a schedule, reports with a refresh schedule): the cron is validated
 * (`cron_invalid`: five-field standard syntax, IST, the same parser the engine runs), its next 3 run times are listed in IST (a `safe` finding, `next_runs`),
 * it warns when it fires within 10 minutes of the plan (`fires_soon`) and when its fan-out would start more than 500 runs (`fan_out_large`, the fan-out's own
 * filters counted on the live table, read only). Run times and counts only: never a payload, a row or a value. `cron_invalid` is a fact of the package (check
 * `schedules`, never acceptable); the warnings are not blockers.
 */
export const schedulesCheck: PlanCheck = {
  name: 'schedules',
  async run(i) {
    const out: CheckFinding[] = [];
    const paused = new Set(i.paused.map((p) => p.key));
    for (const s of changed(i)) {
      let first: Date;
      try {
        first = nextRunAt(s.cron, i.now);
      } catch {
        out.push(finding('schedules', 'blocks', s.id, 'cron_invalid', 'The schedule is not a valid five-field cron expression (minute hour day-of-month month day-of-week, IST)', 1));
        continue;
      }
      if (s.report) {
        try {
          assertScheduleInterval(s.cron, i.now);
        } catch (err) {
          if (!(err instanceof PlatformError)) throw err;
          out.push(finding('schedules', 'blocks', s.id, 'cron_invalid', `The schedule fires more often than a report may refresh (at most every ${REPORT_LIMITS.scheduleMinIntervalMinutes} minutes)`, 1));
          continue;
        }
      }
      const runs = [first];
      for (let n = 1; n < 3; n++) runs.push(nextRunAt(s.cron, runs[n - 1]!));
      const off = !s.enabled || paused.has(s.id);
      out.push(finding('schedules', 'safe', s.id, 'next_runs', `${off ? 'Not running in this environment; once enabled it runs at' : 'Next runs'}: ${runs.map(istText).join(', ')}`, runs.length));
      if (off) continue;
      if (first.getTime() - i.now.getTime() <= SOON_MS) out.push(finding('schedules', 'warns', s.id, 'fires_soon', `The schedule fires at ${istText(first)}, within 10 minutes of this plan`, 1));
      if (s.fanOut) {
        const n = await fanOutRows(i, s.fanOut);
        if (n !== null && n > FAN_OUT_MAX) out.push(finding('schedules', 'warns', s.id, 'fan_out_large', `Each run of the schedule starts ${n >= COUNT_CAP ? 'at least ' : ''}${n} runs (more than ${FAN_OUT_MAX})`, n));
      }
    }
    return out;
  },
};
