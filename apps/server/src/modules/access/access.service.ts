// AccessService (02-interfaces.md §3 AccessModule; track-k-access-workspace.md Task 10). Thin database, thick
// service (D9): `table_access`/`module_access`/`column_access`/`transitions` hold only rows; every RBAC, scope and
// column-level rule lives here. `effectiveAccess` is the one gate D9 asks for: tenant isolation (TenantGuard) →
// RBAC (roles resolved by TenantGuard onto `ctx.actor`) → table access (this file) → workflow access (Task 12).
import { cacheWorkspace, metadataCache, metadataVersion } from '../../db/metadata-cache';
import { actorCacheKey } from '../../common/access/actor-key';
import { randomUUID } from 'node:crypto';
import {
  type AccessCheck,
  type AccessLevel,
  type ColumnAccessLevel,
  type ColumnAccess,
  type ExplainResult,
  type JsonLogic,
  type MyAccessDTO,
  type ResolvedAccess,
  type SqlPredicate,
  type TableAction,
  TableActionEnum,
  type TableMeta,
  type ViewAsSubject,
} from '@wb/types';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { sql, type SqlBool, type Transaction } from 'kysely';
import { tableRef } from '../tables/ddl/physical';
import { predicateSql } from '../../common/access/predicate';
import type { RowAccessPort } from '../../common/access/row-access.port';
import { PlatformError } from '../../common/errors';
import { type Actor, tryGetRequestContext, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { tenantContext } from '../tenant/tenant.guard';
import { loadTableMeta } from './interim/table-catalog';
import type { ExplainService } from './explain.service';
import { calcCapped } from '../../common/access/column-levels';
import { calcCapColumns, columnLevelsWithVia, maskedAnywhere, maskedColumnsOf } from './levels';
import { bindActor, compileScope, actorWithDerivedLists } from './scope';
import type { ViewScopes } from '../../common/access/row-access.port';
import type { RunRef, TransitionRef, WorkflowAccessService } from './workflow-access.service';

const TABLE_ACTIONS: readonly TableAction[] = TableActionEnum.options;

interface RawGrant {
  actions: TableAction[];
  scopes: Partial<Record<TableAction, JsonLogic | null>>;
}

interface RawTransition {
  key: string;
  condition: JsonLogic | null;
  allowedRoles: string[];
}

interface RawAccess {
  table: TableMeta;
  tableGrants: Map<string, RawGrant>;
  moduleGrants: Map<string, RawGrant>;
  columnAccess: ColumnAccess[];
  linkTables: Map<string, TableMeta>;
  transitionsByWorkflow: Map<string, RawTransition[]>;
  /** Task 12: every published, bound workflow's id (candidates for `startable`). */
  boundWorkflowIds: Set<string>;
  /** Task 12: role keys with `can_start = true`, by workflow id (`start_condition` is checked only at start). */
  startableRoles: Map<string, Set<string>>;
}

interface MemberRow {
  status: string;
  role: string;
  role_keys: string[];
  attributes: unknown;
}

/** Renumbers and concatenates already-bound predicates into one `(p1) or (p2) or …`. */
function orPredicates(preds: SqlPredicate[]): SqlPredicate {
  if (preds.length === 1) return preds[0];
  let params: unknown[] = [];
  const parts = preds.map((p) => {
    const offset = params.length;
    params = params.concat(p.params);
    const text = p.sql.replace(/\$(\d+)/g, (_, n: string) => `$${Number(n) + offset}`);
    return `(${text})`;
  });
  return { sql: parts.join(' or '), params };
}

export { toMyAccessDTO } from '../../common/access/my-access';

/**
 * DI token for `WorkflowAccessService` (Task 12), used only by `AccessService`'s lazy `ModuleRef.get`. The two
 * services form a one-way dependency at the constructor level — `WorkflowAccessService` takes `AccessService`
 * directly (it needs `effectiveAccess`/`rowMatches` for the row-scope check) — but 02-interfaces.md §3 also puts
 * `WorkflowAccessService`'s four methods on `AccessService` itself. Rather than inject `WorkflowAccessService` back
 * into `AccessService`'s constructor (which would recreate the cycle `forwardRef` used to paper over), `AccessService`
 * resolves it lazily through `ModuleRef` the first time one of those four methods is called — by then Nest has
 * finished instantiating every provider, so there's nothing circular about it. `access.module.ts` binds this token
 * to the real class with `useExisting`.
 */
export const WORKFLOW_ACCESS = Symbol('WORKFLOW_ACCESS');

/**
 * DI token for `ExplainService` (Task 13), resolved lazily the same way as `WORKFLOW_ACCESS` above: `ExplainService`
 * takes `AccessService` as an ordinary constructor dependency (it needs `accessFor`/`rowMatches`), and 02-interfaces.md
 * §3 puts `explain` on `AccessService` itself, so the cycle is broken the same one-way way — `AccessService` resolves
 * `ExplainService` through `ModuleRef` on first use, never in its constructor.
 */
export const EXPLAIN = Symbol('EXPLAIN');

@Injectable()
export class AccessService implements RowAccessPort {
  private workflowAccessSvc: WorkflowAccessService | undefined;
  private explainSvc: ExplainService | undefined;

  constructor(
    private readonly db: DbService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Resolved once per instance, on first use (never in the constructor — see `WORKFLOW_ACCESS`'s doc comment). */
  private workflowAccess(): WorkflowAccessService {
    this.workflowAccessSvc ??= this.moduleRef.get<WorkflowAccessService>(WORKFLOW_ACCESS, { strict: false });
    return this.workflowAccessSvc;
  }

  /** Resolved once per instance, on first use (never in the constructor — see `EXPLAIN`'s doc comment). */
  private explainService(): ExplainService {
    this.explainSvc ??= this.moduleRef.get<ExplainService>(EXPLAIN, { strict: false });
    return this.explainSvc;
  }

  /**
   * `POST /v1/tables/:id/explain` (Task 13). 02-interfaces.md §3 is frozen at `explain(tableId, rowId, subject)` —
   * no `ctx` parameter. This is the only caller-facing entry point behind `TenantGuard` (the controller's
   * `@TenantFrom`/`@RequirePermission`), so the request's tenant context is read here via `tenantContext()`
   * (`modules/tenant/tenant.guard`) exactly the way every controller does, rather than being threaded through the
   * signature.
   */
  explain(tableId: string, rowId: string | null, subject: ViewAsSubject): Promise<ExplainResult> {
    return this.explainService().explain(tenantContext(), tableId, rowId, subject);
  }

  // ------------------------------------------------------------ Task 12: delegates to WorkflowAccessService
  // (listed here because 02-interfaces.md §3 puts them on `AccessService`).

  transitionAccess(ctx: TenantContext, run: RunRef, transition: TransitionRef, row: Record<string, unknown> | null): Promise<AccessCheck> {
    return this.workflowAccess().transitionAccess(ctx, run, transition, row);
  }

  startAccess(ctx: TenantContext, workflowId: string, row: Record<string, unknown> | null, input: Record<string, unknown>, rowCreatedBy: string | null = null): Promise<AccessCheck> {
    return this.workflowAccess().startAccess(ctx, workflowId, row, input, rowCreatedBy);
  }

  workflowRights(ctx: TenantContext, workflowId: string): Promise<{ canStart: boolean; canViewRuns: boolean; canDesign: boolean; canPublish: boolean }> {
    return this.workflowAccess().workflowRights(ctx, workflowId);
  }

  lockedColumns(ctx: TenantContext, table: TableMeta, row: { statuses: Record<string, string | null> }): Promise<Record<string, 'read' | 'hidden'>> {
    return this.workflowAccess().lockedColumns(ctx, table, row);
  }

  /**
   * Cached per request (`RequestContext.accessCache`, keyed by table, workspace and actor incl. roles and attributes) so a request touching the same table
   * multiple times loads grants once. Outside a request context (jobs, direct service calls in tests) it just
   * computes without caching.
   */
  async effectiveAccess(ctx: TenantContext, tableId: string): Promise<ResolvedAccess> {
    const compute = (): Promise<ResolvedAccess> => this.db.withTenant(ctx, (tx) => this.computeAccess(tx, ctx.actor, tableId));
    const rc = tryGetRequestContext();
    if (!rc) return compute();
    rc.accessCache ??= new Map();
    // Keyed by actor as well as table: one request can resolve access for more than one actor (e.g. a user's row
    // write whose create hook writes as the workflow actor, RowWriter synthesising a ctx per actor).
    // Actor attributes feed row filters (`bindActor`), so they are part of the key (sorted, stable serialization).
    const key = `${tableId}|${actorCacheKey(ctx)}`;
    let pending = rc.accessCache.get(key);
    if (!pending) {
      pending = compute();
      rc.accessCache.set(key, pending);
      // A rejection (e.g. not_found) must not stay cached for the rest of the request.
      // Only if the map still holds THIS promise: a newer entry that replaced it must survive.
      const own = pending;
      own.catch(() => {
        if (rc.accessCache?.get(key) === own) rc.accessCache.delete(key);
      });
    }
    return pending;
  }

  /**
   * `effectiveAccess` inside a transaction the caller already holds (uncached, no connection of its own): for code that runs
   * in a prepare transaction and must not open a second connection. The actor decides the result, as in `effectiveAccess`.
   */
  effectiveAccessIn(tx: Transaction<DB>, actor: Actor, tableId: string): Promise<ResolvedAccess> {
    return this.computeAccess(tx, actor, tableId);
  }

  /**
   * (SP-CB-11) The raw `view` scopes behind `effectiveAccessIn(...).rowPredicate.view`, for a reader of an aggregate that must
   * compile them over other columns. Same grants, same union and same derived lists as `resolve`, so a report reader's scope is
   * exactly a row reader's. Only an ordinary member answers `scoped`; an API key, a break-glass reader or a non-user actor is
   * `unknown` (a caller then keeps refusing it), and a grant without a view scope makes the reader `all`.
   */
  async viewScopesIn(tx: Transaction<DB>, actor: Actor, tableId: string): Promise<ViewScopes> {
    if (actor.kind !== 'user' || actor.breakGlass || actor.roles.includes('owner')) return { kind: 'unknown' };
    const raw = await this.loadGrants(tx, tableId);
    const grants = [...new Set(actor.roles)].map((role) => raw.tableGrants.get(role) ?? raw.moduleGrants.get(role)).filter((g): g is RawGrant => g !== undefined && g.actions.includes('view'));
    if (grants.length === 0) return { kind: 'unknown' };
    if (grants.some((g) => (g.scopes.view ?? null) === null)) return { kind: 'all' };
    return { kind: 'scoped', scopes: grants.map((g) => g.scopes.view as JsonLogic), actor: await this.withDerivedLists(tx, raw, actor) };
  }

  /**
   * (Track R final review H) `effectiveAccessIn` for MANY actors of one table: the raw inputs (table meta, grants, column
   * access, transitions) are loaded ONCE in the caller's transaction and the pure resolve step runs per actor, in order.
   * For code that compares the access of many role sets (the calc level-rise check) and must not reload the catalog per set.
   */
  async effectiveAccessForActorsIn(tx: Transaction<DB>, actors: readonly Actor[], tableId: string): Promise<ResolvedAccess[]> {
    const raw = await this.loadGrants(tx, tableId);
    const out: ResolvedAccess[] = [];
    for (const a of actors) out.push(this.resolve(raw, await this.withDerivedLists(tx, raw, a)));
    return out;
  }

  /**
   * The same computation for another subject (K-2): `{userId}` reads that member's roles/attributes (empty access
   * when suspended or not a member); `{roleKey}` synthesizes `roles: [roleKey]` with `userId: null` (actor-id scopes
   * bind to false, per `bindActor`). Not cached (explain, "view as" and P's recipients call it for arbitrary subjects).
   */
  async accessFor(ws: string, subject: ViewAsSubject, tableId: string): Promise<ResolvedAccess> {
    const requestId = tryGetRequestContext()?.requestId ?? randomUUID();
    return this.db.withWorker(ws, requestId, async (tx) => {
      const raw = await this.loadGrants(tx, tableId);
      const actor: Actor = await this.withDerivedLists(tx, raw, await this.actorFor(tx, ws, subject));
      return this.resolve(raw, actor);
    });
  }

  /**
   * Explain notes: the derived lists a cap cut short for this member on this table (nearest first, then id; depth 10, 1000 ids),
   * so a reader of "why can't they see this row" can tell a truncated team from a wrong one. Empty for a role subject.
   */
  async derivedListNotes(tx: Transaction<DB>, ws: string, subject: ViewAsSubject, tableId: string): Promise<string[]> {
    if ('roleKey' in subject) return [];
    const raw = await this.loadGrants(tx, tableId);
    const actor = await this.withDerivedLists(tx, raw, await this.actorFor(tx, ws, subject));
    return (actor.derived?.truncated ?? []).map((t) => `actor.${t.list}.${t.key} is cut short at its ${t.cap === 'depth' ? 'depth' : 'id'} cap`);
  }

  /** The actor of a workspace member inside the caller's transaction (empty roles when suspended or not a member). For jobs that re-check a stored owner's CURRENT access (reports refresh). */
  actorForUserIn(tx: Transaction<DB>, ws: string, userId: string): Promise<Actor> {
    return this.actorFor(tx, ws, { userId });
  }

  private async actorFor(tx: Transaction<DB>, ws: string, subject: ViewAsSubject): Promise<Actor> {
    if ('roleKey' in subject) return { kind: 'user', userId: null, roles: [subject.roleKey], attributes: {} };
    const rows = await sql<MemberRow>`
      select status, role, role_keys, attributes from public.workspace_members
      where workspace_id = ${ws}::uuid and user_id = ${subject.userId}::uuid`.execute(tx);
    const m = rows.rows[0];
    if (!m || m.status !== 'active') return { kind: 'user', userId: null, roles: [], attributes: {} };
    return { kind: 'user', userId: subject.userId, roles: [m.role, ...m.role_keys], attributes: (m.attributes as Record<string, unknown>) ?? {} };
  }

  private async computeAccess(tx: Transaction<DB>, actor: Actor, tableId: string): Promise<ResolvedAccess> {
    const raw = await this.loadGrants(tx, tableId);
    return this.resolve(raw, await this.withDerivedLists(tx, raw, actor));
  }

  /**
   * The actor with the derived lists (`actor.reports.<k>` / `actor.team.<k>`) the scopes of its roles read, resolved in the
   * caller's transaction; the actor itself when no scope reads one. Per call, so nothing outlives the request.
   */
  private withDerivedLists(tx: Transaction<DB>, raw: RawAccess, actor: Actor): Promise<Actor> {
    const scopes = actor.roles.flatMap((role) => Object.values((raw.tableGrants.get(role) ?? raw.moduleGrants.get(role))?.scopes ?? {}));
    return actorWithDerivedLists(tx, raw.table.table.workspaceId, actor, scopes as JsonLogic[]);
  }

  /**
   * Loads the table's metadata, grants (table then module), column access, one level of link target metas (for
   * `compileScope`) and the table's bound-workflow transitions — one round in the caller's transaction. Named
   * `loadGrants` deliberately: the caching test spies on it by name.
   */
  private async loadGrants(tx: Transaction<DB>, tableId: string): Promise<RawAccess> {
    // Per-process metadata cache (db/metadata-cache.ts): the raw, actor-independent inputs of one table of the
    // transaction's workspace. `resolve(raw, actor)` stays per call, so actors/roles/attributes never share a result.
    const ws = cacheWorkspace(tx);
    const version = await metadataVersion(tx, ws);
    if (ws === null || version === null) return this.#loadGrantsFromDb(tx, tableId);
    const hit = metadataCache.get<RawAccess>(ws, 'access', tableId, version, (r) => r.table.table.id === tableId && r.table.table.workspaceId === ws);
    if (hit) return hit;
    return metadataCache.single(ws, 'access', tableId, version, async () => {
      const raw = await this.#loadGrantsFromDb(tx, tableId);
      if (raw.table.table.workspaceId === ws) metadataCache.put(ws, 'access', tableId, version, raw);
      return raw;
    });
  }

  async #loadGrantsFromDb(tx: Transaction<DB>, tableId: string): Promise<RawAccess> {
    const table = await loadTableMeta(tx, tableId);
    const [tableRows, moduleRows, columnRows, transitionsByWorkflow, startable] = await Promise.all([
      sql<{ roleKey: string; actions: TableAction[]; scopes: unknown }>`
        select role_key as "roleKey", actions, scopes from public.table_access where table_id = ${tableId}::uuid`.execute(tx),
      sql<{ roleKey: string; actions: TableAction[]; scopes: unknown }>`
        select role_key as "roleKey", actions, scopes from public.module_access where module_id = ${table.table.moduleId}::uuid`.execute(tx),
      sql<{ tableId: string; columnId: string; roleKey: string; level: ColumnAccessLevel }>`
        select table_id as "tableId", column_id as "columnId", role_key as "roleKey", level
        from public.column_access where table_id = ${tableId}::uuid`.execute(tx),
      this.loadTransitions(tx, tableId),
      this.loadStartable(tx, tableId),
    ]);

    // One level of link traversal (compileScope's contract): the target TableMeta of every link column.
    const linkTables = new Map<string, TableMeta>();
    for (const col of table.columnsByKey.values()) {
      if (col.type === 'link' && col.linkTableId) linkTables.set(col.key, await loadTableMeta(tx, col.linkTableId));
    }

    const toGrant = (r: { actions: TableAction[]; scopes: unknown }): RawGrant => ({
      actions: r.actions,
      scopes: (r.scopes as Partial<Record<TableAction, JsonLogic | null>>) ?? {},
    });
    return {
      table,
      tableGrants: new Map(tableRows.rows.map((r) => [r.roleKey, toGrant(r)])),
      moduleGrants: new Map(moduleRows.rows.map((r) => [r.roleKey, toGrant(r)])),
      columnAccess: columnRows.rows,
      linkTables,
      transitionsByWorkflow,
      boundWorkflowIds: startable.boundWorkflowIds,
      startableRoles: startable.startableRoles,
    };
  }

  private async loadTransitions(tx: Transaction<DB>, tableId: string): Promise<Map<string, RawTransition[]>> {
    const rows = await sql<{ workflowId: string; key: string; condition: unknown; allowedRoles: string[] }>`
      select tw.workflow_id as "workflowId", t.key, t.condition, t.allowed_roles as "allowedRoles"
      from public.table_workflows tw
      join public.workflows w on w.id = tw.workflow_id and w.workspace_id = tw.workspace_id
      join public.transitions t on t.version_id = w.published_version_id and t.workspace_id = w.workspace_id
      where tw.table_id = ${tableId}::uuid and w.published_version_id is not null`.execute(tx);
    const map = new Map<string, RawTransition[]>();
    for (const r of rows.rows) {
      const list = map.get(r.workflowId) ?? [];
      list.push({ key: r.key, condition: (r.condition as JsonLogic) ?? null, allowedRoles: r.allowedRoles });
      map.set(r.workflowId, list);
    }
    return map;
  }

  /**
   * Task 12: the table's published, bound workflows (candidates for `startable`) and, per workflow, the role keys
   * with `can_start = true` (`start_condition` is checked only at start, not here). A left join so a bound,
   * published workflow with no `workflow_access` rows yet still counts as a candidate (owner/admin can start it).
   */
  private async loadStartable(tx: Transaction<DB>, tableId: string): Promise<{ boundWorkflowIds: Set<string>; startableRoles: Map<string, Set<string>> }> {
    const rows = await sql<{ workflowId: string; roleKey: string | null; canStart: boolean | null }>`
      select tw.workflow_id as "workflowId", wa.role_key as "roleKey", wa.can_start as "canStart"
      from public.table_workflows tw
      join public.workflows w on w.id = tw.workflow_id and w.workspace_id = tw.workspace_id
      left join public.workflow_access wa on wa.workspace_id = tw.workspace_id and wa.workflow_id = tw.workflow_id
      where tw.table_id = ${tableId}::uuid and w.published_version_id is not null`.execute(tx);
    const boundWorkflowIds = new Set<string>();
    const startableRoles = new Map<string, Set<string>>();
    for (const r of rows.rows) {
      boundWorkflowIds.add(r.workflowId);
      if (r.roleKey && r.canStart) {
        const set = startableRoles.get(r.workflowId) ?? new Set<string>();
        set.add(r.roleKey);
        startableRoles.set(r.workflowId, set);
      }
    }
    return { boundWorkflowIds, startableRoles };
  }

  /** Ids of `raw`'s bound workflows `actor` may start: owner/admin get all of them, others need a `can_start` role (Task 12). */
  private computeStartable(raw: RawAccess, actor: Actor): string[] {
    if (actor.kind !== 'user' || actor.roles.includes('owner') || actor.roles.includes('admin')) return [...raw.boundWorkflowIds];
    const roles = new Set(actor.roles);
    const out: string[] = [];
    for (const id of raw.boundWorkflowIds) {
      const canStartRoles = raw.startableRoles.get(id);
      if (canStartRoles && [...canStartRoles].some((r) => roles.has(r))) out.push(id);
    }
    return out;
  }

  /** Pure combination of the loaded grants with `actor` (no I/O): owner / non-user actors / per-role union. */
  private resolve(raw: RawAccess, actor: Actor): ResolvedAccess {
    // an API key has scopes, not roles: it gets the engine's reach but never a column some role sees masked (CE-A3, fail closed)
    if (actor.kind !== 'user') return actor.apiKeyId ? this.apiKeyAccess(raw, actor) : this.fullAccess(raw, actor, false);
    if (actor.breakGlass) return this.breakGlassAccess(raw, actor.breakGlass.includeHidden);
    if (actor.roles.includes('owner')) return this.fullAccess(raw, actor, true);

    const grantByRole = new Map<string, RawGrant>();
    for (const role of actor.roles) {
      const g = raw.tableGrants.get(role) ?? raw.moduleGrants.get(role);
      if (g) grantByRole.set(role, g);
    }

    const actionsSet = new Set<TableAction>();
    for (const g of grantByRole.values()) for (const a of g.actions) actionsSet.add(a);
    const actions = TABLE_ACTIONS.filter((a) => actionsSet.has(a));

    const rowPredicate: Partial<Record<TableAction, SqlPredicate | null>> = {};
    for (const action of actions) {
      const contributing = [...grantByRole.values()].filter((g) => g.actions.includes(action));
      if (contributing.some((g) => (g.scopes[action] ?? null) === null)) {
        rowPredicate[action] = null;
        continue;
      }
      const preds = contributing.map((g) => bindActor(compileScope(g.scopes[action]!, raw.table, raw.linkTables), actor));
      rowPredicate[action] = orPredicates(preds);
    }

    const info = columnLevelsWithVia(
      raw.table,
      [...grantByRole.entries()].map(([roleKey, g]) => ({ roleKey, actions: g.actions })),
      raw.columnAccess,
    );
    const columns = Object.fromEntries(Object.entries(info).map(([k, v]) => [k, v.level]));
    const maskedColumns = maskedColumnsOf(info);

    return {
      tableId: raw.table.table.id,
      actions,
      columns,
      ...(Object.keys(maskedColumns).length > 0 ? { maskedColumns } : {}),
      transitions: this.computeTransitions(raw, actor.roles),
      startable: this.computeStartable(raw, actor),
      canManage: actions.includes('manage'),
      rowPredicate,
    };
  }

  /**
   * (Track X) A break-glass reader: view only, every row, no transitions and nothing startable, `canManage` false. A column is
   * `hidden` when any role hides it (a `column_access` row of level `hidden`), unless the workspace owner approved the grant's
   * hidden-columns request (`includeHidden`), in which case every column reads. No grant, role or scope applies.
   */
  private breakGlassAccess(raw: RawAccess, includeHidden: boolean): ResolvedAccess {
    // `masked` counts as hidden here until break-glass renders masks (CE-A3 A3.1c): fail closed, never raw
    const hiddenIds = new Set(raw.columnAccess.filter((c) => c.level === 'hidden' || c.level === 'masked').map((c) => c.columnId));
    const columns: Record<string, AccessLevel> = {};
    for (const col of raw.table.columnsByKey.values()) {
      if (col.deletedAt) continue;
      columns[col.key] = !includeHidden && hiddenIds.has(col.id) ? 'hidden' : 'read';
    }
    // a calculated column is never more visible than what it reads, as for a role (calcCapped; a masked input never lifts)
    const live = [...raw.table.columnsByKey.values()].filter((c) => !c.deletedAt);
    return {
      tableId: raw.table.table.id,
      actions: ['view'],
      columns: calcCapped(columns, calcCapColumns(raw.table, live), maskedAnywhere(raw.table, raw.columnAccess)),
      transitions: {},
      startable: [],
      canManage: false,
      rowPredicate: { view: null },
    };
  }

  /** CE-A3: `fullAccess` for an API key, with every column some role masks `hidden` (and calcs over it capped). */
  private apiKeyAccess(raw: RawAccess, actor: Actor): ResolvedAccess {
    const full = this.fullAccess(raw, actor, false);
    const masked = maskedAnywhere(raw.table, raw.columnAccess);
    if (masked.size === 0) return full;
    const columns: Record<string, AccessLevel> = { ...full.columns };
    for (const k of masked) if (Object.hasOwn(columns, k)) columns[k] = 'hidden';
    const live = [...raw.table.columnsByKey.values()].filter((c) => !c.deletedAt);
    return { ...full, columns: calcCapped(columns, calcCapColumns(raw.table, live), masked) };
  }

  /** Owner (all 8 actions, canManage true) and non-user actors (`workflow`/`inflow`/`system`, canManage false) alike (spec §2.8.2). */
  private fullAccess(raw: RawAccess, actor: Actor, canManage: boolean): ResolvedAccess {
    const columns: Record<string, AccessLevel> = {};
    for (const col of raw.table.columnsByKey.values()) {
      if (col.deletedAt) continue;
      columns[col.key] = col.type === 'status' || col.isSystem ? 'read' : 'edit';
    }
    const rowPredicate: Partial<Record<TableAction, SqlPredicate | null>> = {};
    for (const a of TABLE_ACTIONS) rowPredicate[a] = null;
    return {
      tableId: raw.table.table.id,
      actions: [...TABLE_ACTIONS],
      columns,
      transitions: this.computeTransitions(raw, actor.roles),
      startable: this.computeStartable(raw, actor),
      canManage,
      rowPredicate,
    };
  }

  private computeTransitions(raw: RawAccess, roles: string[]): Record<string, { key: string; condition: JsonLogic | null }[]> {
    const roleSet = new Set(roles);
    const out: Record<string, { key: string; condition: JsonLogic | null }[]> = {};
    for (const [workflowId, list] of raw.transitionsByWorkflow) {
      out[workflowId] = list.filter((t) => t.allowedRoles.some((r) => roleSet.has(r))).map((t) => ({ key: t.key, condition: t.condition }));
    }
    return out;
  }

  /**
   * `false` also when the row does not exist or the action was never granted. Deliberately does **not** also
   * require the row to be inside `view`'s own scope: this is a pure "does this one action's own scope match"
   * query (used for `edit`/`delete`/… checks once existence is already settled elsewhere), not the
   * existence-hiding rule. `assertRow` is the one place that layers the `view`-scope-implies-existence rule on
   * top, by checking `rowPredicate.view` itself before ever calling this for another action.
   */
  async rowMatches(tx: Transaction<DB>, access: ResolvedAccess, table: TableMeta, rowId: string, action: TableAction): Promise<boolean> {
    if (!access.actions.includes(action)) return false;
    const pred = access.rowPredicate[action] ?? null;
    return this.rowExists(tx, table, rowId, pred);
  }

  private async rowExists(tx: Transaction<DB>, table: TableMeta, rowId: string, pred: SqlPredicate | null = null): Promise<boolean> {
    const whereSql = pred ? predicateSql(pred) : sql<SqlBool>`true`;
    const { rel, guard } = tableRef(table);
    const row = await tx
      .selectFrom(sql`${rel}`.as('r'))
      .select(sql<number>`1`.as('present'))
      .where(guard)
      .where(sql<SqlBool>`"r"."id" = ${rowId}::uuid`)
      .where(whereSql)
      .executeTakeFirst();
    return !!row;
  }

  /**
   * `not_found` when the row doesn't exist, or `view` isn't granted at all, or the row is outside the subject's
   * `view` scope (`rowPredicate.view`) — existence is never leaked to a subject who could not see this particular
   * row even under `view` (01 Global Constraints: "unreadable targets return 404 not_found"). `forbidden` when
   * `action` itself isn't granted. `row_scope` when `action` is granted but this row is outside *that action's own*
   * scope — reported only once we already know the subject can view the row, so `row_scope` never itself reveals
   * a row the subject cannot see.
   */
  async assertRow(tx: Transaction<DB>, ctx: TenantContext, table: TableMeta, rowId: string, action: TableAction): Promise<ResolvedAccess> {
    const access = await this.effectiveAccess(ctx, table.table.id);
    const viewable = access.actions.includes('view') && (await this.rowExists(tx, table, rowId, access.rowPredicate.view ?? null));
    if (!viewable) {
      throw new PlatformError('not_found', 'Not found');
    }
    if (!access.actions.includes(action)) {
      throw new PlatformError('forbidden', `The "${action}" action is not available on this table`, { action });
    }
    if (!(await this.rowMatches(tx, access, table, rowId, action))) {
      throw new PlatformError('row_scope', `This row is outside the "${action}" scope`, { action });
    }
    return access;
  }

  /** `module_access` defaults for a freshly created module (v2 defaults): admin every action, member view + comment. */
  async seedModuleDefaults(tx: Transaction<DB>, ctx: TenantContext, moduleId: string): Promise<void> {
    await tx
      .insertInto('module_access')
      .values([
        { workspace_id: ctx.workspaceId, module_id: moduleId, role_key: 'admin', actions: [...TABLE_ACTIONS] },
        { workspace_id: ctx.workspaceId, module_id: moduleId, role_key: 'member', actions: ['view', 'comment'] },
      ])
      .execute();
  }
}
