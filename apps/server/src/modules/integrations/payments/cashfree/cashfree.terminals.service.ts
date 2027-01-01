import { Injectable } from '@nestjs/common';
import { isUuid, type PaymentTerminalDto } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { PlatformError } from '../../../../common/errors';
import type { TenantContext } from '../../../../common/request-context';
import { DbService } from '../../../../db/db.service';
import type { DB } from '../../../../db/schema.generated';
import { isPgError, mapPgError } from '../../../../db/pg-errors';
import { AccessService } from '../../../access/access.service';
import { TableCatalog } from '../../../tables/table-catalog';
import { assertPermission } from '../../../tables/permission';
import { AuditService } from '../../../workspace/audit.service';
import { IntegrationsService } from '../../integrations.service';
import type { GuardedTransport } from '../../native-operation.port';
import { isObj, parseJson } from '../operation-kit';
import { idOf } from './cashfree.operations';
import { tableRef } from '../../../tables/ddl/physical';

// Track H Task 6: Cashfree terminals (REST only; 02 §13.3). Terminals are created and activated in the Cashfree dashboard (Q7):
// the platform only imports one by its `cf_terminal_id`, one terminal per driver row (Q6, type AGENT).
//
// Every provider call goes through `IntegrationsService.withPackTransport`: the connector, its pack and its secret are read in
// one short transaction, then the HTTP happens with NO transaction open (the same split as O's executor), then a new
// transaction writes the result. These are manager-only, user-initiated calls: `manage_integrations` always, never a form or workflow.
//
// UNVERIFIED (A4, needs the sandbox credentials): the lookup `GET /terminal/{cf_terminal_id}` and the field names read below
// (`terminal_id`, `cf_terminal_id`, `terminal_name`, `terminal_phone_no`, `terminal_email`, `terminal_type`, `terminal_status`,
// `terminal_vpa`). The documented fallback `GET /terminal/qrcodes?cf_terminal_id=` only confirms that the terminal exists: it
// carries no type or status, so an import through it stores type NULL and status NULL (never a guessed AGENT) and the terminal
// cannot take a QR until a `sync` through a lookup that carries both confirms AGENT and ACTIVE. STOREFRONT and unknown types
// are refused whenever the lookup does name one.
//
// Import and sync are manager-only REST calls, not integration operations, so O's per-operation rate limiter (keyed by an
// operation row) does not apply to them; they are bounded by `manage_integrations` and the user-initiated nature (Task 6 Ledger).

export const ImportTerminalBodySchema = z.object({
  connectorId: z.string().uuid(),
  cfTerminalId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'letters, digits, _ and - only (at most 64 characters)')
    .refine((v) => safeTerminalId(v), 'is not a usable terminal id'),
});
export type ImportTerminalBody = z.infer<typeof ImportTerminalBodySchema>;

/** Path segments of the terminal API that an id must never be (`/terminal/qrcodes`, `/terminal/transactions`); dots are outside the charset. */
const RESERVED_TERMINAL_IDS = new Set(['qrcodes', 'transactions']);

/** A `cf_terminal_id` that is safe as one path segment: the charset, and not a reserved segment of the terminal API. */
export function safeTerminalId(v: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(v) && !RESERVED_TERMINAL_IDS.has(v.toLowerCase());
}

export const LinkTerminalBodySchema = z.object({ tableId: z.string().uuid(), rowId: z.string().uuid() });
export type LinkTerminalBody = z.infer<typeof LinkTerminalBodySchema>;

export const ListTerminalsQuerySchema = z.object({ connectorId: z.string().uuid().optional() });
export type ListTerminalsQuery = z.infer<typeof ListTerminalsQuerySchema>;

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

export interface FoundTerminal {
  cfTerminalId: string;
  terminalRef: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  /** as the lookup named it (upper case); null: the lookup carries no type */
  type: string | null;
  status: string | null;
  vpa: string | null;
}

const clip = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
const pick = (o: Record<string, unknown>, ...keys: string[]): unknown => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null);

