import { Inject, Injectable, Logger } from '@nestjs/common';
import { opsRowLink, type PaymentStatus, type TableMeta } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { Actor, TenantContext } from '../../../common/request-context';
import { afterCommitMark, afterCommitRollbackTo } from '../../../db/after-commit';
import type { DB } from '../../../db/schema.generated';
import { RUN_SUMMARY, type RunSummaryPort } from '../../rows/ports';
import { RowWriter } from '../../rows/row-writer';
import { TableCatalog } from '../../tables/table-catalog';
import { tableRef } from '../../tables/ddl/physical';

// Track H Task 7: the write-back of a payment request's state onto its bound row.
//   Actor `system`, origin `api`. `depth` and `rootRunId` come from the chain of the run that created the request (so D's
//   `max_invoke_depth` loop guard keeps counting).
//   `runId`: the creation-time URL write passes the ORIGINATING run's id, so D's own-write guard skips that run's workflow (the
//   URL write must not re-invoke the workflow that just created the payment). Every STATUS write-back (a webhook, later)
//   deliberately passes no runId: a `row_updated` invoker of that workflow may react to the payment result.
//   No expected version. Everything runs inside a SAVEPOINT: ANY failure (a refusal, a catalog or writer error, a notify error)
//   rolls back to the savepoint only, the caller's event and request update stay committed, the failure is logged without
//   body or secrets, and the webhook still answers 2xx (the provider must not retry forever).

const SYSTEM_ACTOR: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
const SAVEPOINT = 'wb_payment_writeback';
const OUTER_SAVEPOINT = 'wb_payment_writeback_all';
const NOTIFY_SAVEPOINT = 'wb_payment_notify';

export interface WriteBackTarget {
  workspaceId: string;
  connectorId: string;
  requestId: string;
  tableId: string | null;
  rowId: string | null;
}

export interface WriteBackChange {
  /** the stored status after the update (what the status column shows), or null when only the url is written */
  status: PaymentStatus | null;
  /** the stored cumulative paid amount in paise, or null to leave the amount column alone */
  amountPaidMinor: number | null;
  paidAt: Date | null;
  paymentUrl: string | null;
}

export interface WriteBackChain {
  depth: number;
  rootRunId: string | null;
  /** the originating run, passed to the row write only for the creation-time URL write (own-write guard) */
  runId?: string;
}

export type WriteBackOutcome = 'written' | 'skipped' | 'failed' | 'nothing';

export interface ColumnMap {
  status?: string;
  amountPaid?: string;
  paidAt?: string;
  paymentUrl?: string;
}

/** The column types each binding slot may point at (the binding endpoint checks the same table at write time). */
export const ALLOWED_TYPES: Record<keyof ColumnMap, readonly string[]> = {
  status: ['single_select', 'text'],
  amountPaid: ['number', 'currency'],
  paidAt: ['datetime'],
  paymentUrl: ['url', 'text'],
};

@Injectable()
export class PaymentWriteBack {
  readonly #log = new Logger('PaymentWriteBack');

  constructor(
    private readonly writer: RowWriter,
    private readonly catalog: TableCatalog,
    @Inject(RUN_SUMMARY) private readonly runs: RunSummaryPort,
  ) {}

  /** The invoke chain of the run that created a request. Opens its own read (call it BEFORE the main transaction, never inside it). */
  async chainOf(workspaceId: string, runId: string | null, requestId: string): Promise<{ depth: number; rootRunId: string | null }> {
    if (runId === null) return { depth: 0, rootRunId: null };
    const ctx: TenantContext = { workspaceId, requestId, actor: SYSTEM_ACTOR };
    return this.runs.chain(ctx, runId);
  }

