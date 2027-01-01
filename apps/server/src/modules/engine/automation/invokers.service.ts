import { Inject, Injectable } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import {
  type EventTypeDTO,
  type EventTypeInput,
  fromColumns,
  type InvokerDTO,
  type InvokerInput,
  InvokerInputSchema,
  flattenClauses,
  isUuid,
  JsonLogicSchema,
  type TypeSchema,
  type ResolvedAccess,
  TypeSchemaSchema,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { assertTxWorkspace } from '../../../common/assert-tx-workspace';
import { notFound, PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { ENV, type Env } from '../../../config/env';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { requirePermission } from '../../functions/functions.service';
import { TableCatalog } from '../../tables/table-catalog';
import { checkMapping } from '../typing';
import { renderMapping } from '../templates';
import { hiddenAnywhere } from '../../rows/row-lock-hidden';
import { randomUUID } from 'node:crypto';
import { nextInvokerRun } from '../../../common/schedule/schedule-next';
import { WorkflowsService } from '../workflows.service';
import { ValidateService } from '../validate.service';
import { isObject } from '../../../common/is-object';
import { AccessService } from '../../access/access.service';
import { assertViewable } from '../../rows/query/access-scope';
import { validateClauses } from '../../rows/query/params';
import { FanOutConfigSchema, hasEventIdToken, hasPeriodToken, referencedRowColumns } from './fan-out';
import { CONTEXT, eventRowLeaks, type EventRowReaders } from './event-row-leaks';

type Tx = Transaction<DB>;
type InvokerRow = {
  id: string;
  workflow_id: string;
  kind: string;
  mode: string;
  config: unknown;
  input_mapping: unknown;
  signal_transition_key: string | null;
  secret_hash: string | null;
  table_id: string | null;
  enabled: boolean;
  created_at: Date | string;
};

const invalid = (message: string, details?: Record<string, unknown>): PlatformError => new PlatformError('validation_failed', message, details);
const json = (v: unknown): string => JSON.stringify(v);

/** Bytes of a webhook secret (returned as 48 hex characters). */
const SECRET_BYTES = 24;
const BCRYPT_COST = 10;

const rec = z.record(z.string(), z.unknown());
/** Keys any mode may add: the correlation path of a `signal` invoker and the run input of `create_row_and_start`. */
// `copyHidden` is the SERVER's mark (set by #assertEventRowReadable, never by a client): `true` (an owner or admin, no emitting table yet) or the ids of the emitting tables the saver managed. An invoker keeps reading what a state hides only for those tables; for any other it is masked (event-payload-mask)
const EXTRAS = { correlationPath: z.string().min(1).optional(), input: rec.optional(), copyHidden: z.union([z.literal(true), z.array(z.string().uuid())]).optional() };
/** `config` per invoker kind (02 §3, Task 14). */
const CONFIG_SCHEMAS = {
  manual: z.strictObject({ defaults: rec.optional(), ...EXTRAS }),
  webhook: z.strictObject({ inputSchema: TypeSchemaSchema.optional(), ...EXTRAS }),
  schedule: z.strictObject({ cron: z.string().trim().min(1), payload: rec.optional(), fanOut: FanOutConfigSchema.optional(), ...EXTRAS }),
  event: z.strictObject({ eventType: z.string().min(1), fanOut: FanOutConfigSchema.optional(), ...EXTRAS }),
  row_created: z.strictObject({ ...EXTRAS }),
  row_updated: z.strictObject({ columns: z.array(z.string().min(1)).optional(), condition: JsonLogicSchema.optional(), fanOut: FanOutConfigSchema.optional(), ...EXTRAS }),
  inflow_event: z.strictObject({ syncId: z.string().min(1).optional(), ops: z.array(z.enum(['inserted', 'updated'])).optional(), fanOut: FanOutConfigSchema.optional(), ...EXTRAS }),
} as const;
const ROW_KINDS = new Set(['row_created', 'row_updated', 'inflow_event']);

/** The row shape and the id fields an initiator's `payload` carries (Task 15). */
const rowPayloadSchema = (columns: Parameters<typeof fromColumns>[0]): TypeSchema => ({
  type: 'object',
  'x-wb-type': 'object',
  properties: { row: fromColumns(columns), rowId: { type: 'string', 'x-wb-type': 'text' },
    tableId: { type: 'string', 'x-wb-type': 'text' },
    changedColumns: { type: 'array', 'x-wb-type': 'list', items: { type: 'string', 'x-wb-type': 'text' } },
    origin: { type: 'string', 'x-wb-type': 'text' },
  },
});

interface Final {
  kind: keyof typeof CONFIG_SCHEMAS;
  mode: 'start' | 'signal' | 'create_row_and_start';
  config: Record<string, unknown>;
  inputMapping: Record<string, unknown> | null;
  signalTransitionKey: string | null;
  tableId: string | null;
  enabled: boolean;
}

const PatchSchema = InvokerInputSchema.partial();

/**
 * Invokers (02 §3, Track D Task 14): what starts, signals or feeds a workflow. Every route needs design access to the
 * workflow (`design_workflows` or `workflow_access.can_design`). `secret_hash` never leaves the database layer: the DTO
 * only says `hasSecret`.
 */
@Injectable()
export class InvokersService {
  constructor(
    private readonly db: DbService,
    private readonly workflows: WorkflowsService,
    private readonly catalog: TableCatalog,
    private readonly access: AccessService,
    private readonly validate: ValidateService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  list(ctx: TenantContext, workflowId: string): Promise<InvokerDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#design(tx, ctx, workflowId);
      const rows = await tx
        .selectFrom('invokers')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('workflow_id', '=', workflowId)
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      return rows.map((r) => this.#dto(r as InvokerRow));
    });
  }

  create(ctx: TenantContext, workflowId: string, input: InvokerInput): Promise<InvokerDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#design(tx, ctx, workflowId);
      return this.#create(tx, ctx, workflowId, input, null);
    });
  }

  /**
   * Transaction-composable `create` (config apply): NO design check (the public `create` checks it; a caller of this helper must have checked
   * `design_workflows`), the tenant wall and every validation of the public method stay, and the file `key` is stored on the row (a keyless invoker
   * would be exported under a made-up key and show as a rename on the next apply). A webhook invoker is made with no secret (`secret_hash` null: every
   * delivery is refused until a person rotates it once).
   */
  async createInTx(tx: Tx, ctx: TenantContext, workflowId: string, input: InvokerInput, key: string): Promise<InvokerDTO> {
    assertTxWorkspace(tx, ctx);
    await this.#workflowExists(tx, ctx, workflowId);
    return this.#create(tx, ctx, workflowId, input, key, true);
  }

  async #create(tx: Tx, ctx: TenantContext, workflowId: string, input: InvokerInput, key: string | null, inTx = false): Promise<InvokerDTO> {
    const f: Final = {
      kind: input.kind,
      mode: input.mode,
      config: input.config,
      inputMapping: input.inputMapping ?? null,
      signalTransitionKey: input.signalTransitionKey ?? null,
      tableId: input.tableId ?? null,
      enabled: input.enabled ?? true,
    };
    const id = (await tx.selectNoFrom(sql<string>`private.uuid_v7()`.as('id')).executeTakeFirstOrThrow()).id;
    f.config = await this.#check(tx, ctx, workflowId, id, f, inTx);
    const row = await tx
      .insertInto('invokers')
      .values({
        workspace_id: ctx.workspaceId,
        id,
        workflow_id: workflowId,
        kind: f.kind,
        mode: f.mode,
        config: json(f.config),
        input_mapping: f.inputMapping === null ? null : json(f.inputMapping),
        signal_transition_key: f.signalTransitionKey,
        table_id: f.tableId,
        enabled: f.enabled,
        ...(key === null ? {} : { key }),
        created_by: ctx.actor.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.#syncSchedule(tx, f, id, false);
    return this.#dto(row as InvokerRow);
  }

  /** Any field of `InvokerInput`; the merged invoker is validated like a new one. */
  update(ctx: TenantContext, invokerId: string, patch: unknown): Promise<InvokerDTO> {
    const parsed = PatchSchema.safeParse(patch);
    if (!parsed.success) throw invalid(parsed.error.issues[0]?.message ?? 'Invalid invoker', { issues: parsed.error.issues });
    const p = parsed.data;
    return this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#row(tx, ctx, invokerId, true);
      await this.#design(tx, ctx, cur.workflow_id);
      return this.#update(tx, ctx, cur, p);
    });
  }

  /** Transaction-composable `update` (config apply): NO design check; the tenant wall, the lock on the row and the validation of the merged invoker are the public method's. The key stays. */
  async updateInTx(tx: Tx, ctx: TenantContext, invokerId: string, patch: z.infer<typeof PatchSchema>): Promise<InvokerDTO> {
    assertTxWorkspace(tx, ctx);
    const parsed = PatchSchema.safeParse(patch);
    if (!parsed.success) throw invalid(parsed.error.issues[0]?.message ?? 'Invalid invoker', { issues: parsed.error.issues });
    const cur = await this.#row(tx, ctx, invokerId, true);
    return this.#update(tx, ctx, cur, parsed.data, true);
  }

  async #update(tx: Tx, ctx: TenantContext, cur: InvokerRow, p: z.infer<typeof PatchSchema>, inTx = false): Promise<InvokerDTO> {
    const invokerId = cur.id;
    const f: Final = {
      kind: (p.kind ?? cur.kind) as Final['kind'],
      mode: (p.mode ?? cur.mode) as Final['mode'],
      config: p.config ?? (isObject(cur.config) ? cur.config : {}),
      inputMapping: p.inputMapping !== undefined ? p.inputMapping : isObject(cur.input_mapping) ? cur.input_mapping : null,
      signalTransitionKey: p.signalTransitionKey !== undefined ? p.signalTransitionKey : cur.signal_transition_key,
      tableId: p.tableId !== undefined ? p.tableId : cur.table_id,
      enabled: p.enabled ?? cur.enabled,
    };
    f.config = await this.#check(tx, ctx, cur.workflow_id, invokerId, f, inTx);
    const row = await tx
      .updateTable('invokers')
      .set({
        kind: f.kind,
        mode: f.mode,
        config: json(f.config),
        input_mapping: f.inputMapping === null ? null : json(f.inputMapping),
        signal_transition_key: f.signalTransitionKey,
        table_id: f.tableId,
        enabled: f.enabled,
        // a webhook invoker that stops being one must not keep a live secret
        ...(f.kind !== 'webhook' ? { secret_hash: null } : {}),
      })
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', invokerId)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.#syncSchedule(tx, f, invokerId, cur.kind === 'schedule');
    return this.#dto(row as InvokerRow);
  }

  remove(ctx: TenantContext, invokerId: string): Promise<void> {
    return this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#row(tx, ctx, invokerId, true);
      await this.#design(tx, ctx, cur.workflow_id);
      await this.#remove(tx, ctx, invokerId);
    });
  }

  /** Transaction-composable `remove` (config apply): NO design check; the tenant wall, the lock on the row and the unscheduling are the public method's. */
  async removeInTx(tx: Tx, ctx: TenantContext, invokerId: string): Promise<void> {
    assertTxWorkspace(tx, ctx);
    await this.#row(tx, ctx, invokerId, true);
    await this.#remove(tx, ctx, invokerId);
  }

  async #remove(tx: Tx, ctx: TenantContext, invokerId: string): Promise<void> {
    await sql`select private.unschedule_invoker(${invokerId}::uuid)`.execute(tx);
    await tx.deleteFrom('invokers').where('workspace_id', '=', ctx.workspaceId).where('id', '=', invokerId).execute();
  }

  /** A new random secret (replaces any earlier one); the plain value is in this response only. */
  async rotateSecret(ctx: TenantContext, invokerId: string): Promise<{ secret: string }> {
    const secret = randomBytes(SECRET_BYTES).toString('hex');
    // ~50 ms of CPU, so the design check runs first (in its own transaction) and only then the hash
    await this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#row(tx, ctx, invokerId);
      await this.#design(tx, ctx, cur.workflow_id);
      if (cur.kind !== 'webhook') throw invalid('Only a webhook invoker has a secret');
    });
    const hash = await bcrypt.hash(secret, BCRYPT_COST);
    return this.db.withTenant(ctx, async (tx) => {
      const cur = await this.#row(tx, ctx, invokerId, true);
      await this.#design(tx, ctx, cur.workflow_id);
      if (cur.kind !== 'webhook') throw invalid('Only a webhook invoker has a secret');
      await tx.updateTable('invokers').set({ secret_hash: hash }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', invokerId).execute();
      return { secret };
    });
  }

  // ---------------------------------------------------------------------------------------------- event types

  listEventTypes(ctx: TenantContext): Promise<EventTypeDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const rows = await tx.selectFrom('event_types').selectAll().where('workspace_id', '=', ctx.workspaceId).orderBy('key').execute();
      return rows.map(toEventTypeDTO);
    });
  }

  createEventType(ctx: TenantContext, input: EventTypeInput): Promise<EventTypeDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await requirePermission(tx, ctx, 'design_workflows');
      const row = await tx
        .insertInto('event_types')
        .values({ workspace_id: ctx.workspaceId, key: input.key, name: input.name, payload_schema: json(input.payloadSchema ?? {}) })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toEventTypeDTO(row);
    });
  }

  // ------------------------------------------------------------------------------------------------- internals

  async #design(tx: Tx, ctx: TenantContext, workflowId: string): Promise<void> {
    await this.#workflowExists(tx, ctx, workflowId);
    await this.workflows.requireDesign(tx, ctx, workflowId);
  }

  async #workflowExists(tx: Tx, ctx: TenantContext, workflowId: string): Promise<void> {
    const wf = await tx.selectFrom('workflows').select('id').where('workspace_id', '=', ctx.workspaceId).where('id', '=', workflowId).executeTakeFirst();
    if (!wf) throw notFound();
  }

  async #row(tx: Tx, ctx: TenantContext, invokerId: string, lock = false): Promise<InvokerRow> {
    let q = tx.selectFrom('invokers').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', invokerId);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw notFound();
    return row as InvokerRow;
  }

  #dto(r: InvokerRow): InvokerDTO {
    const mapping = isObject(r.input_mapping) ? r.input_mapping : undefined;
    return {
      id: r.id,
      workflowId: r.workflow_id,
      kind: r.kind as InvokerDTO['kind'],
      mode: r.mode as InvokerDTO['mode'],
      config: isObject(r.config) ? r.config : {},
      ...(mapping ? { inputMapping: mapping } : {}),
      signalTransitionKey: r.signal_transition_key,
      tableId: r.table_id,
      enabled: r.enabled,
      hasSecret: r.secret_hash !== null,
      webhookUrl: r.kind === 'webhook' ? `${this.env.PLATFORM_PUBLIC_URL.replace(/\/+$/, '')}/v1/invokers/${r.id}/webhook` : null,
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  /** `invokers.next_run_at` (IST, computed here with cron-parser): set exactly while an enabled schedule invoker exists; the due-scan (§7.4) fires it. An invalid cron is `422 validation_failed`. */
  async #syncSchedule(tx: Tx, f: Final, id: string, wasSchedule: boolean): Promise<void> {
    if (f.kind === 'schedule' && f.enabled) {
      // Postgres has no cron parser without pg_cron: the next occurrence (IST) is computed here and passed as p_next (spec §7.4).
      const next = nextInvokerRun(String(f.config.cron), new Date());
      if (next === null) throw invalid(`Invalid cron schedule '${String(f.config.cron)}'`, { field: 'config.cron' });
      try {
        await sql`select private.schedule_invoker(${id}::uuid, ${String(f.config.cron)}, ${next.toISOString()}::timestamptz)`.execute(tx);
      } catch (err) {
        const e = err as { code?: string; message?: string };
        if (e.code === '22023' || /^invalid schedule/i.test(e.message ?? '')) throw invalid(`Invalid cron schedule '${String(f.config.cron)}'`, { field: 'config.cron' });
        throw err;
      }
    } else if (wasSchedule || f.kind === 'schedule') {
      await sql`select private.unschedule_invoker(${id}::uuid)`.execute(tx);
    }
  }

  /**
   * The enabled event emitters of this type with the table each one's rows come from (the bound table of its workflow version; ANY version: a draft will be
   * published; a disabled emitter emits nothing) and its real `payloadMapping`, which decides what `event.row` and the rest of the payload hold. Public only so a unit
   * test can stand in for the SQL. An UNBOUND workflow (no table) counts too (`tableId` null: its run context is what it emits), and so does an emitter with
   * target `invoker` that names this very invoker (`invokerId`): it feeds it directly, whatever the invoker's kind.
   */
  async emittersOfType(tx: Tx, ws: string, eventType: string, invokerId: string): Promise<{ tableId: string | null; payloadMapping: Record<string, unknown> }[]> {
    const rows = await sql<{ table_id: string | null; payload_mapping: Record<string, unknown> | null }>`
      select tw.table_id, e.payload_mapping from public.emitters e
      join public.workflow_versions v on v.workspace_id = e.workspace_id and v.id = e.version_id
      left join public.table_workflows tw on tw.workspace_id = v.workspace_id and tw.workflow_id = v.workflow_id
      where e.workspace_id = ${ws}::uuid and e.enabled
        and ((e.target = 'event' and e.config ->> 'eventType' = ${eventType}) or (e.target = 'invoker' and lower(e.config ->> 'invokerId') = lower(${invokerId})))`.execute(tx);
    return rows.rows.map((r) => ({ tableId: r.table_id, payloadMapping: r.payload_mapping ?? {} }));
  }

  /** Owners and admins manage everything: the exemption for a payload that comes from no table (an unbound workflow's run context). A context with no person fails closed. */
  async #isWorkspaceManager(tx: Tx, ctx: TenantContext, inTx: boolean): Promise<boolean> {
    try {
      const roles = inTx ? (ctx.actor.userId ? (await this.access.actorForUserIn(tx, ctx.workspaceId, ctx.actor.userId)).roles : []) : ctx.actor.roles;
      return roles.includes('owner') || roles.includes('admin');
    } catch {
      return false;
    }
  }

  /**
   * An event invoker (fan-out or plain) saved by someone without manage on an emitting table must not copy a column of that table the saver may not read: one a state
   * hides anywhere OR their role hides (a table they cannot see: all of them). What is read is judged by building the payload as each emitter of the type builds it and
   * rendering every reader of the invoker over it, with a touch-recording sentinel in each unreadable cell (`eventRowLeaks`).
   * No enabled emitter of the type: nothing to check; emitters are the only source of `event.row`.
   * Returns what the server-owned `copyHidden` mark becomes: the ids of the emitting tables when the saver manages EVERY one found (an unbound workflow's context counts as managed
   * by an owner or admin), `true` when there is no emitter at all and the saver is owner or admin, else false. At run time the invoker keeps reading what a state hides only for those
   * tables, so an emitter added LATER on another table is masked (event-payload-mask).
   */
  async #assertEventRowReadable(tx: Tx, ctx: TenantContext, ws: string, invokerId: string, f: Final, config: Record<string, unknown>, inTx: boolean): Promise<true | string[] | false> {
    const isEvent = f.kind === 'event';
    const fanOut = isEvent ? (config.fanOut as z.infer<typeof FanOutConfigSchema> | undefined) : undefined;
    const byTable = new Map<string | null, { payloadMapping: Record<string, unknown> }[]>();
    for (const e of await this.emittersOfType(tx, ws, isEvent ? String(config.eventType ?? '') : '', invokerId)) byTable.set(e.tableId, [...(byTable.get(e.tableId) ?? []), e]);
    const readers: EventRowReaders = {
      inputMapping: f.inputMapping,
      // the strict event config has no `payload` key; kept as defence in depth in case a kind ever reads one
      others: [config.payload, config.input],
      ...(fanOut ? { keyTemplate: fanOut.keyTemplate, filterRowsBy: fanOut.fromEvent?.filterRowsBy ?? {} } : {}),
      ...(f.mode === 'signal' && typeof config.correlationPath === 'string' ? { correlationPath: config.correlationPath } : {}),
    };
    const refuse = (leaked: string): never => {
      throw invalid(
        leaked === CONTEXT
          ? `the invoker reads the emitting run's context, input or function results, which can hold a value which a workflow state or your role hides from you, and copies it into the run's input and context, where everyone who may view the run reads it; map only fields you can read (an empty mapping copies the whole payload and is refused too), or ask a workspace owner or admin, or someone with the manage grant on the table the event comes from`
          : `the invoker copies column '${leaked}' of the event's row, which a workflow state or your role hides from you (or masks), into the run's input and context, where everyone who may view the run reads it; map readable columns only (an empty mapping copies the whole payload and is refused too), or ask someone with the manage grant on the table the event comes from`,
        { field: fanOut ? 'config.fanOut' : 'inputMapping' },
      );
    };
    let managesAll = byTable.size > 0 || (await this.#isWorkspaceManager(tx, ctx, inTx));
    const managed: string[] = [];
    for (const [tableId, emitters] of byTable) {
      if (tableId === null) {
        // an UNBOUND workflow: no table to manage and no column to hide, but its run context holds whatever started the run (a whole trigger row included)
        if (await this.#isWorkspaceManager(tx, ctx, inTx)) continue;
        managesAll = false;
        const leaked = eventRowLeaks({ fanOut: fanOut !== undefined, unreadable: [], live: null, contextUnreadable: true, emitters, readers });
        if (leaked !== undefined) refuse(leaked);
        continue;
      }
      const meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
      let access: Awaited<ReturnType<AccessService['effectiveAccess']>> | null = null;
      try {
        access = inTx ? await this.#accessAsPerson(tx, ctx, tableId) : await this.access.effectiveAccess(ctx, tableId);
      } catch {
        access = null; // a table the saver cannot even see (or a context with no person): nothing exempts them, every column is unreadable
      }
      if (access?.canManage) {
        managed.push(tableId);
        continue;
      }
      managesAll = false;
      const unreadable = new Set(await hiddenAnywhere(tx, meta));
      // hidden, masked (a mask shows part of the value: copying the cell would hand over all of it) or no level at all
      for (const c of meta.table.columns) if (c.deletedAt === null && (access === null || ![ 'read', 'edit' ].includes(access.columns[c.key] ?? ''))) unreadable.add(c.key);
      const leaked = eventRowLeaks({
        fanOut: fanOut !== undefined,
        unreadable,
        live: meta.table.columns.filter((c) => c.deletedAt === null).map((c) => c.key),
        contextUnreadable: true,
        emitters,
        readers,
      });
      if (leaked !== undefined) refuse(leaked);
    }
    return !managesAll ? false : byTable.size === 0 ? true : managed;
  }

  /** Per-kind config, mode prerequisites and the `input_mapping` type check. Returns the parsed config. */
  /**
   * `inTx` (config apply): the fan-out's access is judged INSIDE the caller's transaction (a table made by the same apply is there) and as the PERSON the
   * context names (`ctx.actor.userId`: the calling admin, or the creator of an API key), by that person's current roles: never as the key, whose own access is
   * full. A context with no person fails closed.
   */
  async #check(tx: Tx, ctx: TenantContext, workflowId: string, invokerId: string, f: Final, inTx = false): Promise<Record<string, unknown>> {
    const ws = ctx.workspaceId;
    const parsed = CONFIG_SCHEMAS[f.kind].safeParse(f.config);
    if (!parsed.success) throw invalid(`config: ${parsed.error.issues[0]?.path.join('.') ?? ''} ${parsed.error.issues[0]?.message ?? 'invalid'}`.replace(/\s+/g, ' ').trim(), { issues: parsed.error.issues });
    const config = parsed.data as Record<string, unknown>;
    delete config.copyHidden; // a client-sent mark is dropped; it is set again below, only for a manager's enabled save

    if (f.mode === 'signal') {
      if (f.signalTransitionKey === null || f.signalTransitionKey === '') throw invalid('A signal invoker needs signalTransitionKey');
      if (typeof config.correlationPath !== 'string' || config.correlationPath === '') throw invalid('A signal invoker needs config.correlationPath');
    }
    if (f.tableId !== null && !isUuid(f.tableId)) throw invalid('tableId is not a valid id');

    const fanOut = config.fanOut as z.infer<typeof FanOutConfigSchema> | undefined;
    if (fanOut) {
      // A schedule's rows are keyed by its period; an event's by the event id, so one event never starts a row twice and a new event
      // (a new fact) starts it again. Neither trigger may use the other's tokens.
      if (f.kind === 'schedule') {
        if (hasEventIdToken(fanOut.keyTemplate)) throw invalid('config.fanOut: {{eventId}} is only for event-triggered fan-out; a schedule keys on {{date}}, {{week}} or {{month}}', { field: 'config.fanOut' });
        if (fanOut.fromEvent) throw invalid('config.fanOut: fromEvent is only for event-triggered fan-out', { field: 'config.fanOut' });
      } else {
        if (!hasEventIdToken(fanOut.keyTemplate)) throw invalid('config.fanOut: an event-triggered fan-out needs {{eventId}} in keyTemplate, or a second event could not start the rows again', { field: 'config.fanOut' });
        if (hasPeriodToken(fanOut.keyTemplate)) throw invalid('config.fanOut: {{date}}, {{week}} and {{month}} are for schedules; an event keys on {{eventId}}', { field: 'config.fanOut' });
      }
      // The fan-out reads rows as the system, so the saver must be able to read what it copies: table view, the filter columns
      // and every column the mapping names. Only those named columns reach the row jobs' payload (never the whole row).
      const refs = referencedRowColumns([f.inputMapping, config.payload, config.input, fanOut.keyTemplate]);
      if (refs === 'all') throw invalid('config.fanOut: map individual row columns ($.payload.row.<column>); copying the whole row is not allowed', { field: 'config.fanOut' });
      const gate = fanOut.ready;
      let savedByManager = true; // on every table the fan-out names
      for (const [tableId, filters] of [[fanOut.tableId, fanOut.filters ?? []], ...(gate ? [[gate.tableId, gate.filters ?? []] as const] : [])] as const) {
        let meta;
        try {
          meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
        } catch (err) {
          if (err instanceof PlatformError && err.code === 'not_found') throw invalid('config.fanOut names a table that is not in this workspace', { field: 'config.fanOut' });
          throw err;
        }
        const access = inTx ? await this.#accessAsPerson(tx, ctx, tableId) : await this.access.effectiveAccess(ctx, tableId);
        assertViewable(access);
        if (!access.canManage) savedByManager = false;
        // The fan-out reads every matching row as the system, so a saver whose view is limited to some rows (a row scope) may not
        // create one: it would copy rows they cannot see. Null means every row; anything else (also undefined) fails closed.
        if (access.rowPredicate.view !== null) throw invalid('config.fanOut: you can only view some rows of this table, so you cannot fan out over it', { field: 'config.fanOut' });
        try {
          validateClauses(meta, filters, access.columns);
          // Which rows match a filter is observable (which runs start, and whether the data-ready gate opens), so a column a workflow state hides from members must not be
          // filtered on by a saver without manage (who may read it anyway): the runs would reveal the value. A disabled invoker is not checked.
          if (f.enabled && !access.canManage) {
            const named = [...flattenClauses(filters).map((c) => c.clause.column), ...(tableId === fanOut.tableId ? Object.keys(fanOut.fromEvent?.filterRowsBy ?? {}) : [])];
            if (named.length > 0) {
              const hiddenHere = await hiddenAnywhere(tx, meta);
              const leakedFilter = named.find((k) => hiddenHere.has(k));
              if (leakedFilter !== undefined)
                throw invalid(`config.fanOut filters on column '${leakedFilter}', which a workflow state hides from members; which runs start would reveal its value. Filter on readable columns only (or ask someone with the manage grant on the table)`, { field: 'config.fanOut' });
            }
          }
          if (tableId === fanOut.tableId) {
            // fromEvent.filterRowsBy names row columns that become filters: they must exist and be readable by the saver, like any filter column
            for (const k of Object.keys(fanOut.fromEvent?.filterRowsBy ?? {})) {
              const col = meta.columnsByKey.get(k);
              if (!col || col.deletedAt) throw invalid(`config.fanOut.fromEvent: '${k}' is not a column of the table`, { field: 'config.fanOut' });
              if (access.columns[k] === undefined || access.columns[k] === 'hidden') throw invalid(`config.fanOut.fromEvent: you cannot read column '${k}'`, { field: 'config.fanOut' });
            }
            for (const k of refs) {
              const col = meta.columnsByKey.get(k);
              if (!col || col.deletedAt) throw invalid(`config.fanOut: '${k}' is not a column of the table`, { field: 'config.fanOut' });
              if (access.columns[k] === undefined || access.columns[k] === 'hidden') throw invalid(`config.fanOut: you cannot read column '${k}'`, { field: 'config.fanOut' });
            }
            // Each row job carries the named columns into a run's input and context, which everyone who may view the run reads, whatever state the row is in. A column a
            // workflow state hides from members must not be copied by a saver without manage (who may read it anyway). A disabled invoker is not checked (as for a row invoker's mapping).
            if (f.enabled && refs.length > 0 && !access.canManage) {
              const hidden = await hiddenAnywhere(tx, meta);
              const leaked = refs.filter((k) => hidden.has(k));
              if (leaked.length > 0)
                throw invalid(`config.fanOut copies column '${leaked[0]}', which a workflow state hides from members, into the run's input and context, where everyone who may view the run reads it; map readable columns only (or ask someone with the manage grant on the table)`, { field: 'config.fanOut' });
            }
          }
        } catch (err) {
          if (err instanceof PlatformError && ['unknown_column', 'hidden_column', 'invalid_filter'].includes(err.code)) throw invalid(`config.fanOut: ${err.message}`, { field: 'config.fanOut' });
          throw err;
        }
      }
      // `copyHidden` is the server's: a client-sent value is dropped, and it is set again only by a saver with manage (so a non-manager's edit clears it)
      const { copyHidden: _sent, ...own } = fanOut;
      void _sent;
      config.fanOut = { ...own, columns: refs, ...(savedByManager ? { copyHidden: true as const } : {}) };
    }
    // An event invoker (fan-out or plain) carries the EVENT's payload into the run; an emitter with an empty payload mapping emits the emitting run's whole row, so it can
    // hold a column the saver may not read (state-hidden or role-hidden) on the EMITTING table (not the fan-out's). Judged after the fan-out checks, for every event kind.
    // the mark is stamped only where an event can arrive and the config is not exported (a webhook or schedule has none; `manual` stays: an emitter with target `invoker` can reach it)
    if (f.enabled && (f.kind === 'event' || f.kind === 'manual')) {
      const managed = await this.#assertEventRowReadable(tx, ctx, ws, invokerId, f, config, inTx);
      if (managed !== false) config.copyHidden = managed;
    } else if (f.enabled) await this.#assertEventRowReadable(tx, ctx, ws, invokerId, f, config, inTx);

    let columns: Parameters<typeof fromColumns>[0] | null = null;
    let tableHidden = new Set<string>();
    if (ROW_KINDS.has(f.kind) || f.mode === 'create_row_and_start') {
      if (f.tableId === null) throw invalid(ROW_KINDS.has(f.kind) ? `A ${f.kind} invoker needs tableId` : 'create_row_and_start needs tableId');
      try {
        const meta = await this.catalog.load(tx, f.tableId, { workspaceId: ws });
        columns = meta.table.columns;
        // the columns some state of a workflow bound to the table hides (and the calculated ones over them)
        // (a disabled invoker copies nothing, so it is not checked: disabling a leaking one must stay possible)
        if (ROW_KINDS.has(f.kind) && f.enabled && (hasKeys(f.inputMapping) || hasKeys(config.input))) tableHidden = await hiddenAnywhere(tx, meta);
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'not_found') throw invalid('tableId names no table of this workspace');
        throw err;
      }
    }
    if (f.mode === 'create_row_and_start') {
      const binding = await tx.selectFrom('table_workflows').select('table_id').where('workspace_id', '=', ws).where('workflow_id', '=', workflowId).executeTakeFirst();
      if (!binding || binding.table_id !== f.tableId) throw invalid("create_row_and_start needs the workflow to be bound to the invoker's table");
    }
    if (f.kind === 'row_updated' && Array.isArray(config.columns) && columns) {
      const known = new Set(columns.filter((c) => c.deletedAt === null).map((c) => c.key));
      const unknown = (config.columns as string[]).find((k) => !known.has(k));
      if (unknown !== undefined) throw invalid(`config.columns: '${unknown}' is not a column of the table`);
    }

    // a row invoker's mapping becomes the run's input and context, which everyone who may view the run reads: it must not copy a column a state hides unless the saver may read it anyway (manage)
    if (tableHidden.size > 0 && f.tableId !== null) {
      const access = inTx ? await this.#accessAsPerson(tx, ctx, f.tableId) : await this.access.effectiveAccess(ctx, f.tableId);
      if (!access.canManage) {
        // `create_row_and_start` takes the run input from `config.input`, rendered over the same payload
        const leaked = [...new Set([...(hasKeys(f.inputMapping) ? mappingLeaks(f.inputMapping, columns ?? [], tableHidden) : []), ...(hasKeys(config.input) ? mappingLeaks(config.input, columns ?? [], tableHidden) : [])])];
        if (leaked.length > 0)
          throw invalid(`inputMapping or config.input copies column '${leaked[0]}', which a workflow state hides from members, into the run's input and context, where everyone who may view the run reads it; map readable columns only (or ask someone with the manage grant on the table)`, { field: 'inputMapping', columns: leaked });
      }
    }

    // (ACCESS-LOCK-HIDDEN-EMITTER-INVOKER-SAVE-RECHECK) the run this invoker starts keeps the whole trigger row in `run.context.row`: a connector write-back of this workflow (draft or published)
    // that sends a column the table hides would copy it to the provider and back into the run. Publish judges it from the invokers that exist THEN, so an invoker saved (or enabled) afterwards is judged here
    if (ROW_KINDS.has(f.kind) && f.enabled && f.tableId !== null) {
      // the cheap hidden check first: access is resolved only when something leaks (a config-apply context that names no person must not be refused when nothing does)
      const sent = await this.validate.invokerWriteBackLeaks(tx, ws, workflowId, f.tableId);
      if (sent.columns.length > 0) {
        const access = inTx ? await this.#accessAsPerson(tx, ctx, f.tableId) : await this.access.effectiveAccess(ctx, f.tableId);
        if (!access.canManage)
          throw invalid(`a connector emitter of this workflow (${sent.emitters.map((e) => `${e.id}, ${e.version}`).join('; ')}) writes back an answer after sending column '${sent.columns[0]}', which a workflow state hides from members; saving this row invoker would copy it into the run, where everyone who may view the run reads it. Send readable columns only, or ask someone with the manage grant on the table to save the invoker`, { field: 'emitters', columns: sent.columns, emitters: sent.emitters });
      }
    }

    // the type of the payload the invoke job renders the mapping over (`{payload}`)
    let source: TypeSchema | null = null;
    if (f.kind === 'webhook') source = (config.inputSchema as TypeSchema | undefined) ?? null;
    else if (f.kind === 'event') {
      // the type must exist whether or not the invoker fans out: a typo would save and never fire
      const et = await tx.selectFrom('event_types').select('payload_schema').where('workspace_id', '=', ws).where('key', '=', String(config.eventType)).executeTakeFirst();
      if (!et) throw invalid(`Unknown event type '${String(config.eventType)}'`, { field: 'config.eventType' });
      source = isObject(et.payload_schema) && Object.keys(et.payload_schema).length > 0 ? (et.payload_schema as unknown as TypeSchema) : null;
    } else if (ROW_KINDS.has(f.kind) && columns) source = rowPayloadSchema(columns);
    // an event fan-out's row jobs carry {event, row, rowId, tableId, eventId}, not the event's own shape: nothing to type-check the mapping against
    if (fanOut && f.kind !== 'schedule') source = null;

    if (f.inputMapping && Object.keys(f.inputMapping).length > 0 && source && f.mode !== 'signal') {
      let target: TypeSchema | null;
      if (f.mode === 'create_row_and_start') target = fromColumns(columns!, { forWrite: true });
      else target = await this.#startInput(tx, ws, workflowId);
      if (target && (target.properties || target.type)) {
        const boundary = `invoker:${invokerId}`;
        const root: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { payload: source }, required: ['payload'] };
        const issues = checkMapping(boundary, f.inputMapping, root, target);
        if (issues.length > 0) {
          throw new PlatformError('type_mismatch', issues[0].message ? `${issues[0].path}: ${issues[0].message}` : 'Type mismatch', { boundary, issues });
        }
      }
    }
    return config;
  }

  /** The access of the person the context names, resolved in the caller's transaction (see `#check`). */
  async #accessAsPerson(tx: Tx, ctx: TenantContext, tableId: string): Promise<ResolvedAccess> {
    const userId = ctx.actor.userId;
    if (!userId) throw new PlatformError('forbidden', 'A fan-out invoker needs a person whose access can be checked', { reason: 'fan_out_no_person' });
    const actor = await this.access.actorForUserIn(tx, ctx.workspaceId, userId);
    return this.access.effectiveAccessIn(tx, actor, tableId);
  }

  /** The start input contract: the published version's `input_schema`, else the latest version's. `null` when undeclared. */
  async #startInput(tx: Tx, ws: string, workflowId: string): Promise<TypeSchema | null> {
    const wf = await tx.selectFrom('workflows').select('published_version_id').where('workspace_id', '=', ws).where('id', '=', workflowId).executeTakeFirst();
    const q = tx.selectFrom('workflow_versions').select('input_schema').where('workspace_id', '=', ws).where('workflow_id', '=', workflowId);
    const v = wf?.published_version_id ? await q.where('id', '=', wf.published_version_id).executeTakeFirst() : await q.orderBy('version', 'desc').executeTakeFirst();
    const s = v?.input_schema;
    return isObject(s) && Object.keys(s).length > 0 ? (s as unknown as TypeSchema) : null;
  }
}

