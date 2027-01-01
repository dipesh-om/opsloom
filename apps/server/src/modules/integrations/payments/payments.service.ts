import { Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  isUuid,
  PAYMENT_STATUSES,
  type Page,
  type PaymentBindingDto,
  type PaymentEventDto,
  type PaymentRequestDto,
  type PaymentStatus,
  type SortSpec,
  type SqlPredicate,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { predicateSql } from '../../../common/access/predicate';
import { assertWritable } from '../../../common/access/column-guard';
import { isHidden } from '../../../common/access/column-levels';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { AccessService } from '../../access/access.service';
import { assertPermission } from '../../tables/permission';
import { TableCatalog } from '../../tables/table-catalog';
import { AuditService } from '../../workspace/audit.service';
import { ALLOWED_TYPES, type ColumnMap } from './writeback';
import { tableRef, type TableRefInput } from '../../tables/ddl/physical';

// Track H Task 9: the payment read endpoints (requests, events), the payment bindings (02 §13.4).
//
// Reads need workspace membership (the route's tenant guard). A request linked to a row is visible only to a caller who can `view`
// that table (not archived) and whose `view` row scope matches the row: the same table/row access path as Task 5-6's row linkage.
// Requests with no table link (a form-less, runless API call) are workspace-level and visible to every member.
// The DTOs never carry the payer (`customer`), a secret, the raw provider payload or a QR image: columns are listed by name below,
// so a column added to the table later cannot leak by accident.

const REQUESTS_SORT: SortSpec = { column: 'created_at', dir: 'desc' };
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** batches of requests read (and access-checked) for one page before a short page is returned with a cursor */
const MAX_SCANS = 6;
const MAX_EVENTS = 200;
const MAX_BINDINGS = 500;
const ISO_US_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const TS = (col: string) => sql<string>`to_char(${sql.ref(col)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const limit = z.coerce.number().int().min(1).max(MAX_LIMIT).optional();
export const ListPaymentRequestsQuerySchema = z.strictObject({
  connectorId: z.string().uuid().optional(),
  status: z.enum(PAYMENT_STATUSES).optional(),
  rowId: z.string().uuid().optional(),
  tableId: z.string().uuid().optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit,
});
export type ListPaymentRequestsQuery = z.infer<typeof ListPaymentRequestsQuerySchema>;

const colId = z.string().uuid().optional();
export const PutPaymentBindingBodySchema = z.strictObject({
  columnMap: z.strictObject({ status: colId, amountPaid: colId, paidAt: colId, paymentUrl: colId }),
  statusMap: z.partialRecord(z.enum(PAYMENT_STATUSES), z.string().min(1).max(200)).default({}),
});
export type PutPaymentBindingBody = z.infer<typeof PutPaymentBindingBodySchema>;

/** the payment statuses that change a row's status column (Q4) */
const ROW_STATUSES = ['paid', 'partially_paid', 'expired', 'cancelled'] as const;

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

/** Keys that never belong in an event payload on the way out (storage is allowlisted already; this is the second wall). */
const PAYLOAD_DENY = /(email|contact|phone|vpa|upi|qr|notes?|card|customer|secret|token|signature|password|address|name)/i;
function scrubPayload(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(scrubPayload);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (!PAYLOAD_DENY.test(k)) out[k] = scrubPayload(x);
    return out;
  }
  return v;
}

interface RequestRow {
  id: string;
  connector_id: string;
  provider: string;
  reference: string;
  provider_reference: string;
  status: string;
  amount_minor: string | number;
  amount_paid_minor: string | number;
  allow_partial: boolean;
  payment_url: string | null;
  qr_url: string | null;
  expires_at_text: string | null;
  terminal_id: string | null;
  table_id: string | null;
  row_id: string | null;
  run_id: string | null;
  created_at_text: string;
}

const toRequestDto = (r: RequestRow): PaymentRequestDto => ({
  id: r.id,
  connectorId: r.connector_id,
  provider: r.provider === 'cashfree' ? 'cashfree' : 'razorpay',
  reference: r.reference,
  providerReference: r.provider_reference,
  status: r.status as PaymentStatus,
  amountMinor: Number(r.amount_minor),
  amountPaidMinor: Number(r.amount_paid_minor),
  allowPartial: r.allow_partial,
  currency: 'INR',
  paymentUrl: r.payment_url,
  qrUrl: r.qr_url,
  expiresAt: r.expires_at_text,
  terminalId: r.terminal_id,
  tableId: r.table_id,
  rowId: r.row_id,
  runId: r.run_id,
  createdAt: r.created_at_text,
});

/** Explicit columns only (never `customer`, `provider_id`, `previous_references`, reconcile bookkeeping). */
const requestSelect = sql`
  pr.id, pr.connector_id, pc.provider, pr.reference, pr.provider_reference, pr.status, pr.amount_minor, pr.amount_paid_minor,
  pr.allow_partial, pr.payment_url, pr.qr_url, ${TS('pr.expires_at')} as expires_at_text, pr.terminal_id, pr.table_id, pr.row_id, pr.run_id,
  ${TS('pr.created_at')} as created_at_text`;

function decodeRequestsCursor(raw: string): { at: string; id: string } {
  let c: { value: unknown; id: string };
  try {
    c = decodeCursor(raw, REQUESTS_SORT);
  } catch {
    throw new PlatformError('invalid_cursor', 'Invalid cursor');
  }
  if (typeof c.value !== 'string' || !ISO_US_RE.test(c.value) || !isUuid(c.id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
  return { at: c.value, id: c.id };
}

interface TableVisibility {
  ref: TableRefInput;
  /** the caller's `view` row scope; null: every row of the table */
  pred: SqlPredicate | null;
  /** ids of the live columns the caller cannot see at all (their ids are not echoed in a binding) */
  hiddenColumnIds: Set<string>;
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
    private readonly audit: AuditService,
  ) {}

  /** The caller's view of tables, resolved once per table per call: null when the table is gone, archived or not viewable. */
  #visibility(tx: Transaction<DB>, ctx: TenantContext): (tableId: string) => Promise<TableVisibility | null> {
    const cache = new Map<string, Promise<TableVisibility | null>>();
    return (tableId) => {
      let p = cache.get(tableId);
      if (!p) {
        p = (async (): Promise<TableVisibility | null> => {
          try {
            const meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
            if (meta.table.archivedAt !== null) return null;
            const access = await this.access.effectiveAccessIn(tx, ctx.actor, tableId);
            if (!access.actions.includes('view')) return null;
            const hiddenColumnIds = new Set<string>();
            for (const c of meta.columnsByKey.values()) if (c.deletedAt === null && (access.columns[c.key] ?? 'hidden') === 'hidden') hiddenColumnIds.add(c.id);
            return { ref: meta, pred: access.rowPredicate.view ?? null, hiddenColumnIds };
          } catch (err) {
            if (err instanceof PlatformError && err.code === 'not_found') return null;
            throw err;
          }
        })();
        cache.set(tableId, p);
      }
      return p;
    };
  }

  /** The ids of `rows` the caller may see: one table lookup per table and one row query per row-scoped table, however many requests. */
  async #visible(tx: Transaction<DB>, vis: (tableId: string) => Promise<TableVisibility | null>, rows: { id: string; table_id: string | null; row_id: string | null }[]): Promise<Set<string>> {
    const ok = new Set<string>();
    const scoped = new Map<string, { ref: TableRefInput; pred: SqlPredicate; rows: { id: string; row_id: string }[] }>();
    for (const r of rows) {
      if (r.table_id === null) {
        ok.add(r.id);
        continue;
      }
      const v = await vis(r.table_id);
      if (!v) continue;
      if (v.pred === null || r.row_id === null) {
        ok.add(r.id);
        continue;
      }
      const g = scoped.get(r.table_id) ?? { ref: v.ref, pred: v.pred, rows: [] };
      g.rows.push({ id: r.id, row_id: r.row_id });
      scoped.set(r.table_id, g);
    }
    for (const g of scoped.values()) {
      const rowIds = [...new Set(g.rows.map((x) => x.row_id))];
      const ref = tableRef(g.ref);
      const found = await sql<{ id: string }>`select r.id from ${ref.rel} as r where ${ref.guard} and r.id in (${sql.join(rowIds.map((x) => sql`${x}::uuid`))}) and ${predicateSql(g.pred)}`.execute(tx);
      const matching = new Set(found.rows.map((x) => x.id));
      for (const x of g.rows) if (matching.has(x.row_id)) ok.add(x.id);
    }
    return ok;
  }

  async listRequests(ctx: TenantContext, q: ListPaymentRequestsQuery): Promise<Page<PaymentRequestDto>> {
    const size = q.limit ?? DEFAULT_LIMIT;
    let after = q.cursor ? decodeRequestsCursor(q.cursor) : null;
    const batch = Math.min(MAX_LIMIT, Math.max(size * 2, 50));
    return this.db.withTenant(ctx, async (tx) => {
      const vis = this.#visibility(tx, ctx);
      const items: PaymentRequestDto[] = [];
      const next = (r: RequestRow): string => encodeCursor({ value: r.created_at_text, id: r.id, sort: REQUESTS_SORT });
      for (let scans = 0; scans < MAX_SCANS; scans++) {
        const rows: RequestRow[] = (
          await sql<RequestRow>`
            select ${requestSelect}
            from public.payment_requests pr
            join public.payment_connectors pc on pc.workspace_id = pr.workspace_id and pc.connector_id = pr.connector_id
            where pr.workspace_id = ${ctx.workspaceId}::uuid
              ${q.connectorId ? sql`and pr.connector_id = ${q.connectorId}::uuid` : sql``}
              ${q.status ? sql`and pr.status = ${q.status}` : sql``}
              ${q.rowId ? sql`and pr.row_id = ${q.rowId}::uuid` : sql``}
              ${q.tableId ? sql`and pr.table_id = ${q.tableId}::uuid` : sql``}
              ${after ? sql`and (pr.created_at, pr.id) < (${after.at}::timestamptz, ${after.id}::uuid)` : sql``}
            order by pr.created_at desc, pr.id desc
            limit ${batch}`.execute(tx)
        ).rows;
        if (rows.length === 0) return { items, nextCursor: null };
        const visible = await this.#visible(tx, vis, rows);
        for (const [i, r] of rows.entries()) {
          if (!visible.has(r.id)) continue;
          items.push(toRequestDto(r));
          if (items.length === size) return { items, nextCursor: i < rows.length - 1 || rows.length === batch ? next(r) : null };
        }
        if (rows.length < batch) return { items, nextCursor: null };
        after = { at: rows[rows.length - 1].created_at_text, id: rows[rows.length - 1].id };
      }
      // The scan cap ended a page that stayed short (most rows unreadable). A cursor is only ever positioned on a request the caller
      // can see: after the last visible item (the hidden tail is scanned again next time), and none at all when nothing was visible,
      // so neither a hidden request's id/time nor how many hidden ones there are leaves the server. Trade-off: with no visible item in
      // the first MAX_SCANS batches the caller gets an empty last page (narrow with connectorId/tableId/status to reach older ones).
      return { items, nextCursor: items.length > 0 ? encodeCursor({ value: items[items.length - 1].createdAt, id: items[items.length - 1].id, sort: REQUESTS_SORT }) : null };
    });
  }

  /** One request the caller may see (a hidden or foreign one is `not_found`); `loadEvents` adds its events in the same transaction. */
  async #visibleRequest(tx: Transaction<DB>, ctx: TenantContext, id: string): Promise<RequestRow> {
    if (!isUuid(id)) throw notFound();
    const r = (
      await sql<RequestRow>`
        select ${requestSelect}
        from public.payment_requests pr
        join public.payment_connectors pc on pc.workspace_id = pr.workspace_id and pc.connector_id = pr.connector_id
        where pr.workspace_id = ${ctx.workspaceId}::uuid and pr.id = ${id}::uuid`.execute(tx)
    ).rows[0];
    if (!r) throw notFound();
    const visible = await this.#visible(tx, this.#visibility(tx, ctx), [r]);
    if (!visible.has(r.id)) throw notFound();
    return r;
  }

  getRequest(ctx: TenantContext, id: string): Promise<PaymentRequestDto> {
    return this.db.withTenant(ctx, async (tx) => toRequestDto(await this.#visibleRequest(tx, ctx, id)));
  }

  listEvents(ctx: TenantContext, id: string): Promise<PaymentEventDto[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const req = await this.#visibleRequest(tx, ctx, id);
      const rows = await sql<{ id: string; request_id: string | null; event_key: string; outcome: string; received_at_text: string; payload: unknown }>`
        select id, request_id, event_key, outcome, ${TS('received_at')} as received_at_text, payload
        from public.payment_events
        where workspace_id = ${ctx.workspaceId}::uuid and request_id = ${req.id}::uuid
        order by received_at desc, id desc
        limit ${MAX_EVENTS}`.execute(tx);
      // the newest MAX_EVENTS, returned oldest first (a long history drops its oldest events, never the latest)
      return rows.rows.reverse().map((e) => ({
        id: e.id,
        requestId: e.request_id,
        eventKey: e.event_key,
        outcome: e.outcome as PaymentEventDto['outcome'],
        receivedAt: e.received_at_text,
        payload: (scrubPayload(e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? e.payload : {}) as Record<string, unknown>),
      }));
    });
  }

  // ---- bindings ------------------------------------------------------------------------------------------------------------

  #bindingDto(connectorId: string, tableId: string, columnMap: unknown, statusMap: unknown, hidden: Set<string> = new Set()): PaymentBindingDto {
    const cm = (columnMap && typeof columnMap === 'object' ? columnMap : {}) as Record<string, unknown>;
    const sm = (statusMap && typeof statusMap === 'object' ? statusMap : {}) as Record<string, unknown>;
    const columnOut: PaymentBindingDto['columnMap'] = {};
    for (const k of ['status', 'amountPaid', 'paidAt', 'paymentUrl'] as const) if (typeof cm[k] === 'string' && !hidden.has(cm[k])) columnOut[k] = cm[k];
    const statusOut: PaymentBindingDto['statusMap'] = {};
    // the status mapping names options of the status column: it goes with that column's visibility
    if (columnOut.status !== undefined) for (const s of PAYMENT_STATUSES) if (typeof sm[s] === 'string') statusOut[s] = sm[s];
    return { connectorId, tableId, columnMap: columnOut, statusMap: statusOut };
  }

  async #connector(tx: Transaction<DB>, ctx: TenantContext, connectorId: string): Promise<void> {
    if (!isUuid(connectorId)) throw notFound();
    const c = await tx.selectFrom('payment_connectors').select('connector_id').where('workspace_id', '=', ctx.workspaceId).where('connector_id', '=', connectorId).executeTakeFirst();
    if (!c) throw notFound();
  }

  /** The bindings of one connector, only for tables the caller can still see (revoked or archived tables drop out). */
  listBindings(ctx: TenantContext, connectorId: string): Promise<PaymentBindingDto[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#connector(tx, ctx, connectorId);
      const rows = await tx
        .selectFrom('payment_bindings')
        .select(['table_id', 'column_map', 'status_map'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('connector_id', '=', connectorId)
        .orderBy('created_at')
        .orderBy('table_id')
        .limit(MAX_BINDINGS)
        .execute();
      const vis = this.#visibility(tx, ctx);
      const out: PaymentBindingDto[] = [];
      for (const r of rows) {
        const v = await vis(r.table_id);
        if (v) out.push(this.#bindingDto(connectorId, r.table_id, r.column_map, r.status_map, v.hiddenColumnIds));
      }
      return out;
    });
  }

  /**
   * Replaces the mapping of one connector and table. `manage_integrations`; the table must be in the workspace, not archived, and
   * editable by the caller (a table the caller cannot edit is `not_found`, as in the terminal link). Every bound column needs `edit` access of the caller (write-back
   * runs as the system actor): a hidden one is 403 `column_hidden`, a read-only one 403 `column_read_only` (the row-write codes). 422: `unknown_column` (not a live
   * column of that table), `status_column` (the workflow owns the column), `type_mismatch` (the slot needs another type), and
   * `validation_failed` (a statusMap value that is not an option of the status column, no status column for a statusMap, one column twice).
   */
  putBinding(ctx: TenantContext, connectorId: string, tableId: string, body: PutPaymentBindingBody): Promise<PaymentBindingDto> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      await this.#connector(tx, ctx, connectorId);
      if (!isUuid(tableId)) throw notFound();
      let meta;
      try {
        meta = await this.catalog.load(tx, tableId, { workspaceId: ctx.workspaceId });
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') throw notFound();
        throw err;
      }
      if (meta.table.archivedAt !== null) throw notFound();
      const access = await this.access.effectiveAccessIn(tx, ctx.actor, tableId);
      if (!access.actions.includes('view') || !access.actions.includes('edit')) throw notFound();

      const byId = new Map<string, { id: string; key: string; type: string; statusWorkflowId: string | null; choices: string[] }>();
      for (const c of meta.columnsByKey.values()) {
        if (c.deletedAt === null) byId.set(c.id, { id: c.id, key: c.key, type: c.type, statusWorkflowId: c.statusWorkflowId, choices: (c.options?.choices ?? []).map((x) => x.value) });
      }
      const slots = (Object.keys(body.columnMap) as (keyof ColumnMap)[]).filter((k) => body.columnMap[k] !== undefined);
      const used = new Set<string>();
      const columnMap: ColumnMap = {};
      for (const slot of slots) {
        const id = body.columnMap[slot] as string;
        const col = byId.get(id);
        if (!col) throw new PlatformError('unknown_column', `The ${slot} column is not a column of this table`, { slot });
        // write-back runs as the system actor, so a column the caller cannot see (or edit) must not become a target through this endpoint
        if (isHidden(access.columns, col.key)) assertWritable(access, [col.key]);
        if (col.type === 'status' || col.statusWorkflowId !== null) throw new PlatformError('status_column', 'A workflow-owned status column cannot be the payment target', { slot });
        if (!ALLOWED_TYPES[slot].includes(col.type)) throw new PlatformError('type_mismatch', `The ${slot} column must be of type ${ALLOWED_TYPES[slot].join(' or ')}`, { slot, allowed: ALLOWED_TYPES[slot] });
        if (used.has(id)) throw new PlatformError('validation_failed', 'One column cannot receive two payment values', { slot });
        assertWritable(access, [col.key]);
        used.add(id);
        columnMap[slot] = id;
      }
      const statusMap = body.statusMap;
      if (Object.keys(statusMap).length > 0) {
        const sc = columnMap.status ? byId.get(columnMap.status) : undefined;
        if (!sc) throw new PlatformError('validation_failed', 'statusMap needs a status column', { slot: 'status' });
        if (sc.type === 'single_select') {
          for (const [status, value] of Object.entries(statusMap)) {
            if (!sc.choices.includes(value as string)) throw new PlatformError('validation_failed', `"${value}" is not an option of the status column`, { status });
          }
        }
      }
      // A single_select status column must be able to take every status that changes the row (Q4): each is mapped, or is itself an option.
      const sel = columnMap.status ? byId.get(columnMap.status) : undefined;
      if (sel && sel.type === 'single_select') {
        for (const status of ROW_STATUSES) {
          const value = statusMap[status] ?? status;
          if (!sel.choices.includes(value)) throw new PlatformError('validation_failed', `Status "${status}" needs an option of the status column (map it in statusMap or add the option "${status}")`, { status });
        }
      }
      await tx
        .insertInto('payment_bindings')
        .values({ workspace_id: ctx.workspaceId, connector_id: connectorId, table_id: tableId, column_map: JSON.stringify(columnMap), status_map: JSON.stringify(statusMap) })
        .onConflict((oc) => oc.columns(['workspace_id', 'connector_id', 'table_id']).doUpdateSet({ column_map: JSON.stringify(columnMap), status_map: JSON.stringify(statusMap) }))
        .execute();
      await this.audit.write(tx, ctx, { action: 'payment_binding.set', targetType: 'payment_binding', targetId: connectorId, data: { tableId } });
      return this.#bindingDto(connectorId, tableId, columnMap, statusMap);
    });
  }
}
