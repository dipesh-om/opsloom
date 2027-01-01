import { Inject, Injectable } from '@nestjs/common';
import { type CompareNoteRequest, type CompareReportDTO, type CompareRequest, isUuid, uuidv7, type QueueMessage, type CalcSpec } from '@wb/types';
import { sql, type Selectable, type Transaction } from 'kysely';
import { isHidden } from '../../common/access/column-levels';
import { ROW_ACCESS, type RowAccessPort } from '../../common/access/row-access.port';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { notFound, PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB, RuleCompareReports } from '../../db/schema.generated';
import { assertViewable } from '../rows/query/access-scope';
import { TableCatalog } from '../tables/table-catalog';
import { AuditService } from '../workspace/audit.service';
import { inputColumnsOf } from './calc-eval';
import { CALC_SOURCE, type CalcSource } from './calc-source.port';
import { RuleResolver } from './rule-resolver';
import { RulesService } from './rules.service';

type ReportRow = Selectable<RuleCompareReports>;
type Diff = CompareReportDTO['differences'][number];

export const COMPARE_JOB_KIND = 'rules_compare';
/** Reports listed per table. */
const COMPARE_LIST_MAX = 50;

const rowScoped = (): PlatformError =>
  new PlatformError('missing_permission', 'A comparison covers every row; your access is limited to some rows', { permission: 't:view', reason: 'row_scope' });

/** Did the signer start the report? A report without a recorded starter (from before the column) never matches. */
export function signerIsStarter(createdBy: string | null, signer: string | null): boolean {
  return createdBy !== null && signer !== null && createdBy === signer;
}

