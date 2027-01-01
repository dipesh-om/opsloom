import { Inject, Injectable } from '@nestjs/common';
import type { ColumnDTO, CommitEffect, FunctionRef, Problem, TableMeta, TypeSchema, ValidationReport } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { lockOmitSet } from '../access/lock-omit';
import { guardOptionsFromEnv } from '../../common/http/ssrf';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AccessService } from '../access/access.service';
import { FunctionsService } from '../functions/functions.service';
import { loadTableByKey } from '../functions/table-by-key';
import { withRole } from '../tables/ddl/ddl-executor';
import { todayIn } from '../rules/dto';
import { RuleResolver } from '../rules/rule-resolver';
import { RulesService } from '../rules/rules.service';
import { TableCatalog } from '../tables/table-catalog';
import { type GraphSnapshot, GraphRepo } from './graph.repo';
import { isLedgerPost, literalAccountKeys, type LedgerEnv } from '../ledger/ledger-post-validate';
import { effectTableIds, workflowEffectTableIds, type EffectsEnv, type EffectTable, type EffectTransition, type EffectWorkflow } from './pipeline/effects/effects-validate';
import { isRuleTransformDef, transformProblems } from './rule-binding';
import { connectorInputLeaks, correlationColumnOf, validateGraph, type ValidateEnv } from './validate';
import { WorkflowsService } from './workflows.service';
import { tableRef } from '../tables/ddl/physical';
import { calcReadSet } from '../../common/access/column-levels';

type Tx = Transaction<DB>;

const schemaOrNull = (v: unknown): TypeSchema | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0 ? (v as TypeSchema) : null;

/** `ok` = no error-level problem. */
export const toReport = (problems: Problem[]): ValidationReport => ({ ok: !problems.some((p) => p.level === 'error'), problems });

/** The function and form versions a publish pins instead of the current published ones (by function id and form id). */
export interface PublishPins {
  forms?: Map<string, string>;
  functions?: Map<string, string>;
}

/**
 * `POST /v1/workflow-versions/:id/validate` (Track D Task 4): loads the graph and everything `validateGraph` needs from
 * the database, in one transaction. Needs "design" on the workflow (as the edits do). Publish (Task 5) calls `report`
 * inside its own transaction through `reportInTx`.
 */
@Injectable()
export class ValidateService {
  constructor(
    private readonly db: DbService,
    private readonly graph: GraphRepo,
    private readonly workflows: WorkflowsService,
    private readonly catalog: TableCatalog,
    private readonly access: AccessService,
    private readonly functions: FunctionsService,
    private readonly ruleResolver: RuleResolver,
    private readonly rules: RulesService,
    @Inject(ENV) private readonly appEnv: Env,
  ) {}

  report(ctx: TenantContext, versionId: string): Promise<ValidationReport> {
    return this.db.withTenant(ctx, async (tx) => {
      const v = await this.graph.version(tx, ctx.workspaceId, versionId);
      await this.workflows.requireDesign(tx, ctx, v.workflow_id);
      return this.reportInTx(tx, ctx, versionId);
    });
  }

  /** The report inside the caller's transaction (no permission check; the caller has its own). `pins`: validate against those function and form versions, as a publish with pins will pin them. */
  async reportInTx(tx: Tx, ctx: TenantContext, versionId: string, pins?: PublishPins): Promise<ValidationReport> {
    const g = await this.graph.load(tx, versionId, ctx.workspaceId);
    return toReport(validateGraph(g, await this.env(tx, ctx, g, pins)));
  }

  /**
   * (Task 12b) The error-level problems of a workflow's start definition (binding start checks and start effects, or the
   * version's own), for the endpoints that save one (`POST /tables/:id/workflows`, `PATCH /table-workflows/:id`, `PATCH
   * /workflow-versions/:id`). Same evaluation as `/validate` over `versionId` (a draft or published version), narrowed to the
   * start paths so an unrelated defect of the graph does not block saving them.
   */
  async startProblems(tx: Tx, ctx: TenantContext, versionId: string): Promise<Problem[]> {
    const g = await this.graph.load(tx, versionId, ctx.workspaceId);
    const problems = validateGraph(g, await this.env(tx, ctx, g));
    const startPath = (p: Problem): boolean => p.path !== undefined && /^(startChecks|startEffects|binding\.startChecks)(\.|$)/.test(p.path);
    return problems.filter((p) => p.level === 'error' && startPath(p));
  }