  /**
   * The one write at creation (Q4): the payment URL into its bound column, only when a create just filled it. Called from a create
   * `finish` (inside its transaction), so the invoke chain is read inline from the run row instead of through RUN_SUMMARY.
   * Same savepoint, actor and origin as every other write-back; a refusal notifies and never fails the create.
   */
  async onCreated(tx: Transaction<DB>, workspaceId: string, connectorId: string, requestId: string, paymentUrl: string): Promise<WriteBackOutcome> {
    const req = await tx.selectFrom('payment_requests').select(['table_id', 'row_id', 'run_id']).where('workspace_id', '=', workspaceId).where('connector_id', '=', connectorId).where('id', '=', requestId).executeTakeFirst();
    if (!req || req.table_id === null || req.row_id === null) return 'nothing';
    let chain: WriteBackChain = { depth: 0, rootRunId: null };
    if (req.run_id !== null) {
      const run = await tx.selectFrom('workflow_runs').select(['id', 'depth', 'root_run_id']).where('workspace_id', '=', workspaceId).where('id', '=', req.run_id).executeTakeFirst();
      if (run) chain = { depth: run.depth, rootRunId: run.root_run_id ?? run.id, runId: run.id };
    }
    const target: WriteBackTarget = { workspaceId, connectorId, requestId, tableId: req.table_id, rowId: req.row_id };
    return this.apply(tx, target, { status: null, amountPaidMinor: null, paidAt: null, paymentUrl }, chain);
  }

  async apply(tx: Transaction<DB>, target: WriteBackTarget, change: WriteBackChange, chain: WriteBackChain): Promise<WriteBackOutcome> {
    if (target.tableId === null || target.rowId === null) return 'nothing';
    // The whole write-back is contained: whatever fails inside (not only a refusal of the write) rolls back to this savepoint and
    // nothing else, so the caller's event and status update are never lost to a catalog, writer or notify error.
    await sql`savepoint ${sql.id(OUTER_SAVEPOINT)}`.execute(tx);
    const mark = afterCommitMark(tx);
    try {
      const outcome = await this.#apply(tx, target, change, chain);
      await sql`release savepoint ${sql.id(OUTER_SAVEPOINT)}`.execute(tx);
      return outcome;
    } catch (err) {
      await sql`rollback to savepoint ${sql.id(OUTER_SAVEPOINT)}`.execute(tx);
      afterCommitRollbackTo(tx, mark);
      this.#log.warn(`payment write-back of request ${target.requestId} failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
      return 'failed';
    }
  }

  async #apply(tx: Transaction<DB>, target: WriteBackTarget, change: WriteBackChange, chain: WriteBackChain): Promise<WriteBackOutcome> {
    if (target.tableId === null || target.rowId === null) return 'nothing';
    const ws = target.workspaceId;
    const binding = await tx
      .selectFrom('payment_bindings')
      .select(['column_map', 'status_map'])
      .where('workspace_id', '=', ws)
      .where('connector_id', '=', target.connectorId)
      .where('table_id', '=', target.tableId)
      .executeTakeFirst();
    if (!binding) return 'nothing';
    let meta: TableMeta;
    try {
      meta = await this.catalog.load(tx, target.tableId, { workspaceId: ws });
    } catch (err) {
      if (err instanceof PlatformError) return 'skipped';
      throw err; // contained by the outer savepoint
    }
    if (meta.table.archivedAt !== null) return 'skipped';
    const { rel, guard } = tableRef(meta);
    const live = await sql<{ present: number }>`select 1 as present from ${rel} where ${guard} and id = ${target.rowId}::uuid and archived_at is null`.execute(tx);
    if (live.rows.length === 0) return 'skipped';

    const cm = (binding.column_map ?? {}) as ColumnMap;
    const statusMap = (binding.status_map ?? {}) as Partial<Record<PaymentStatus, string>>;
    const byId = new Map<string, { key: string; type: string }>();
    for (const c of meta.columnsByKey.values()) if (c.deletedAt === null) byId.set(c.id, { key: c.key, type: c.type });

