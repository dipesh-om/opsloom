import { Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { type InflowSync, type RuleRef } from '@wb/types';
import { usesNewOps } from '../../../common/logic/legacy';
import { SecretBox } from '../../../common/secrets/secret-box';
import type { ColumnDTO } from '@wb/types';
import { DbService } from '../../../db/db.service';
import type { TenantContext } from '../../../common/request-context';
import { todayIn } from '../../rules/dto';
import { calleesOf, RuleResolver } from '../../rules/rule-resolver';
import { RulesService } from '../../rules/rules.service';
import { isFunctionTransform, type MapLogic } from '../mapping/mapping';
import { readPath } from './json-path';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

const isCalendarDate = (y: string, m: string, d: string): boolean => {
  const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return dt.getUTCFullYear() === Number(y) && dt.getUTCMonth() === Number(m) - 1 && dt.getUTCDate() === Number(d);
};

/**
 * The evaluation date of one record (Track R Task 53): the value at the sync's `asOf` path. An ISO date `YYYY-MM-DD` (a
 * real calendar date) stays as it is; an ISO datetime becomes the date it falls on in the workspace time zone (one with
 * no offset is read as UTC, never server-local). A missing, null or empty value (or no path) is today; a value that is
 * present but not a date is `{error}`, a record error (as in the engine), never a silent fallback to today.
 */
export function recordAsOf(record: unknown, path: string | null | undefined, tz: string | null, today: string): { date: string } | { error: string } {
  if (!path) return { date: today };
  const bad = { error: `The as-of value at ${path} is not a valid date` };
  let v: unknown;
  try {
    v = readPath(record, path);
  } catch {
    return { date: today }; // an unreadable path is a missing value
  }
  if (v === undefined || v === null || v === '') return { date: today };
  if (typeof v !== 'string') return bad;
  const d = DATE_RE.exec(v);
  if (d) return isCalendarDate(d[1]!, d[2]!, d[3]!) ? { date: v } : bad;
  const t = DATETIME_RE.exec(v);
  if (!t || !isCalendarDate(t[1]!, t[2]!, t[3]!)) return bad;
  const at = new Date(t[4] === undefined ? `${v}Z` : v);
  return Number.isNaN(at.getTime()) ? bad : { date: todayIn(tz, at) };
}

type LogicSync = Pick<InflowSync, 'filters' | 'mapping'> & { asOf?: string | null };

/** The rule calls a sync can make (filters, rule and expression transforms), and whether it needs the new evaluator at all. */
export function syncRuleRefs(sync: LogicSync): { refs: RuleRef[]; needed: boolean } {
  const refs: RuleRef[] = [];
  const add = (c: { key: string; version?: number }) => refs.push(c.version === undefined ? { key: c.key } : { key: c.key, version: c.version });
  let needed = sync.asOf !== null && sync.asOf !== undefined;
  if (sync.filters !== null && sync.filters !== undefined) {
    calleesOf(sync.filters).forEach(add);
    needed ||= usesNewOps(sync.filters, 'inflow');
  }
  for (const m of sync.mapping) {
    const t = m.transform;
    if (!t || isFunctionTransform(t)) continue;
    needed = true;
    if ('rule' in t) {
      add(t.pin ? { key: t.rule, version: t.pin } : { key: t.rule });
      // rule calls inside the `expr` sources of its inputs
      for (const src of Object.values(t.inputs ?? {})) if ('expr' in src) calleesOf(src.expr).forEach(add);
    } else calleesOf(t.expression).forEach(add);
  }
  return { refs, needed };
}

/**
 * Resolves what rule filters and transforms need for one batch of records, once per page: each record's evaluation date, and
 * the `RuleSource` holding every rule the sync calls (and their callees) as of those dates. A sync that uses none of this
 * gets `undefined` and no database read, so it maps exactly as before. The read is its own short tenant transaction
 * (workers fetch outside one); a rule published after it is seen by the next page.
 */
@Injectable()
export class InflowRuleLogic {
  constructor(
    private readonly db: DbService,
    private readonly resolver: RuleResolver,
    private readonly rules: RulesService,
    private readonly box: SecretBox,
  ) {}

  /**
   * `columns` (the table's) lets a sync that maps a sensitive column get the key of its row hash (SP-CB-01), derived from the
   * workspace DEK: the hash of an unchanged record then stays equal run to run, and a short identifier cannot be brute-forced from it.
   */
  async forRecords(ctx: TenantContext, sync: LogicSync, records: readonly unknown[], tx?: Transaction<DB>, columns?: readonly ColumnDTO[]): Promise<MapLogic | undefined> {
    const { refs, needed } = syncRuleRefs(sync);
    const sealed = columns !== undefined && sync.mapping.some((m) => columns.some((c) => c.id === m.columnId && c.type === 'sensitive'));
    if (!needed && !sealed) return undefined;
    // the caller's own tenant transaction when it has one (the webhook), else a short one of its own
    const run = <T>(fn: (t: Transaction<DB>) => Promise<T>): Promise<T> => (tx ? fn(tx) : this.db.withTenant(ctx, fn));
    const hashKey = sealed ? await run((t) => this.box.derive(t, ctx.workspaceId, 'inflow-row-hash')) : undefined;
    if (!needed) return { hashKey: hashKey as Buffer };
    return run(async (tx) => {
      const tz = await this.rules.zone(tx, ctx.workspaceId);
      const today = todayIn(tz);
      const dates = new Map<unknown, string>();
      const bad = new Map<unknown, string>();
      for (const r of records) {
        const at = recordAsOf(r, sync.asOf, tz, today);
        if ('error' in at) bad.set(r, at.error);
        else dates.set(r, at.date);
      }
      const roots = [...new Set(dates.values())].flatMap((asOf) => refs.map((ref) => ({ ref, asOf })));
      const source = roots.length === 0 ? undefined : await this.resolver.sourceFor(tx, ctx.workspaceId, roots);
      return { ...(source ? { rules: source } : {}), ...(hashKey ? { hashKey } : {}), asOfFor: (record: unknown) => dates.get(record) ?? today, asOfError: (record: unknown) => bad.get(record) };
    });
  }
}