function toCompareDTO(r: ReportRow, withDifferences = true): CompareReportDTO {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    tableId: r.table_id,
    columnKey: r.column_key,
    ruleId: r.rule_id,
    versionNo: r.version_no,
    status: r.status as CompareReportDTO['status'],
    counts: r.counts as CompareReportDTO['counts'],
    differences: withDifferences ? (r.differences as Diff[]) : [],
    signedOffBy: r.signed_off_by,
    signedOffAt: r.signed_off_at === null ? null : new Date(r.signed_off_at).toISOString(),
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/** Is every difference of the report listed and does each carry a note? (What sign-off needs.) */
export function readyToSign(r: Pick<CompareReportDTO, 'counts' | 'differences'>): boolean {
  const listed = r.differences.length;
  return r.counts.different + r.counts.errors === listed && r.differences.every((d) => typeof d.note === 'string' && d.note.trim() !== '');
}

/**
 * Comparison reports of a calculated column against its stored values (spec §12.7, Track R Task 29). `publish_rules` on
 * every route. A report holds stored and computed values of every row, so it is built and read only by someone who sees
 * the whole table: the table, the calculated column and its inputs, and every row (no row scope). Creating one writes the
 * report row and enqueues the `rules_compare` job (`RulesCompareConsumer`); nothing of the table is written.
 */
@Injectable()
export class RuleCompareService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly rules: RulesService,
    private readonly resolver: RuleResolver,
    private readonly catalog: TableCatalog,
    @Inject(ROW_ACCESS) private readonly access: RowAccessPort,
    @Inject(CALC_SOURCE) private readonly calcs: CalcSource,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
  ) {}

  /** 202. 404 for a foreign table, 422 `hidden_column` / `validation_failed` / `invalid_calc` / `rule_error`, 409 `conflict` while one is building. */
  start(ctx: TenantContext, req: CompareRequest): Promise<CompareReportDTO> {
    if (!isUuid(req.tableId)) throw notFound();
    return this.db.withTenant(ctx, async (tx) => {
      const calc = await this.#checkAccess(tx, ctx, req.tableId, req.columnKey, true);
      if (calc.rule === undefined) throw new PlatformError('invalid_calc', 'Only a column calculated by a rule can be compared', { columnKey: req.columnKey });
      const rule = await tx.selectFrom('rules').select(['id', 'key']).where('workspace_id', '=', ctx.workspaceId).where('key', '=', calc.rule).executeTakeFirst();
      if (!rule) throw new PlatformError('rule_error', `Rule ${calc.rule} does not exist`, { rule: calc.rule });
      const today = await this.rules.today(tx, ctx.workspaceId);
      const inForce = await this.resolver.resolve(tx, ctx.workspaceId, calc.pin ? { key: calc.rule, version: calc.pin } : { key: calc.rule }, today);
      if (!inForce) throw new PlatformError('rule_error', `Rule ${calc.rule} has no version in force`, { rule: calc.rule });
      // one comparison at a time per column (an advisory lock per column serialises starts, so two cannot both pass the check)
      await sql`select pg_advisory_xact_lock(hashtextextended(${`rules_compare:${req.tableId}:${req.columnKey}`}, 0))`.execute(tx);
      const building = await tx
        .selectFrom('rule_compare_reports')
        .select('id')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('table_id', '=', req.tableId)
        .where('column_key', '=', req.columnKey)
        .where('status', '=', 'building')
        .where('created_at', '>', sql<Date>`now() - interval '1 hour'`) // a job lost long ago does not block the column for good
        .executeTakeFirst();
      if (building) throw new PlatformError('conflict', 'A comparison of this column is already being built', { reportId: building.id });
      const row = await tx
        .insertInto('rule_compare_reports')
        .values({ workspace_id: ctx.workspaceId, table_id: req.tableId, column_key: req.columnKey, rule_id: rule.id, version_no: inForce.versionNo, status: 'building', created_by: ctx.actor.userId })
        .returningAll()
        .executeTakeFirstOrThrow();
      const msg: QueueMessage = {
        workspaceId: ctx.workspaceId,
        kind: COMPARE_JOB_KIND,
        jobId: uuidv7(),
        idempotencyKey: `${COMPARE_JOB_KIND}:${row.id}`,
        depth: 0,
        rootRunId: null,
        payload: { reportId: row.id },
      };
      await this.jobs.enqueue(tx, msg);
      return toCompareDTO(row);
    });
  }

  /** One report with its differences. 404 for a foreign report or one the caller may not see in full. */
  get(ctx: TenantContext, reportId: string): Promise<CompareReportDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const r = await this.#report(tx, ctx, reportId);
      await this.#checkAccess(tx, ctx, r.table_id, r.column_key, false);
      return toCompareDTO(r);
    });
  }

  /** The newest reports of a table (without their differences: read one for those). */
  list(ctx: TenantContext, tableId: string): Promise<CompareReportDTO[]> {
    if (!isUuid(tableId)) throw notFound();
    return this.db.withTenant(ctx, async (tx) => {
      const { access } = await this.#checkTable(tx, ctx, tableId);
      if (access.rowPredicate.view) throw rowScoped();
      const rows = await tx
        .selectFrom('rule_compare_reports')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('table_id', '=', tableId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(COMPARE_LIST_MAX)
        .execute();
      // only the reports the caller could open (the same gate as `get`): a column hidden from them is not even named
      const visible = new Map<string, boolean>();
      const out: CompareReportDTO[] = [];
      for (const r of rows) {
        if (!visible.has(r.column_key)) visible.set(r.column_key, await this.#mayOpen(tx, ctx, r.table_id, r.column_key));
        if (visible.get(r.column_key)) out.push(toCompareDTO(r, false));
      }
      return out;
    });
  }

  /** Sets the note of one difference. 404 for a row that is not among them, 409 `conflict` (reason `invalid_state`) unless the report is `ready`. */
  note(ctx: TenantContext, reportId: string, req: CompareNoteRequest): Promise<CompareReportDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const r = await this.#report(tx, ctx, reportId, true);
      await this.#checkAccess(tx, ctx, r.table_id, r.column_key, false);
      if (r.status !== 'ready') throw new PlatformError('conflict', 'Notes can be added to a finished report that is not signed off', { reason: 'invalid_state', status: r.status });
      const diffs = r.differences as Diff[];
      const i = diffs.findIndex((d) => d.rowId === req.rowId);
      if (i < 0) throw notFound();
      diffs[i] = { ...diffs[i], note: req.note };
      const updated = await tx
        .updateTable('rule_compare_reports')
        .set({ differences: JSON.stringify(diffs) })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', r.id)
        .where('status', '=', 'ready')
        .returningAll()
        .executeTakeFirstOrThrow();
      return toCompareDTO(updated);
    });
  }

  /** 409 `conflict` (reason `invalid_state`) unless the report is `ready`, lists every difference and each has a note. Audited as `compare.signed_off`. */
  signOff(ctx: TenantContext, reportId: string): Promise<CompareReportDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const r = await this.#report(tx, ctx, reportId, true);
      await this.#checkAccess(tx, ctx, r.table_id, r.column_key, false);
      const dto = toCompareDTO(r);
      if (r.status !== 'ready') throw new PlatformError('conflict', 'Only a finished report can be signed off', { reason: 'invalid_state', status: r.status });
      if (!readyToSign(dto)) {
        const open = dto.differences.filter((d) => typeof d.note !== 'string' || d.note.trim() === '').length;
        throw new PlatformError('conflict', 'Every difference needs a note before sign-off', {
          reason: 'invalid_state',
          withoutNote: open,
          unlisted: Math.max(0, dto.counts.different + dto.counts.errors - dto.differences.length),
        });
      }
      await this.#checkCurrent(tx, ctx, r);
      // four-eyes (hardening 4): with `settings.rules.publisherMustDiffer` the signer is not whoever started the report
      // (a report from before `created_by` has no starter: nothing to compare). Notes by the starter stay allowed.
      if (signerIsStarter(r.created_by, ctx.actor.userId) && (await this.#mustDiffer(tx, ctx.workspaceId))) {
        throw new PlatformError('four_eyes', 'Whoever started the comparison cannot sign it off; another signer must', { reportId: r.id });
      }
      const updated = await tx
        .updateTable('rule_compare_reports')
        .set({ status: 'signed_off', signed_off_by: ctx.actor.userId, signed_off_at: sql<Date>`now()` })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', r.id)
        .where('status', '=', 'ready')
        .returningAll()
        .executeTakeFirstOrThrow();
      const rule = await tx.selectFrom('rules').select('key').where('workspace_id', '=', ctx.workspaceId).where('id', '=', r.rule_id).executeTakeFirstOrThrow();
      await this.audit.write(tx, ctx, {
        action: 'compare.signed_off',
        targetType: 'rule',
        targetId: r.rule_id,
        data: { reportId: r.id, tableId: r.table_id, columnKey: r.column_key, ruleKey: rule.key, versionNo: r.version_no, counts: r.counts },
      });
      return toCompareDTO(updated);
    });
  }

  async #mustDiffer(tx: Transaction<DB>, workspaceId: string): Promise<boolean> {
    const row = await tx.selectFrom('workspaces').select(sql<string | null>`settings #>> '{rules,publisherMustDiffer}'`.as('v')).where('id', '=', workspaceId).executeTakeFirst();
    return row?.v === 'true';
  }

  async #report(tx: Transaction<DB>, ctx: TenantContext, reportId: string, lock = false): Promise<ReportRow> {
    if (!isUuid(reportId)) throw notFound();
    let q = tx.selectFrom('rule_compare_reports').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', reportId);
    if (lock) q = q.forUpdate();
    const r = await q.executeTakeFirst();
    if (!r) throw notFound();
    return r;
  }

  async #checkTable(tx: Transaction<DB>, ctx: TenantContext, tableId: string) {
    const table = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
    const access = await this.access.effectiveAccess(ctx, table.table.id);
    assertViewable(access);
    return { table, access };
  }

  /** `#checkAccess` as a yes/no, for the list: a report the caller could not open is left out. */
  async #mayOpen(tx: Transaction<DB>, ctx: TenantContext, tableId: string, columnKey: string): Promise<boolean> {
    try {
      await this.#checkAccess(tx, ctx, tableId, columnKey, false);
      return true;
    } catch (e) {
      if (e instanceof PlatformError && (e.code === 'not_found' || e.code === 'hidden_column')) return false;
      throw e;
    }
  }

  /**
   * A report is evidence about one rule on one column: it cannot be signed off once the column is calculated by another
   * rule, or a version of the rule was published after the report was started (409 `conflict`, reason `stale`).
   */
  async #checkCurrent(tx: Transaction<DB>, ctx: TenantContext, r: ReportRow): Promise<void> {
    const calc = await this.calcs.columnFor(tx, r.table_id, r.column_key, ctx.workspaceId);
    const rule = await tx.selectFrom('rules').select('key').where('workspace_id', '=', ctx.workspaceId).where('id', '=', r.rule_id).executeTakeFirst();
    const newer = await tx
      .selectFrom('rule_versions')
      .select('id')
      .where('workspace_id', '=', ctx.workspaceId)
      .where('rule_id', '=', r.rule_id)
      .where('status', '=', 'published')
      .where('published_at', '>=', r.created_at)
      .executeTakeFirst();
    if (!calc || !rule || calc.calc.rule !== rule.key || newer) {
      throw new PlatformError('conflict', 'The rule or the column changed after this comparison was built; start a new one', { reason: 'stale' });
    }
  }

  /**
   * The caller sees the whole table the report is about: the table (404 otherwise), every row (no row scope: 403), the
   * calculated column, its date column and every column its inputs can read, for any published version of the rule
   * (an input without a mapping reads the column of its name; 422 `hidden_column`). Returns the column's calc; `fresh`
   * also requires that the column is calculated (422).
   */
  async #checkAccess(tx: Transaction<DB>, ctx: TenantContext, tableId: string, columnKey: string, fresh: boolean): Promise<CalcSpec> {
    const { table, access } = await this.#checkTable(tx, ctx, tableId);
    const calc = await this.calcs.columnFor(tx, tableId, columnKey, ctx.workspaceId);
    if (!calc) {
      if (fresh) throw new PlatformError('validation_failed', `${columnKey} is not a calculated column of this table`, { path: 'columnKey' });
      throw notFound();
    }
    if (access.rowPredicate.view) throw rowScoped();
    const live = new Set([...table.columnsByKey.values()].filter((c) => !c.isSystem && c.deletedAt === null).map((c) => c.key));
    const declSets =
      calc.calc.rule === undefined
        ? []
        : (
            await tx
              .selectFrom('rule_versions as v')
              .innerJoin('rules as r', (j) => j.onRef('r.workspace_id', '=', 'v.workspace_id').onRef('r.id', '=', 'v.rule_id'))
              .select('v.inputs')
              .where('v.workspace_id', '=', ctx.workspaceId)
              .where('r.key', '=', calc.calc.rule)
              .where('v.status', '=', 'published')
              .execute()
          ).map((v) => (v.inputs ?? {}) as Record<string, unknown>);
    const inputs = inputColumnsOf(calc.calc.inputs, declSets, live);
    if (inputs === null) throw new PlatformError('invalid_calc', 'The calculated column reads a source a table does not take', { columnKey });
    const needed = new Set<string>([columnKey, ...inputs]);
    if (calc.calc.asOf) needed.add(calc.calc.asOf.column);
    for (const k of needed) {
      if (!table.columnsByKey.has(k) || isHidden(access.columns, k)) {
        // the column the caller named is named back; an input column they cannot see is not
        if (k === columnKey) throw new PlatformError('hidden_column', `The column ${k} is hidden from you`, { column: k });
        throw new PlatformError('hidden_column', 'The comparison reads a column hidden from you', {});
      }
    }
    return calc.calc;
  }
}