  /** Everything `validateGraph` reads from the database. */
  async env(tx: Tx, ctx: TenantContext, g: GraphSnapshot, pins?: PublishPins): Promise<ValidateEnv> {
    const ws = ctx.workspaceId;
    const [roles, attributes, ops, events, signals] = await Promise.all([
      tx.selectFrom('workspace_roles').select('key').where('workspace_id', '=', ws).execute(),
      tx.selectFrom('workspace_attributes').select('key').where('workspace_id', '=', ws).execute(),
      sql<{ name: string; read_only: boolean; input_schema: unknown; output_schema: unknown }>`
        select c.key || '.' || o.key as name, o.read_only, o.input_schema, o.output_schema
        from public.connector_operations o
        join public.connectors c on c.workspace_id = o.workspace_id and c.id = o.connector_id
        where o.workspace_id = ${ws}::uuid`.execute(tx),
      tx.selectFrom('event_types').select(['key', 'payload_schema']).where('workspace_id', '=', ws).execute(),
      tx
        .selectFrom('invokers')
        .select('signal_transition_key')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', g.workflow.id)
        .where('enabled', '=', true)
        .where('signal_transition_key', 'is not', null)
        .execute(),
    ]);

    const meta = g.binding ? await this.catalog.load(tx, g.binding.tableId, { workspaceId: ws }) : null;
    return {
      roles: new Set(roles.map((r) => r.key)),
      attributes: new Set(attributes.map((a) => a.key)),
      operations: new Map(ops.rows.map((o) => [o.name, { readOnly: o.read_only, inputSchema: schemaOrNull(o.input_schema), outputSchema: schemaOrNull(o.output_schema) }])),
      eventTypes: new Map(events.map((e) => [e.key, schemaOrNull(e.payload_schema)])),
      tableColumns: meta ? meta.table.columns : null,
      signalKeys: signals.map((s) => s.signal_transition_key as string),
      tables: await this.#emitterTables(tx, ws, g),
      guard: guardOptionsFromEnv(this.appEnv),
      loopPath: await this.#loopPath(tx, ws, g),
      heldStateKeys: await this.#heldStateKeys(tx, g, meta),
      publishedStateKeys: await this.#publishedStateKeys(tx, ws, g.workflow.publishedVersionId),
      effects: await this.#effectsEnv(tx, ws, g, meta),
      ruleProblems: await this.#ruleProblems(tx, ws, g, meta ? meta.table.columns : null),
      functionProblems: await this.#functionProblems(tx, ctx, g, pins),
      formProblems: await this.#formProblems(tx, ws, g, pins),
      ...(meta ? { unreadableColumns: await this.#unreadableColumns(tx, ctx, meta), ...(await this.#hiddenByState(tx, ws, g.workflow.id, meta).then((h) => ({ hiddenByState: h.byState, hiddenElsewhere: h.elsewhere }))) } : {}),
      ...(meta && !(await this.access.effectiveAccessIn(tx, ctx.actor, meta.table.id)).canManage ? { saverCannotManage: true } : {}),
      ...(await this.#triggerHidden(tx, ctx, ws, g, meta)),
      ...(meta ? await this.#correlationColumn(tx, ws, g) : {}),
      ...(meta && g.transitions.some((t) => t.hubScope != null) ? { hubScopeColumns: await this.#hubScopeColumns(tx, ws, g.workflow.id, meta) } : {}),
    };
  }

  /** The bound-table column the workflow's `correlation_path` reads (`row.<key>`), if any: the run's correlation key is that cell. */
  async #correlationColumn(tx: Tx, ws: string, g: GraphSnapshot): Promise<{ correlationColumn?: string }> {
    const wf = await tx.selectFrom('workflows').select('correlation_path').where('workspace_id', '=', ws).where('id', '=', g.workflow.id).executeTakeFirst();
    const column = correlationColumnOf(wf?.correlation_path);
    return column ? { correlationColumn: column } : {};
  }

  /**
   * The columns a `hidden` state lock hides in some state, on the tables a row invoker of this workflow watches (other than the bound table, which `#hiddenByState`
   * covers): a row-triggered run keeps the whole trigger row in `run.context.row`, so an UNBOUND workflow (no table in the check's env) is judged against them.
   */
  async #triggerHidden(tx: Tx, ctx: TenantContext, ws: string, g: GraphSnapshot, meta: TableMeta | null): Promise<{ triggerHidden?: Set<string>; triggerHiddenUnmanaged?: Set<string> }> {
    const inv = await sql<{ table_id: string }>`
      select distinct table_id from public.invokers
      where workspace_id = ${ws}::uuid and workflow_id = ${g.workflow.id}::uuid and enabled and table_id is not null`.execute(tx);
    const tables = inv.rows.map((r) => r.table_id).filter((t) => t !== meta?.table.id);
    if (tables.length === 0) return {};
    const out = new Set<string>();
    const unmanaged = new Set<string>();
    for (const tableId of tables) {
      const omit = await this.#hiddenOnTable(tx, ws, tableId);
      // wb#934: manage on the table the payload comes from exempts; judged per trigger table
      const canManage = omit.size === 0 ? true : (await this.access.effectiveAccessIn(tx, ctx.actor, tableId)).canManage;
      for (const k of omit) {
        out.add(k);
        if (!canManage) unmanaged.add(k);
      }
    }
    return out.size > 0 ? { triggerHidden: out, ...(unmanaged.size > 0 ? { triggerHiddenUnmanaged: unmanaged } : {}) } : {};
  }

  /** The columns some state of a workflow bound to the table hides, with the calculated columns reading them (as for the bound table). */
  async #hiddenOnTable(tx: Tx, ws: string, tableId: string): Promise<Set<string>> {
    const tm = await this.catalog.load(tx, tableId, { workspaceId: ws });
    const keyOf = new Map(tm.table.columns.map((c) => [c.id, c.key]));
    const locks = await sql<{ column_id: string }>`
      select column_id from public.state_column_locks
      where workspace_id = ${ws}::uuid and level = 'hidden' and workflow_id = any(${tm.table.workflows.map((w) => w.workflowId)}::uuid[])`.execute(tx);
    const keys = new Set<string>();
    for (const l of locks.rows) {
      const k = keyOf.get(l.column_id);
      if (k) keys.add(k);
    }
    return lockOmitSet(tm, keys);
  }

  /**
   * (ACCESS-LOCK-HIDDEN-EMITTER-INVOKER-SAVE-RECHECK) The columns of `tableId` that a connector write-back of this workflow, in ANY of its draft or published versions,
   * would send to the provider once a row invoker on that table starts its runs (the trigger row sits in `run.context.row`): publish judges them from the invokers that
   * exist THEN, so an invoker saved afterwards must be judged here. Same canary render as publish; keys only. The bound table is left out (publish judges it through its state locks).
   */
  async invokerWriteBackLeaks(tx: Tx, ws: string, workflowId: string, tableId: string): Promise<{ columns: string[]; emitters: { id: string; version: string }[] }> {
    const hidden = await this.#hiddenOnTable(tx, ws, tableId);
    if (hidden.size === 0) return { columns: [], emitters: [] };
    const versions = await tx.selectFrom('workflow_versions').select(['id', 'status']).where('workspace_id', '=', ws).where('workflow_id', '=', workflowId).where('status', 'in', ['draft', 'published']).execute();
    const leaked = new Set<string>();
    const emitters: { id: string; version: string }[] = [];
    for (const v of versions) {
      const g = await this.graph.load(tx, v.id, ws);
      if (g.binding?.tableId === tableId) continue;
      const live = g.binding ? new Set((await this.catalog.load(tx, g.binding.tableId, { workspaceId: ws })).table.columns.filter((c) => c.deletedAt === null).map((c) => c.key)) : null;
      const { correlationColumn } = g.binding ? await this.#correlationColumn(tx, ws, g) : { correlationColumn: undefined };
      for (const e of g.emitters) {
        if (e.target !== 'connector' || !e.enabled || Object.keys(e.writeBack ?? {}).length === 0) continue;
        const ks = connectorInputLeaks(e, live, new Set(), hidden, correlationColumn);
        for (const k of ks) leaked.add(k);
        if (ks.length > 0) emitters.push({ id: e.id, version: v.status });
      }
    }
    return { columns: [...leaked].sort(), emitters };
  }

  /**
   * Per state key, the columns a `hidden` state lock hides on reads, with the calculated columns reading them (`lockOmitSet`); `elsewhere`: the columns the OTHER
   * workflows bound to the same table hide in some state (the row can be in any of their states, so their locks drop the column for this workflow's functions too).
   */
  async #hiddenByState(tx: Tx, ws: string, workflowId: string, meta: TableMeta): Promise<{ byState: Map<string, Set<string>>; elsewhere: Map<string, Set<string>> }> {
    const rows = await sql<{ workflow_id: string; state_key: string; column_id: string }>`
      select workflow_id, state_key, column_id from public.state_column_locks
      where workspace_id = ${ws}::uuid and level = 'hidden' and workflow_id = any(${meta.table.workflows.map((w) => w.workflowId)}::uuid[])`.execute(tx);
    const keyOf = new Map(meta.table.columns.map((c) => [c.id, c.key]));
    const locked = new Map<string, Set<string>>();
    const other = new Map<string, Set<string>>();
    for (const r of rows.rows) {
      const k = keyOf.get(r.column_id);
      if (!k) continue;
      if (r.workflow_id === workflowId) locked.set(r.state_key, (locked.get(r.state_key) ?? new Set<string>()).add(k));
      else other.set(r.state_key, (other.get(r.state_key) ?? new Set<string>()).add(k));
    }
    return { byState: new Map([...locked].map(([state, keys]) => [state, lockOmitSet(meta, keys)])), elsewhere: new Map([...other].map(([state, keys]) => [state, lockOmitSet(meta, keys)])) };
  }

  /**
   * (SP-CB-06) The columns of the bound table that someone other than owner/admin can edit, resolved as the access service does (a role's table grant, else its
   * module grant; actions are a union over roles, the column level the highest, so an explicit `edit` level counts whenever any role holds the `edit` action;
   * `manage` counts as an editor). Status and system columns are never editable; a calculated column is editable when anything it reads (mapping, `asOf`, same-name
   * inputs, through other calculated columns) is, or when its inputs are not known. `manageEditable` are the columns a `manage` holder can edit: a state lock does
   * not hold them back (the row writer lets a manager through). `locked` is the columns each state of the workflow locks (`state_column_locks`); a lock on a
   * calculated column counts only when every editable input is locked in that state too. A lock protects only in the transition's from-state.
   */
  async #hubScopeColumns(tx: Tx, ws: string, workflowId: string, meta: TableMeta): Promise<NonNullable<ValidateEnv['hubScopeColumns']>> {
    const tableId = meta.table.id;
    const tableRows = await sql<{ role_key: string; actions: string[] }>`select role_key, actions from public.table_access where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid`.execute(tx);
    const moduleRows = await sql<{ role_key: string; actions: string[] }>`select role_key, actions from public.module_access where workspace_id = ${ws}::uuid and module_id = ${meta.table.moduleId}::uuid`.execute(tx);
    const levels = await sql<{ column_id: string; role_key: string; level: string }>`select column_id, role_key, level from public.column_access where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid`.execute(tx);
    const locks = await sql<{ state_key: string; column_id: string }>`select state_key, column_id from public.state_column_locks where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid`.execute(tx);
    const actionsOf = new Map<string, string[]>(moduleRows.rows.map((r) => [r.role_key, r.actions]));
    for (const r of tableRows.rows) actionsOf.set(r.role_key, r.actions);
    const held = [...actionsOf].filter(([role]) => role !== 'owner' && role !== 'admin');
    const editors = held.filter(([, a]) => a.includes('edit') || a.includes('manage')).map(([role]) => role);
    const managers = new Set(held.filter(([, a]) => a.includes('manage')).map(([role]) => role));
    const anyEdit = editors.length > 0;
    const explicit = new Map(levels.rows.map((l) => [`${l.column_id}\u0000${l.role_key}`, l.level]));
    const explicitEdit = new Set(levels.rows.filter((l) => l.level === 'edit' && l.role_key !== 'owner' && l.role_key !== 'admin').map((l) => l.column_id));
    const editable = new Set<string>();
    const keyOf = new Map<string, string>();
    const live = meta.table.columns.filter((c) => c.deletedAt === null);
    for (const c of live) {
      keyOf.set(c.id, c.key);
      if (c.type === 'status' || c.type === 'code_sequence' || c.isSystem || c.calc) continue;
      if (editors.some((r) => (explicit.get(`${c.id}\u0000${r}`) ?? 'edit') === 'edit') || (anyEdit && explicitEdit.has(c.id))) editable.add(c.key);
    }
    // what a calculated column reads (mapping, `asOf`, same-name auto-bound inputs); null when the catalog did not load them (fail closed: editable)
    const readsOf = (c: (typeof live)[number]): Set<string> | null => (c.calc && meta.calcReads ? calcReadSet(c.calc, meta.calcReads.get(c.key)) : null);
    for (let changed = true; changed; ) {
      changed = false;
      for (const c of live) {
        if (!c.calc || editable.has(c.key)) continue;
        const reads = readsOf(c);
        if (reads === null || [...reads].some((k) => editable.has(k))) {
          editable.add(c.key);
          changed = true;
        }
      }
    }
    // a user can hold `manage` through one role and the column level through another, and a manager skips state locks: with any manager role, every editable column is open to a manager
    const manageEditable = new Set<string>(managers.size > 0 ? editable : []);
    // the editable plain columns a calculated column ends up reading, through other calculated columns
    const leavesOf = (key: string, seen = new Set<string>()): Set<string> => {
      const out = new Set<string>();
      const c = live.find((x) => x.key === key);
      if (!c || seen.has(key)) return out;
      seen.add(key);
      const reads = readsOf(c);
      if (!c.calc) {
        if (editable.has(key)) out.add(key);
        return out;
      }
      if (reads === null) out.add(key); // inputs unknown: the column itself stands for them
      else for (const r of reads) for (const l of leavesOf(r, seen)) out.add(l);
      return out;
    };
    const locked = new Map<string, Set<string>>();
    for (const l of locks.rows) {
      const k = keyOf.get(l.column_id);
      if (k) locked.set(l.state_key, (locked.get(l.state_key) ?? new Set<string>()).add(k));
    }
    // the row writer checks a lock against the columns the caller wrote, and a calculated cell is recomputed from its inputs: a lock on one protects only when every editable input is locked too
    for (const set of locked.values()) {
      for (const k of [...set]) {
        const c = live.find((x) => x.key === k);
        if (c?.calc && [...leavesOf(k)].some((leaf) => leaf === k || !set.has(leaf))) set.delete(k);
      }
    }
    return { editable, manageEditable, locked };
  }

  /** Live column keys of the bound table that are hidden or masked for the saver (a column she has no level for counts as hidden). */
  async #unreadableColumns(tx: Tx, ctx: TenantContext, meta: TableMeta): Promise<Set<string>> {
    const a = await this.access.effectiveAccessIn(tx, ctx.actor, meta.table.id);
    const out = new Set<string>();
    for (const c of meta.table.columns) {
      if (c.deletedAt !== null) continue;
      const level = a.columns[c.key];
      if (level !== 'read' && level !== 'edit') out.add(c.key);
    }
    for (const k of Object.keys(a.maskedColumns ?? {})) out.add(k);
    return out;
  }