const toEventTypeDTO = (r: { id: string; key: string; name: string; payload_schema: unknown }): EventTypeDTO => ({
  id: r.id,
  key: r.key,
  name: r.name,
  payloadSchema: isObject(r.payload_schema) && Object.keys(r.payload_schema).length > 0 ? (r.payload_schema as unknown as TypeSchema) : null,
});

const hasKeys = (v: unknown): v is Record<string, unknown> => isObject(v) && Object.keys(v).length > 0;

/**
 * The hidden columns a row invoker's `inputMapping` would copy: render it over a trigger payload (`{row, rowId, tableId, changedColumns, origin}`) whose row holds a unique canary in
 * every hidden column, through the same `renderMapping` the invoke job uses, and report the columns whose canary shows up anywhere in the result (nested, array, interpolated or
 * renamed alike). The default shape (`row`, `rowId`, `tableId` copied under their own keys) is attributed and masked at read, so a mapping that keeps all three is not counted.
 */
export function mappingLeaks(mapping: Record<string, unknown>, columns: readonly { key: string; deletedAt: string | null }[], hidden: ReadonlySet<string>): string[] {
  const tag = randomUUID().slice(0, 8);
  const canary = (k: string): string => `CANARY_${k}_${tag}`;
  const row: Record<string, string> = {};
  for (const c of columns) if (c.deletedAt === null) row[c.key] = hidden.has(c.key) ? canary(c.key) : 'ok';
  for (const k of hidden) row[k] = canary(k);
  const payload = { row, rowId: 'row-id', tableId: 'table-id', changedColumns: [] as string[], origin: 'api' };
  const same = (k: string, path: string): boolean => typeof mapping[k] === 'string' && (mapping[k] as string).replace(/^\{\{\s*|\s*\}\}$/g, '').replace(/^\$\./, '') === path;
  const rendered = renderMapping(mapping, { payload }) as Record<string, unknown>;
  const attributed = same('row', 'payload.row') && same('rowId', 'payload.rowId') && same('tableId', 'payload.tableId');
  const out = { ...rendered };
  if (attributed) delete out.row;
  const shown = JSON.stringify(out);
  return [...hidden].filter((k) => shown.includes(canary(k)));
}