/** The terminal of one provider record (A4 field names); null unless the record NAMES the requested terminal (an answer that names none proves nothing). */
export function parseTerminal(raw: unknown, cfTerminalId: string): FoundTerminal | null {
  if (!isObj(raw)) return null;
  if (idOf(raw.cf_terminal_id) !== cfTerminalId) return null;
  const type = clip(pick(raw, 'terminal_type', 'type'), 30)?.toUpperCase() ?? null;
  return {
    cfTerminalId,
    terminalRef: clip(pick(raw, 'terminal_id'), 100) ?? cfTerminalId,
    name: clip(pick(raw, 'terminal_name', 'name'), 100),
    phone: clip(pick(raw, 'terminal_phone_no', 'phone'), 20),
    email: clip(pick(raw, 'terminal_email', 'email'), 100),
    type,
    status: clip(pick(raw, 'terminal_status', 'status'), 30)?.toUpperCase() ?? null,
    vpa: clip(pick(raw, 'terminal_vpa', 'vpa'), 100),
  };
}

/** Every provider failure of these REST calls, in words that carry neither a secret nor provider text. */
function upstream(status: number): PlatformError {
  if (status === 401 || status === 403) return new PlatformError('invalid_config', 'Cashfree rejected the connector credentials');
  return new PlatformError('not_ready', 'Cashfree could not be reached right now; try again shortly');
}

async function send(http: GuardedTransport, req: Parameters<GuardedTransport['send']>[0]): ReturnType<GuardedTransport['send']> {
  try {
    return await http.send(req);
  } catch {
    throw new PlatformError('not_ready', 'Cashfree could not be reached right now; try again shortly');
  }
}

/**
 * Looks a terminal up by `cf_terminal_id` with the connector's own credentials: the primary lookup (A4), then the verified
 * fallback. Null when neither confirms it (a typed-in id is never trusted); a credential or availability problem throws.
 */
async function lookupTerminal(http: GuardedTransport, cfTerminalId: string): Promise<FoundTerminal | null> {
  if (!safeTerminalId(cfTerminalId)) throw new PlatformError('invalid_config', 'This terminal id cannot be looked up');
  const path = `/terminal/${encodeURIComponent(cfTerminalId)}`;
  const primary = await send(http, { method: 'GET', path });
  if (primary.status >= 200 && primary.status < 300) {
    const t = parseTerminal(parseJson(primary.text), cfTerminalId);
    if (t) return t;
  } else if (primary.status === 401 || primary.status === 403 || primary.status === 429 || primary.status >= 500) {
    throw upstream(primary.status);
  }
  const fb = await send(http, { method: 'GET', path: '/terminal/qrcodes', query: { cf_terminal_id: cfTerminalId } });
  if (fb.status < 200 || fb.status >= 300) {
    if (fb.status === 401 || fb.status === 403 || fb.status === 429 || fb.status >= 500) throw upstream(fb.status);
    return null;
  }
  const body = parseJson(fb.text);
  const list = Array.isArray(body) ? body : isObj(body) ? (['qrcodes', 'data', 'terminals'].map((k) => body[k]).find(Array.isArray) as unknown[] | undefined) ?? [] : [];
  const hit = list.find((x) => isObj(x) && idOf(x.cf_terminal_id) === cfTerminalId);
  if (!hit || !isObj(hit)) return null;
  return {
    cfTerminalId,
    terminalRef: clip(hit.terminal_id, 100) ?? cfTerminalId,
    name: null,
    phone: null,
    email: null,
    type: null,
    status: null,
    vpa: null,
  };
}

interface TerminalRow {
  id: string;
  connector_id: string;
  terminal_ref: string;
  cf_terminal_id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  type: string | null;
  status: string | null;
  vpa: string | null;
  table_id: string | null;
  row_id: string | null;
}

const COLS = ['id', 'connector_id', 'terminal_ref', 'cf_terminal_id', 'name', 'phone', 'email', 'type', 'status', 'vpa', 'table_id', 'row_id'] as const;

const toDto = (r: TerminalRow): PaymentTerminalDto => ({
  id: r.id,
  connectorId: r.connector_id,
  terminalRef: r.terminal_ref,
  cfTerminalId: r.cf_terminal_id,
  name: r.name,
  phone: r.phone,
  email: r.email,
  type: r.type === 'STOREFRONT' ? 'STOREFRONT' : r.type === 'AGENT' ? 'AGENT' : null,
  status: r.status,
  vpa: r.vpa,
  tableId: r.table_id,
  rowId: r.row_id,
});