  /** (Task 56) Each rule transform against the version of its rule in force today (or its pin): inputs, output fields and column types. */
  async #ruleProblems(tx: Tx, ws: string, g: GraphSnapshot, columns: ColumnDTO[] | null): Promise<Problem[]> {
    const out: Problem[] = [];
    let asOf: string | null = null;
    for (const t of g.transitions) {
      for (const x of t.transforms) {
        if (!isRuleTransformDef(x)) continue;
        asOf ??= todayIn(await this.rules.zone(tx, ws));
        const found = await this.ruleResolver.resolve(tx, ws, typeof x.pin === 'number' ? { key: x.rule, version: x.pin } : { key: x.rule }, asOf);
        out.push(...transformProblems(x, found?.definition ?? null, `transitions.${t.key}.transforms.${x.key}`, columns));
      }
    }
    return out;
  }

  /**
   * A cycle of enabled emitters that starts a workflow again and leads back to this one, as workflow keys (`po, vendor,
   * po`). Edges: a workflow's emitting version (this version, and the published version of every other workflow) →
   * the workflow of each enabled invoker it can reach, by `event` (the invoker's `config.eventType`) or `invoker`
   * (`config.invokerId`). A walk never visits a workflow twice, except to close the cycle at this one.
   */
  async #loopPath(tx: Tx, ws: string, g: GraphSnapshot): Promise<string[] | null> {
    const wf = g.workflow.id;
    const row = (
      await sql<{ path: string[] }>`
        with recursive emitting as (
          select v.id as version_id, v.workflow_id
          from public.workflow_versions v
          where v.workspace_id = ${ws}::uuid
            and (v.id = ${g.version.id}::uuid
                 or v.id in (select w.published_version_id from public.workflows w
                             where w.workspace_id = ${ws}::uuid and w.id <> ${wf}::uuid and w.published_version_id is not null
                               and w.archived_at is null))
        ),
        -- an archived workflow does not start runs
        live as (select id from public.workflows where workspace_id = ${ws}::uuid and archived_at is null),
        edges as (
          select em.workflow_id as src, i.workflow_id as dst
          from emitting em
          join public.emitters e on e.workspace_id = ${ws}::uuid and e.version_id = em.version_id and e.enabled and e.target = 'event'
          join public.invokers i on i.workspace_id = ${ws}::uuid and i.enabled and i.kind = 'event' and i.mode <> 'signal' and i.config ->> 'eventType' = e.config ->> 'eventType'
          join live on live.id = i.workflow_id
          union
          select em.workflow_id, i.workflow_id
          from emitting em
          join public.emitters e on e.workspace_id = ${ws}::uuid and e.version_id = em.version_id and e.enabled and e.target = 'invoker'
          join public.invokers i on i.workspace_id = ${ws}::uuid and i.enabled and i.mode <> 'signal' and i.id::text = e.config ->> 'invokerId'
          join live on live.id = i.workflow_id
        ),
        walk as (
          select e.dst, array[e.src, e.dst] as path from edges e where e.src = ${wf}::uuid
          union all
          select e.dst, w.path || e.dst
          from walk w join edges e on e.src = w.dst
          where w.dst <> ${wf}::uuid and (e.dst = ${wf}::uuid or not e.dst = any (w.path))
            -- a walk never revisits a workflow, so it is short anyway; the cap keeps a wide workspace from exploding the search
            and cardinality(w.path) < 12
        )
        select path from walk where dst = ${wf}::uuid order by cardinality(path) limit 1`.execute(tx)
    ).rows[0];
    if (!row) return null;
    const keys = await tx.selectFrom('workflows').select(['id', 'key']).where('workspace_id', '=', ws).where('id', 'in', row.path).execute();
    const byId = new Map(keys.map((k) => [k.id, k.key]));
    return row.path.map((id) => byId.get(id) ?? id);
  }

  /** The live tables (by key, all live columns) that an enabled create_row/update_row emitter names; an unknown or archived key is left out. */
  async #emitterTables(tx: Tx, ws: string, g: GraphSnapshot): Promise<Map<string, ColumnDTO[]>> {
    const keys = new Set<string>();
    for (const e of g.emitters) {
      if (e.enabled && (e.target === 'create_row' || e.target === 'update_row') && typeof e.config.table === 'string' && e.config.table.trim() !== '') keys.add(e.config.table.trim());
    }
    const out = new Map<string, ColumnDTO[]>();
    for (const key of keys) {
      try {
        out.set(key, [...(await loadTableByKey(this.catalog, tx, ws, key)).columnsByKey.values()].filter((c) => c.deletedAt === null));
      } catch (err) {
        if (!(err instanceof PlatformError && err.code === 'not_found')) throw err;
      }
    }
    return out;
  }

  /**
   * (Task 12b) The tables the graph's in-commit effects name and, for every table a `fire_transition` reaches, the workflows
   * bound to it with the transitions of their CURRENT published version; followed recursively (the fired transitions' own
   * effects), each table once.
   */
  async #effectsEnv(tx: Tx, ws: string, g: GraphSnapshot, bound: Awaited<ReturnType<TableCatalog['load']>> | null): Promise<EffectsEnv> {
    const env: EffectsEnv = { tables: new Map(), bound: new Map() };
    const own = [...g.transitions.flatMap((t) => t.commitEffects ?? []), ...((g.binding ? g.binding.startEffects : g.version.startEffects) ?? [])];
    if (own.some(isLedgerPost)) env.ledger = await this.#ledgerEnv(tx, ws, literalAccountKeys(own));
    const addTable = (meta: Awaited<ReturnType<TableCatalog['load']>>): void => {
      const t: EffectTable = { id: meta.table.id, key: meta.table.key, archived: meta.table.archivedAt !== null, columns: meta.table.columns };
      env.tables.set(t.id, t);
    };
    if (bound) addTable(bound);
    env.transformOutputs = await this.#transformOutputs(tx, ws, g);
    let frontier = effectTableIds([...g.transitions, { commitEffects: (g.binding ? g.binding.startEffects : g.version.startEffects) ?? [] }]);
    const seenBound = new Set<string>();
    for (let hop = 0; frontier.length > 0 && hop < 16; hop++) {
      const next: string[] = [];
      for (const id of frontier) {
        if (!env.tables.has(id)) {
          try {
            addTable(await this.catalog.load(tx, id, { workspaceId: ws }));
          } catch (err) {
            if (!(err instanceof PlatformError && err.code === 'not_found')) throw err;
            continue;
          }
        }
        if (seenBound.has(id)) continue;
        seenBound.add(id);
        const workflows = await this.#boundWorkflows(tx, ws, id);
        env.bound.set(id, workflows);
        for (const wf of workflows) for (const tid of workflowEffectTableIds(wf)) if (!seenBound.has(tid)) next.push(tid);
      }
      frontier = [...new Set(next)];
    }
    return env;
  }

  /**
   * Transition key → function transform key → the output schema of the function version the transform runs: the pinned version,
   * else the function's current published one (as the transforms stage resolves it). Two batched queries, none per transform.
   */
  async #transformOutputs(tx: Tx, ws: string, g: GraphSnapshot): Promise<NonNullable<EffectsEnv['transformOutputs']>> {
    const refs: { tk: string; key: string; functionId: string; versionId: string | null }[] = [];
    for (const t of g.transitions) {
      if (!(t.commitEffects ?? []).some((e) => e.kind === 'for_each')) continue;
      for (const x of t.transforms ?? []) if ('function' in x) refs.push({ tk: t.key, key: x.key, functionId: x.function.functionId, versionId: x.function.versionId });
    }
    const out: NonNullable<EffectsEnv['transformOutputs']> = {};
    if (refs.length === 0) return out;
    const unpinned = [...new Set(refs.filter((r) => r.versionId === null).map((r) => r.functionId))];
    const published = new Map<string, string | null>();
    if (unpinned.length > 0) {
      const fns = await tx.selectFrom('functions').select(['id', 'published_version_id']).where('workspace_id', '=', ws).where('id', 'in', unpinned).execute();
      for (const f of fns) published.set(f.id, f.published_version_id);
    }
    const ids = [...new Set(refs.map((r) => r.versionId ?? published.get(r.functionId) ?? null).filter((v): v is string => v !== null))];
    if (ids.length === 0) return out;
    const versions = await tx.selectFrom('function_versions').select(['id', 'output_schema']).where('workspace_id', '=', ws).where('id', 'in', ids).execute();
    const byId = new Map(versions.map((v) => [v.id, v.output_schema as TypeSchema | null]));
    for (const r of refs) {
      const schema = byId.get(r.versionId ?? published.get(r.functionId) ?? '');
      if (schema) (out[r.tk] ??= {})[r.key] = schema;
    }
    return out;
  }

  /** The workspace's ledger buckets and the literal account keys that exist, for the literal parts of a `ledger_post` effect. */
  async #ledgerEnv(tx: Tx, ws: string, accountKeys: string[]): Promise<LedgerEnv> {
    const buckets = await sql<{ key: string; currency: string; archived: boolean }>`
      select key, currency, archived_at is not null as archived from public.ledger_buckets where workspace_id = ${ws}::uuid`.execute(tx);
    const accounts = accountKeys.length === 0 ? { rows: [] as { key: string }[] } : await sql<{ key: string }>`select key from public.ledger_accounts where workspace_id = ${ws}::uuid and key = any(${accountKeys}::text[])`.execute(tx);
    return { buckets: new Map(buckets.rows.map((b) => [b.key, { currency: b.currency, archived: b.archived }])), accounts: new Set(accounts.rows.map((a) => a.key)) };
  }

  /** The unarchived workflows bound to a table that have a published version, with that version's transitions. */
  async #boundWorkflows(tx: Tx, ws: string, tableId: string): Promise<EffectWorkflow[]> {
    const rows = await sql<{ workflow_id: string; key: string; version_id: string; start_policy: string; start_effects: unknown }>`
      select w.id as workflow_id, w.key, w.published_version_id as version_id, tw.start_policy, tw.start_effects
      from public.table_workflows tw
      join public.workflows w on w.workspace_id = tw.workspace_id and w.id = tw.workflow_id
      where tw.workspace_id = ${ws}::uuid and tw.table_id = ${tableId}::uuid and w.archived_at is null and w.published_version_id is not null
      order by w.key`.execute(tx);
    const out: EffectWorkflow[] = [];
    for (const r of rows.rows) {
      const ts = await tx
        .selectFrom('transitions')
        .select(['key', 'system_only', 'form_id', 'pre_calls', 'transforms', 'commit_effects', 'input_schema'])
        .where('workspace_id', '=', ws)
        .where('version_id', '=', r.version_id)
        .execute();
      const transitions: EffectTransition[] = ts.map((t) => ({
        key: t.key,
        systemOnly: t.system_only,
        hasForm: t.form_id !== null,
        hasPreCalls: Array.isArray(t.pre_calls) && t.pre_calls.length > 0,
        hasTransforms: Array.isArray(t.transforms) && t.transforms.length > 0,
        commitEffects: (Array.isArray(t.commit_effects) ? t.commit_effects : []) as unknown as EffectTransition['commitEffects'],
        inputSchema: (t.input_schema ?? null) as TypeSchema | null,
      }));
      out.push({
        workflowId: r.workflow_id,
        workflowKey: r.key,
        transitions,
        onCreate: r.start_policy === 'on_create',
        startEffects: (Array.isArray(r.start_effects) ? r.start_effects : []) as unknown as CommitEffect[],
      });
    }
    return out;
  }

  /** State keys of the workflow's published version (null when it has none). */
  async #publishedStateKeys(tx: Tx, ws: string, publishedVersionId: string | null): Promise<string[] | null> {
    if (!publishedVersionId) return null;
    return (await tx.selectFrom('states').select('key').where('workspace_id', '=', ws).where('version_id', '=', publishedVersionId).execute()).map((s) => s.key);
  }

  /** State keys the bound status column holds in rows although this graph has no such state → number of rows. */
  async #heldStateKeys(tx: Tx, g: GraphSnapshot, meta: Awaited<ReturnType<TableCatalog['load']>> | null): Promise<Map<string, number>> {
    const held = new Map<string, number>();
    if (!g.binding || !meta) return held;
    const column = [...meta.columnsByKey.values()].find((c) => c.id === g.binding?.statusColumnId);
    if (!column) return held;
    const keys = g.states.map((s) => s.key);
    const col = sql.id(column.physicalName);
    const { rel, guard } = tableRef(meta);
    const rows = await withRole(tx, 'wb_app', async () =>
      (
        await sql<{ k: string; n: number }>`
          select ${col} as k, count(*)::int as n from ${rel}
          where ${guard} and ${col} is not null and ${col} <> all (${keys}::text[])
          group by 1`.execute(tx)
      ).rows,
    );
    for (const r of rows) held.set(r.k, r.n);
    return held;
  }

  /** `FunctionsService.checkRef` for every function ref of the graph (checks, transforms, emitter transforms, start checks). */
  async #functionProblems(tx: Tx, ctx: TenantContext, g: GraphSnapshot, pins?: PublishPins): Promise<Problem[]> {
    const out: Problem[] = [];
    const runVariablesSchema = g.version.runVariablesSchema ?? undefined;
    const use = async (ref: FunctionRef, context: 'check' | 'transform' | 'post_action', where: string, extra: { formSchema?: TypeSchema; callsSchema?: Record<string, TypeSchema> } = {}) => {
      const pinned = pins?.functions?.get(ref.functionId);
      if (pinned !== undefined) ref = { ...ref, versionId: pinned };
      out.push(...(await this.functions.checkRef(tx, ref, { context, where, bindingsSource: { runVariablesSchema, ...extra }, workspaceId: ctx.workspaceId })));
    };
    for (const c of g.version.startChecks ?? []) if (c.function) await use(c.function, 'check', `startChecks.${c.key}`);
    for (const c of g.binding?.startChecks ?? []) if (c.function) await use(c.function, 'check', `binding.startChecks.${c.key}`);
    for (const t of g.transitions) {
      const at = `transitions.${t.key}`;
      const extra = {
        ...(t.inputSchema ? { formSchema: t.inputSchema } : {}),
        callsSchema: Object.fromEntries(t.preCalls.map((p) => [p.key, { type: 'object', 'x-wb-type': 'object' } as TypeSchema])),
      };
      for (const c of t.checks) if (c.function) await use(c.function, 'check', `${at}.checks.${c.key}`, extra);
      for (const x of t.transforms) if ('function' in x) await use(x.function, 'transform', `${at}.transforms.${x.key}`, extra);
    }
    for (const e of g.emitters) if (e.transform) await use(e.transform, 'post_action', `emitters.${e.id}.transform`);
    return out;
  }

  /**
   * `form_unpublished` for a start or transition form whose form has no published version, and (bound workflows)
   * `form_table_mismatch` for a form bound to another table than the workflow's: the form root's row is a row of the workflow's
   * table, so validating it against that form could only answer `not_found`.
   */
  async #formProblems(tx: Tx, ws: string, g: GraphSnapshot, pins?: PublishPins): Promise<Problem[]> {
    const uses: { formId: string; path: string }[] = [];
    if (g.version.startFormId) uses.push({ formId: g.version.startFormId, path: 'startFormId' });
    for (const t of g.transitions) if (t.formId) uses.push({ formId: t.formId, path: `transitions.${t.key}.formId` });
    if (uses.length === 0) return [];
    const forms = await tx
      .selectFrom('forms')
      .select(['id', 'key', 'published_version_id', 'archived_at', 'table_id'])
      .where('workspace_id', '=', ws)
      .where('id', 'in', [...new Set(uses.map((u) => u.formId))])
      .execute();
    const byId = new Map(forms.map((f) => [f.id, f]));
    const out: Problem[] = [];
    // Track R Task 58: a form that saves on change edits one stored row; a start or transition form saves on submit.
    const versionOf = (f: { id: string; published_version_id: string | null }): string | null => pins?.forms?.get(f.id) ?? f.published_version_id;
    const publishedIds = forms.map(versionOf).filter((id): id is string => id !== null);
    const changeForms = new Set<string>();
    if (publishedIds.length > 0) {
      const versions = await tx.selectFrom('form_versions').select(['id', 'definition']).where('workspace_id', '=', ws).where('id', 'in', publishedIds).execute();
      for (const v of versions) {
        const settings = (v.definition as { settings?: { save?: unknown } } | null)?.settings;
        if (settings?.save === 'change') changeForms.add(v.id as string);
      }
    }
    for (const u of uses) {
      const f = byId.get(u.formId);
      if (!f) out.push({ level: 'error', code: 'form_unpublished', message: 'The form no longer exists', path: u.path });
      else if (f.archived_at) out.push({ level: 'error', code: 'form_unpublished', message: `Form '${f.key}' is archived`, path: u.path });
      else if (!f.published_version_id) out.push({ level: 'error', code: 'form_unpublished', message: `Form '${f.key}' has no published version`, path: u.path });
      else if (changeForms.has(versionOf(f)!)) {
        out.push({ level: 'error', code: 'form_save_change', message: `Form '${f.key}' saves on change; a start or transition form must save on submit`, path: u.path });
      } else if (g.binding && f.table_id !== null && f.table_id !== g.binding.tableId) {
        out.push({ level: 'error', code: 'form_table_mismatch', message: `Form '${f.key}' is bound to another table than the workflow's table`, path: u.path });
      }
    }
    return out;
  }
}