    const values: Record<string, unknown> = {};
    const problems: string[] = [];
    const put = (slot: keyof ColumnMap, value: unknown): void => {
      const id = cm[slot];
      if (typeof id !== 'string' || id === '') return;
      const col = byId.get(id);
      if (!col || !ALLOWED_TYPES[slot].includes(col.type)) {
        problems.push(slot);
        return;
      }
      values[col.key] = value;
    };
    if (change.status !== null) put('status', statusMap[change.status] ?? change.status);
    if (change.amountPaidMinor !== null) put('amountPaid', change.amountPaidMinor / 100);
    if (change.paidAt !== null) put('paidAt', change.paidAt.toISOString());
    if (change.paymentUrl !== null) put('paymentUrl', change.paymentUrl);

    let outcome: WriteBackOutcome = 'nothing';
    if (Object.keys(values).length > 0) {
      await sql`savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
      const mark = afterCommitMark(tx);
      try {
        await this.writer.write(tx, meta, target.rowId, values, 'api', SYSTEM_ACTOR, { depth: chain.depth, rootRunId: chain.rootRunId, ...(chain.runId ? { runId: chain.runId } : {}) });
        await sql`release savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
        outcome = 'written';
      } catch (err) {
        // a refusal is recorded as `failed` here; any other error propagates to the outer savepoint, which contains it the same way
        if (!(err instanceof PlatformError)) throw err;
        await sql`rollback to savepoint ${sql.id(SAVEPOINT)}`.execute(tx);
        afterCommitRollbackTo(tx, mark);
        this.#log.warn(`payment write-back of request ${target.requestId} refused: ${err.code}`);
        problems.push(`write:${err.code}`);
        outcome = 'failed';
      }
    }
    if (problems.length > 0) {
      await this.notify(tx, target, 'Payment update could not be written to the row', `A payment changed but the bound row was not fully updated (${problems.join(', ')}). Check the payment binding of the table.`);
    }
    return outcome;
  }

  /**
   * Tells every active member who may manage integrations (owner, admin, or a role with `manage_integrations`). No payer data: ids
   * and a code only. A failure is contained in its own savepoint and logged: a notice that cannot be written never aborts the
   * transaction that carries the event and the status update.
   */
  async notify(tx: Transaction<DB>, target: Pick<WriteBackTarget, 'workspaceId' | 'tableId' | 'rowId'>, title: string, body: string): Promise<void> {
    await sql`savepoint ${sql.id(NOTIFY_SAVEPOINT)}`.execute(tx);
    try {
      await this.insertNotifications(tx, target, title, body);
      await sql`release savepoint ${sql.id(NOTIFY_SAVEPOINT)}`.execute(tx);
    } catch (err) {
      await sql`rollback to savepoint ${sql.id(NOTIFY_SAVEPOINT)}`.execute(tx);
      this.#log.warn(`payment notification failed: ${err instanceof PlatformError ? err.code : 'unexpected_error'}`);
    }
  }

  /** The notification insert itself (a seam the tests replace to inject a failure). */
  async insertNotifications(tx: Transaction<DB>, target: Pick<WriteBackTarget, 'workspaceId' | 'tableId' | 'rowId'>, title: string, body: string): Promise<void> {
    const ws = target.workspaceId;
    const link = target.tableId !== null && target.rowId !== null ? opsRowLink(ws, target.tableId, target.rowId) : null;
    await sql`
      insert into public.notifications (workspace_id, user_id, kind, title, body, link, table_id, row_id)
      select ${ws}::uuid, m.user_id, 'notify', ${title}, ${body}, ${link}, ${target.tableId}::uuid, ${target.rowId}::uuid
        from public.workspace_members m
       where m.workspace_id = ${ws}::uuid
         and m.status = 'active'
         and (m.role in ('owner', 'admin')
              or exists (select 1 from public.workspace_roles r
                          where r.workspace_id = m.workspace_id
                            and r.key = any (array[m.role] || m.role_keys)
                            and 'manage_integrations' = any (r.permissions)))`.execute(tx);
  }
}