@Injectable()
export class CashfreeTerminalsService {
  constructor(
    private readonly db: DbService,
    private readonly integrations: IntegrationsService,
    private readonly access: AccessService,
    private readonly catalog: TableCatalog,
    private readonly audit: AuditService,
  ) {}

  readonly #authorize = (ctx: TenantContext) => (tx: Transaction<DB>): Promise<void> => assertPermission(tx, ctx.workspaceId, 'manage_integrations');

  list(ctx: TenantContext, q: ListTerminalsQuery): Promise<PaymentTerminalDto[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      let query = tx.selectFrom('payment_terminals').select(COLS).where('workspace_id', '=', ctx.workspaceId);
      if (q.connectorId) query = query.where('connector_id', '=', q.connectorId);
      const rows = await query.orderBy('created_at', 'desc').orderBy('id').execute();
      return rows.map(toDto);
    });
  }

  /** Confirms the terminal with the connector's own credentials (HTTP outside any transaction), then stores it. Idempotent per terminal. */
  async import(ctx: TenantContext, body: ImportTerminalBody): Promise<PaymentTerminalDto> {
    const found = await this.integrations.withPackTransport(
      ctx,
      body.connectorId,
      async (http, pack) => {
        if (pack.provider !== 'cashfree') throw notFound();
        return lookupTerminal(http, body.cfTerminalId);
      },
      { authorize: this.#authorize(ctx) },
    );
    if (!found) throw new PlatformError('not_found', 'Cashfree does not know this terminal for this connector');
    // STOREFRONT and any unknown type are refused when the lookup names one; with no type known (the fallback) nothing is assumed
    if (found.type !== null && found.type !== 'AGENT') throw new PlatformError('invalid_config', 'Only AGENT terminals can be imported', { type: found.type });
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const pc = await tx.selectFrom('payment_connectors').select('connector_id').where('workspace_id', '=', ctx.workspaceId).where('connector_id', '=', body.connectorId).executeTakeFirst();
      if (!pc) throw notFound();
      const ins = await tx
        .insertInto('payment_terminals')
        .values({
          workspace_id: ctx.workspaceId,
          connector_id: body.connectorId,
          terminal_ref: found.terminalRef,
          cf_terminal_id: found.cfTerminalId,
          name: found.name,
          phone: found.phone,
          email: found.email,
          type: found.type, // AGENT or null (not known yet): a sync that reads it confirms
          status: found.status,
          vpa: found.vpa,
        })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();
      const row = await tx.selectFrom('payment_terminals').select(COLS).where('workspace_id', '=', ctx.workspaceId).where('connector_id', '=', body.connectorId).where('cf_terminal_id', '=', found.cfTerminalId).executeTakeFirst();
      // no row after a conflict: the terminal reference is already taken by another terminal of this connector
      if (!row) throw new PlatformError('duplicate_key', 'A terminal with this reference is already imported');
      if (ins) await this.audit.write(tx, ctx, { action: 'payment_terminal.imported', targetType: 'payment_terminal', targetId: row.id, data: { cfTerminalId: row.cf_terminal_id } });
      return toDto(row);
    });
  }

  /** Re-reads the terminal at Cashfree (activation happens in the dashboard) and updates what it returns. */
  async sync(ctx: TenantContext, id: string): Promise<PaymentTerminalDto> {
    const row = await this.#load(ctx, id);
    const found = await this.integrations.withPackTransport(
      ctx,
      row.connector_id,
      async (http, pack) => {
        if (pack.provider !== 'cashfree') throw notFound();
        return lookupTerminal(http, row.cf_terminal_id);
      },
      { authorize: this.#authorize(ctx) },
    );
    if (!found) throw new PlatformError('conflict', 'Cashfree no longer knows this terminal');
    if (found.type !== null && found.type !== 'AGENT' && found.type !== 'STOREFRONT') throw new PlatformError('invalid_config', 'Cashfree reports a terminal type this platform does not support', { type: found.type });
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      // only what the lookup really returned is written: the fallback carries no status or type, so those stay
      const set: Record<string, string | null> = {};
      if (found.status !== null) set.status = found.status;
      if (found.type !== null) set.type = found.type;
      for (const [k, v] of [['name', found.name], ['phone', found.phone], ['email', found.email], ['vpa', found.vpa]] as const) if (v !== null) set[k] = v;
      if (Object.keys(set).length > 0) await tx.updateTable('payment_terminals').set(set).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      const fresh = await tx.selectFrom('payment_terminals').select(COLS).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst();
      if (!fresh) throw notFound();
      return toDto(fresh);
    });
  }

  /**
   * Links a terminal to a driver row. 404: no such terminal, a table outside the workspace, a row that does not exist or is
   * archived, or a table the caller cannot edit; 422 `invalid_config`: no `payment_bindings` row for the table; 409
   * `duplicate_key`: another terminal (of any connector) already serves that row.
   */
  async link(ctx: TenantContext, id: string, body: LinkTerminalBody): Promise<PaymentTerminalDto> {
    if (!isUuid(id)) throw notFound();
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const term = await tx.selectFrom('payment_terminals').select(['id', 'connector_id']).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!term) throw notFound();
      const table = await tx.selectFrom('data_tables').select('id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', body.tableId).executeTakeFirst();
      if (!table) throw notFound();
      let editable: boolean;
      try {
        // in this transaction, which holds the terminal's row lock: effectiveAccess would open a second connection meanwhile
        const access = await this.access.effectiveAccessIn(tx, ctx.actor, body.tableId);
        editable = access.actions.includes('edit');
        if (editable) {
          const meta = await this.catalog.load(tx, body.tableId, { workspaceId: ctx.workspaceId });
          const { rel, guard } = tableRef(meta);
          const live = await sql<{ present: number }>`select 1 as present from ${rel} where ${guard} and id = ${body.rowId}::uuid and archived_at is null`.execute(tx);
          editable = live.rows.length > 0 && (await this.access.rowMatches(tx, access, meta, body.rowId, 'edit'));
        }
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') throw notFound();
        throw err;
      }
      // not editable and no such row look the same: existence is never revealed to someone who could not change it
      if (!editable) throw notFound();
      const binding = await tx
        .selectFrom('payment_bindings')
        .select('table_id')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('connector_id', '=', term.connector_id)
        .where('table_id', '=', body.tableId)
        .executeTakeFirst();
      if (!binding) throw new PlatformError('invalid_config', 'This table has no payment binding for the terminal\'s connector');
      try {
        await tx.updateTable('payment_terminals').set({ table_id: body.tableId, row_id: body.rowId }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      } catch (err) {
        if (isPgError(err) && err.code === '23505') throw mapPgError(err);
        throw err;
      }
      await this.audit.write(tx, ctx, { action: 'payment_terminal.linked', targetType: 'payment_terminal', targetId: id, data: { tableId: body.tableId } });
      const fresh = await tx.selectFrom('payment_terminals').select(COLS).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirstOrThrow();
      return toDto(fresh);
    });
  }

  /** Only a terminal with no payment requests can go (a request keeps its record of the terminal that took it). */
  remove(ctx: TenantContext, id: string): Promise<void> {
    if (!isUuid(id)) throw notFound();
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      // the row lock serialises a delete against a request being created for the terminal (its FK takes a share lock on this row)
      const term = await tx.selectFrom('payment_terminals').select('id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!term) throw notFound();
      const used = await tx.selectFrom('payment_requests').select('id').where('workspace_id', '=', ctx.workspaceId).where('terminal_id', '=', id).limit(1).executeTakeFirst();
      if (used) throw new PlatformError('conflict', 'This terminal has payment requests and cannot be deleted');
      await tx.deleteFrom('payment_terminals').where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).execute();
      await this.audit.write(tx, ctx, { action: 'payment_terminal.deleted', targetType: 'payment_terminal', targetId: id });
    });
  }

  async #load(ctx: TenantContext, id: string): Promise<TerminalRow> {
    if (!isUuid(id)) throw notFound();
    return this.db.withTenant(ctx, async (tx) => {
      await assertPermission(tx, ctx.workspaceId, 'manage_integrations');
      const row = await tx.selectFrom('payment_terminals').select(COLS).where('workspace_id', '=', ctx.workspaceId).where('id', '=', id).executeTakeFirst();
      if (!row) throw notFound();
      return row;
    });
  }
}
