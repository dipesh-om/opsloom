// WorkflowAccessService (02-interfaces.md §3 AccessModule; track-k-access-workspace.md Task 12). Start rules,
// per-transition rules and state column locks (spec §5.4, §2.7 assignees, §5.2 suspension). `transitionAccess`,
// `startAccess`, `workflowRights` and `lockedColumns` are also exposed on `AccessService` itself (02 lists them
// there); `AccessService` delegates to this file lazily through `ModuleRef` (see `WORKFLOW_ACCESS` in
// `access.service.ts`) rather than taking it as a constructor dependency, so the DI graph stays one-way: this
// service depends on `AccessService` (needs `effectiveAccess`/`rowMatches` for the row-scope check), never the
// reverse.
//
// `locksFor` below is the one place the `state_column_locks` lookup and "hidden beats read" merge live (no second
// implementation, Task 13): `lockedColumns` wraps it with the `canManage` bypass for the request's own actor;
// `ExplainService` (Task 13) calls it directly with the subject's own `canManage` (from `accessFor`), since a
// view-as subject's synthetic identity must never be run through `AccessService.effectiveAccess`'s request-cached
// path.
import { lockWorkflowAdvisory } from '../../common/workflow-advisory-lock';
import {
  type AccessCheck,
  type AttributeDefinitionDTO,
  type JsonLogic,
  type NamedCheck,
  type Problem,
  ROLE_KEY_RE,
  type StateColumnLock,
  type StateColumnLockInput,
  type StateLocksResult,
  type TableMeta,
  type TransitionAccess,
  type TransitionAccessInput,
  type WorkflowAccess,
  type WorkflowAccessDTO,
  type WorkflowAccessInput,
} from '@wb/types';
import { Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../common/errors';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { type PostCommit, runPostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { tableRef } from '../tables/ddl/physical';
import type { DB } from '../../db/schema.generated';
import { memberAuthOf, PermissionService } from '../workspace/permission.service';
import { assertAccessGrantable, isAdmin, type MemberAuth } from '../workspace/rbac';
import { assertUsedSourcesLive } from '../workspace/attribute-source';
import { AuditService } from '../workspace/audit.service';
import { AccessService } from './access.service';
import { accessCachePostCommit } from './grants.service';
import { loadTableMeta } from './interim/table-catalog';
import { lockOmitSet } from './lock-omit';
import { stateLockReadProblems, type LockReadTransition } from './state-lock-reads';
import { actorWithDerivedLists, assertDerivedPlacement, assertNoRuleCalls, evalScope, HUB_SCOPE_MESSAGE, hubScopeBadOps, scopeActor, scopeRefs, type ScopeRoot } from './scope';
import { locksFor } from './locks-for';
import { actorRules, decideTransition, rowWithCreator, type DecisionFact, type DecisionInput, type Facts } from './transition-decision';
import { editsScopedColumn, loadAssigned, loadLastFourEyes } from './transition-facts';

/** D's run-side view of a run (02 §3 AccessModule Task 12; defined once here, consumed by D). */
export interface RunRef {
  id: string;
  workflowId: string;
  statusColumnId: string | null;
  tableId: string | null;
  rowId: string | null;
  /**
   * Who started the run (`workflow_runs.started_by`), null for a run nobody started (a signal, a timer, a webhook).
   * Required so that a caller cannot forget it: it is `run.startedBy` in a transition condition.
   */
  startedBy: string | null;
}

/** The parts of a transition `transitionAccess` needs (02 §3; defined once here, consumed by D). */
export type TransitionRef = Pick<TransitionAccess, 'allowedRoles' | 'condition' | 'hubScope' | 'requireAssignee' | 'fourEyes'> & { key: string };

interface WorkflowAccessRow {
  workflowId: string;
  roleKey: string;
  canStart: boolean;
  startCondition: unknown;
  canViewRuns: boolean;
  canDesign: boolean;
  canPublish: boolean;
}

const mapWorkflowGrant = (r: WorkflowAccessRow): WorkflowAccess => ({
  workflowId: r.workflowId,
  roleKey: r.roleKey,
  canStart: r.canStart,
  startCondition: (r.startCondition as JsonLogic | null) ?? null,
  canViewRuns: r.canViewRuns,
  canDesign: r.canDesign,
  canPublish: r.canPublish,
});

export { rowWithCreator } from './transition-decision';

export { locksFor, type StateLock } from './locks-for';

@Injectable()
export class WorkflowAccessService {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
    private readonly permissions: PermissionService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------ AccessService's four methods (02 §3)

  /**
   * Checks in the spec's order (§5.4) and returns the first failure: (1) table `edit` on the row — `not_found` when
   * not viewable, `row_scope` otherwise (granted-but-out-of-scope and not-granted-at-all both answer `row_scope`:
   * the spec's check list names only these two codes for this step); step 1 is skipped only for a standalone
   * workflow (`run.tableId` and `run.rowId` both absent) — a run naming only one of the two is a malformed
   * reference, fail-safe `not_found`, never a silent skip; (2) `allowed_roles ∩` effective roles →
   * `transition_role`; (3) `condition` over `{row, run, input: {}, actor}` → `transition_condition`; (4)
   * `require_assignee`: an **active** member in `row_assignees` for `(table_id, row_id, run.statusColumnId, actor)` →
   * `not_assignee`; (5) `four_eyes.notActorOf` → `four_eyes`. Owner bypasses (2)–(3) only: (1), (4) and (5) still
   * apply. Never writes.
   *
   * **Decision (Task 12, report to the human):** non-user actors (`workflow`/`inflow`/`system` — engine internals;
   * spec §2.8.2) have no role or assignee identity to check against, so they bypass every business-access check here
   * (1)–(5), not just the role/condition pair owner bypasses. State column locks (a write-time concern, checked by
   * `RowWriter`) still apply regardless — `skipAccess: 'engine_mapped'` is the only way past those.
   */
  async transitionAccess(ctx: TenantContext, run: RunRef, transition: TransitionRef, row: Record<string, unknown> | null): Promise<AccessCheck> {
    const actor = ctx.actor;
    if (actor.kind !== 'user') return { ok: true };
    const owner = actor.roles.includes('owner');

    const input: DecisionInput = { actor, admin: this.#isAdmin(ctx), run, transition, row };
    return this.db.withTenant(ctx, async (tx) => {
      // The rule itself is `decideTransition` (shared with the batched check behind My tasks and Recent runs); this loads, one fact at a time and
      // only when the decision reaches the check that needs it, what that one run needs.
      const facts: Facts = {};
      for (;;) {
        const step = decideTransition(input, facts);
        if ('done' in step) return step.done;
        await this.#loadFact(ctx, tx, input, step.need, facts);
      }
    });
  }

  #isAdmin(ctx: TenantContext): boolean {
    const auth = memberAuthOf(ctx);
    return !!auth && isAdmin(auth);
  }

  async #loadFact(ctx: TenantContext, tx: Transaction<DB>, i: DecisionInput, need: DecisionFact, facts: Facts): Promise<void> {
    const { run, transition, actor } = i;
    switch (need) {
      case 'row': {
        const access = await this.access.effectiveAccess(ctx, run.tableId as string);
        const table = await loadTableMeta(tx, run.tableId as string);
        const viewable = access.actions.includes('view') && (await this.access.rowMatches(tx, access, table, run.rowId as string, 'view'));
        if (!viewable) {
          facts.row = { viewable: false, editable: false, createdBy: null };
          return;
        }
        const editable = await this.access.rowMatches(tx, access, table, run.rowId as string, 'edit');
        if (!editable) {
          facts.row = { viewable: true, editable: false, createdBy: null };
          return;
        }
        const { rel, guard } = tableRef(table);
        const stored = await sql<{ createdBy: string | null }>`select "r"."created_by" as "createdBy" from ${rel} as "r" where ${guard} and "r"."id" = ${run.rowId}::uuid`.execute(tx);
        facts.row = { viewable: true, editable: true, createdBy: stored.rows[0]?.createdBy ?? null };
        return;
      }
      case 'actor':
        facts.actor = await actorWithDerivedLists(tx, ctx.workspaceId, actor, actorRules(i));
        return;
      case 'hubEdit':
        facts.hubEdit = await editsScopedColumn(tx, ctx.workspaceId, await this.access.effectiveAccess(ctx, run.tableId as string), () => loadTableMeta(tx, run.tableId as string), transition.hubScope, i.row);
        return;
      case 'assigned':
        facts.assigned = await loadAssigned(tx, ctx.workspaceId, run, actor.userId as string);
        return;
      case 'fourEyes':
        facts.lastFourEyes = await loadLastFourEyes(tx, ctx.workspaceId, run.id, (transition.fourEyes as { notActorOf: string }).notActorOf);
        return;
    }
  }

  /**
   * Owner/admin, or any role with `can_start` whose `start_condition` passes over `{row, input, actor}` → ok, else
   * `cannot_start`. Non-user actors bypass entirely (same decision as `transitionAccess`; starting a run for an
   * engine-internal actor isn't a business-access decision).
   */
  async startAccess(ctx: TenantContext, workflowId: string, row: Record<string, unknown> | null, input: Record<string, unknown>, rowCreatedBy: string | null = null): Promise<AccessCheck> {
    const actor = ctx.actor;
    if (actor.kind !== 'user') return { ok: true };
    const auth = memberAuthOf(ctx);
    if (auth && isAdmin(auth)) return { ok: true };

    return this.db.withTenant(ctx, async (tx) => {
      const rows = await sql<{ canStart: boolean; startCondition: unknown }>`
        select can_start as "canStart", start_condition as "startCondition" from public.workflow_access
        where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid
          and role_key = any(${actor.roles}::text[]) and can_start = true`.execute(tx);
      const withLists = await actorWithDerivedLists(tx, ctx.workspaceId, actor, rows.rows.map((r) => r.startCondition as JsonLogic | null));
      const root = { row: rowWithCreator(row, null, rowCreatedBy), input, actor: scopeActor(withLists) };
      for (const r of rows.rows) {
        if (evalScope((r.startCondition as JsonLogic) ?? null, root)) return { ok: true };
      }
      return { ok: false, code: 'cannot_start', message: 'You cannot start this workflow.' };
    });
  }

  /** Workspace permission (`design_workflows`/`publish_workflows`/`monitor_runs`) OR the per-workflow right of any effective role; owner/admin hold every right. */
  async workflowRights(ctx: TenantContext, workflowId: string): Promise<{ canStart: boolean; canViewRuns: boolean; canDesign: boolean; canPublish: boolean }> {
    const actor = ctx.actor;
    if (actor.kind !== 'user') return { canStart: false, canViewRuns: false, canDesign: false, canPublish: false };
    // (Track X) a break-glass reader never starts, designs or publishes; runs are visible only once the owner approved the hidden columns
    if (actor.breakGlass) return { canStart: false, canViewRuns: actor.breakGlass.includeHidden, canDesign: false, canPublish: false };

    return this.db.withTenant(ctx, async (tx) => {
      const auth = memberAuthOf(ctx);
      const admin = auth ? isAdmin(auth) : false;
      const perms = auth ? await this.permissions.permissionsIn(tx, ctx) : [];
      const grants = actor.roles.length
        ? (
            await sql<{ canStart: boolean; canViewRuns: boolean; canDesign: boolean; canPublish: boolean }>`
              select can_start as "canStart", can_view_runs as "canViewRuns", can_design as "canDesign", can_publish as "canPublish"
              from public.workflow_access
              where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid and role_key = any(${actor.roles}::text[])`.execute(tx)
          ).rows
        : [];
      const any = (pick: (g: (typeof grants)[number]) => boolean) => grants.some(pick);
      return {
        canStart: admin || any((g) => g.canStart),
        canViewRuns: admin || perms.includes('monitor_runs') || any((g) => g.canViewRuns),
        canDesign: admin || perms.includes('design_workflows') || any((g) => g.canDesign),
        canPublish: admin || perms.includes('publish_workflows') || any((g) => g.canPublish),
      };
    });
  }

  /** Locks of every bound workflow whose status column is in the locked state; `{}` when the caller can manage the table. */
  async lockedColumns(ctx: TenantContext, table: TableMeta, row: { statuses: Record<string, string | null> }): Promise<Record<string, 'read' | 'hidden'>> {
    const access = await this.access.effectiveAccess(ctx, table.table.id);
    if (access.canManage) return {};
    if (ctx.actor.breakGlass?.includeHidden) return {}; // (Track X) the owner approved the hidden columns: state locks do not hide them either

    return this.db.withTenant(ctx, async (tx) => {
      const locks = await locksFor(tx, ctx.workspaceId, table, row.statuses);
      const out: Record<string, 'read' | 'hidden'> = {};
      for (const [key, lock] of Object.entries(locks)) out[key] = lock.level;
      return out;
    });
  }

  // ------------------------------------------------------------ endpoints (workflow-access.controller.ts)

  /** `GET /v1/workflows/:id/access` → grants and state locks. */
  async getWorkflowAccess(ctx: TenantContext, workflowId: string): Promise<WorkflowAccessDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const [grants, stateLocks] = await Promise.all([this.workflowGrantRows(tx, ctx.workspaceId, workflowId), this.stateLockRows(tx, ctx.workspaceId, workflowId)]);
      return { grants, stateLocks };
    });
  }

  /**
   * `PUT /v1/workflows/:id/access/:roleKey`: role must exist (`unknown_role`), `startCondition`'s
   * `actor.attributes.<k>` refs must be defined attributes (`unknown_attribute`, via `scopeRefs` — `startCondition`
   * reaches over `{row, input, actor}`, outside `compileScope`'s row/actor-only vocabulary, so it is checked by ref
   * rather than compiled), then rule 7 (`assertAccessGrantable`).
   */
  async putWorkflowGrant(ctx: TenantContext, workflowId: string, roleKey: string, input: WorkflowAccessInput): Promise<WorkflowAccess> {
    this.assertRoleKeyShape(roleKey);
    const { grant, post } = await this.db.withTenant(ctx, (tx) => this.putWorkflowGrantInTx(tx, ctx, workflowId, roleKey, input));
    await runPostCommit(post);
    return grant;
  }

  /**
   * Transaction-composable `putWorkflowGrant`: NO permission check (the route checks `manage_access`; a caller of this helper must have
   * checked it). A non-user actor is refused with `forbidden`: `callerAuth` needs the caller's membership (`memberAuthOf`). Config apply passes rule 7 as a real admin user (a key acts as its creator); there is no exemption. Rule 7 and every validation still run. Lock order: the workflow's draft version rows (`for share`, in
   * id order), then the workflow row (`for no key update`) FIRST, before the grant is read (the order `publish` takes them in); a caller composing several workflows takes them in workflow-id order. Returns the access-cache
   * invalidation as post-commit work.
   */
  async putWorkflowGrantInTx(tx: Transaction<DB>, ctx: TenantContext, workflowId: string, roleKey: string, input: WorkflowAccessInput): Promise<{ grant: WorkflowAccess; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    this.assertRoleKeyShape(roleKey);
    assertNoRuleCalls(input.startCondition);
    await this.lockWorkflow(tx, ctx.workspaceId, workflowId);
    const caller = this.callerAuth(ctx);
    await this.assertRoleExists(tx, ctx.workspaceId, roleKey);
    await this.assertAttributeRefsKnown(tx, ctx.workspaceId, input.startCondition);
    assertAccessGrantable(caller, roleKey);

    const before = await this.workflowGrantRow(tx, ctx.workspaceId, workflowId, roleKey);
    const rows = await sql<WorkflowAccessRow>`
      insert into public.workflow_access (workspace_id, workflow_id, role_key, can_start, start_condition, can_view_runs, can_design, can_publish)
      values (${ctx.workspaceId}::uuid, ${workflowId}::uuid, ${roleKey}, ${input.canStart},
        ${input.startCondition == null ? null : JSON.stringify(input.startCondition)}::jsonb, ${input.canViewRuns}, ${input.canDesign}, ${input.canPublish})
      on conflict (workspace_id, workflow_id, role_key) do update set
        can_start = excluded.can_start, start_condition = excluded.start_condition,
        can_view_runs = excluded.can_view_runs, can_design = excluded.can_design, can_publish = excluded.can_publish
      returning workflow_id as "workflowId", role_key as "roleKey", can_start as "canStart", start_condition as "startCondition",
        can_view_runs as "canViewRuns", can_design as "canDesign", can_publish as "canPublish"`.execute(tx);
    const after = mapWorkflowGrant(rows.rows[0]);

    await this.audit.write(tx, ctx, { action: 'access.workflow', targetType: 'workflow_access', targetId: workflowId, data: { roleKey, before, after } });
    return { grant: after, post: [accessCachePostCommit()] };
  }

  /**
   * Remove one role's workflow grant (config apply; there is no route for it): NO permission check (a caller must have checked `manage_access`), the tenant wall, a non-user actor refused with `forbidden`, the same
   * lock order and rule 7 (`assertAccessGrantable`: a caller can only take away what they may grant) as `putWorkflowGrantInTx`. A grant that is not there is `not_found` (the caller decides). The audit entry names the role and the
   * grant flags it held. Returns the access-cache invalidation as post-commit work.
   */
  async deleteWorkflowGrantInTx(tx: Transaction<DB>, ctx: TenantContext, workflowId: string, roleKey: string): Promise<{ post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    this.assertRoleKeyShape(roleKey);
    await this.lockWorkflow(tx, ctx.workspaceId, workflowId);
    const caller = this.callerAuth(ctx);
    assertAccessGrantable(caller, roleKey);
    const before = await this.workflowGrantRow(tx, ctx.workspaceId, workflowId, roleKey);
    if (!before) throw notFound();
    await sql`delete from public.workflow_access where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid and role_key = ${roleKey}`.execute(tx);
    await this.audit.write(tx, ctx, { action: 'access.workflow', targetType: 'workflow_access', targetId: workflowId, data: { roleKey, before, after: null } });
    return { post: [accessCachePostCommit()] };
  }

  /**
   * `PUT /v1/transitions/:id/access`: draft versions only (`workflow_locked` otherwise); every role key in
   * `allowedRoles`/`escalationRoles` must exist (`unknown_role`); `condition`'s `actor.attributes.<k>` refs must be
   * known (`unknown_attribute`). Rule 7 ("workflow access" per its wording) applies per role key **added or
   * removed** from `allowedRoles` **or** `escalationRoles` (Task 12 decision, report to the human, conservative
   * fix): a non-admin who already holds a role doesn't need re-approval just because it stays listed, but adding or
   * dropping a role they hold — whether it can act on the transition directly or only gets escalated to it — is
   * still a change to who can act through it.
   */
  async putTransitionAccess(ctx: TenantContext, transitionId: string, input: TransitionAccessInput): Promise<TransitionAccess> {
    const { access, post } = await this.db.withTenant(ctx, (tx) => this.putTransitionAccessInTx(tx, ctx, transitionId, input));
    await runPostCommit(post);
    return access;
  }

  /**
   * Transaction-composable `putTransitionAccess`: NO permission check (the route checks `manage_access`); A non-user actor is refused with `forbidden` (see `putTableGrantInTx`). Rule 7 and every validation still
   * run. Lock order (the order `publish` takes the first two in): workflow-version row (`for share`, as every draft edit takes it) → workflow row
   * (`for no key update`) → the transition row (`for no key update`), all BEFORE the transition and the version status are read; the version and workflow
   * are found through the immutable ids of the transition. Returns the access-cache invalidation as post-commit work.
   */
  async putTransitionAccessInTx(tx: Transaction<DB>, ctx: TenantContext, transitionId: string, input: TransitionAccessInput): Promise<{ access: TransitionAccess; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    // parents first, in the global order (version → workflow → transition): the version row (`for share`, as every draft edit takes it, so a publish in
    // flight is waited out), then the workflow row (`for no key update`, so it composes with the workflow helpers in either call order), then the transition read.
    // A publish takes the version row and then the workflow row, so a version-first helper never inverts with it.
    const owner = await sql<{ workflowId: string; versionId: string }>`
      select wv.workflow_id as "workflowId", wv.id as "versionId" from public.transitions t
      join public.workflow_versions wv on wv.workspace_id = t.workspace_id and wv.id = t.version_id
      where t.workspace_id = ${ctx.workspaceId}::uuid and t.id = ${transitionId}::uuid`.execute(tx); // reads only immutable ids
    if (owner.rows[0]) {
      await lockWorkflowAdvisory(tx, [owner.rows[0].workflowId]); // the workflow's advisory lock first, before any of its rows (LIM-UNPUBLISH §6.1)
      await sql`select 1 from public.workflow_versions where workspace_id = ${ctx.workspaceId}::uuid and id = ${owner.rows[0].versionId}::uuid for share`.execute(tx);
      await sql`select 1 from public.workflows where workspace_id = ${ctx.workspaceId}::uuid and id = ${owner.rows[0].workflowId}::uuid for no key update`.execute(tx);
    }
    const caller = this.callerAuth(ctx);
    const rows = await sql<{
      allowedRoles: string[];
      condition: unknown;
      hubScope: unknown;
      requireAssignee: boolean;
      fourEyes: unknown;
      escalateAfterHours: number | null;
      escalationRoles: string[];
      versionStatus: string;
    }>`
      select t.allowed_roles as "allowedRoles", t.condition, t.hub_scope as "hubScope", t.require_assignee as "requireAssignee", t.four_eyes as "fourEyes",
             t.escalate_after_hours as "escalateAfterHours", t.escalation_roles as "escalationRoles", wv.status as "versionStatus"
      from public.transitions t
      join public.workflow_versions wv on wv.workspace_id = t.workspace_id and wv.id = t.version_id
      where t.workspace_id = ${ctx.workspaceId}::uuid and t.id = ${transitionId}::uuid
      for no key update of t`.execute(tx);
    const before = rows.rows[0];
    if (!before) throw new PlatformError('not_found', 'Not found');
    if (before.versionStatus !== 'draft') {
      throw new PlatformError('workflow_locked', 'Only a draft workflow version can have its transition access edited.');
    }

    for (const roleKey of [...input.allowedRoles, ...input.escalationRoles]) await this.assertRoleExists(tx, ctx.workspaceId, roleKey);
    await this.assertAttributeRefsKnown(tx, ctx.workspaceId, input.condition);

    // SP-CB-06: absent keeps the hub scope. Setting one on a transition that has none is a tightening and rides on `manage_access` (the route) and rule 7;
    // changing or clearing one loosens who may act, so it is an admin's, and rule 7 holds for every role that may fire or be escalated to the transition.
    const hubScope = input.hubScope === undefined ? ((before.hubScope as JsonLogic | null) ?? null) : input.hubScope;
    if (input.hubScope !== undefined) {
      assertNoRuleCalls(input.hubScope);
      if (hubScopeBadOps(input.hubScope ?? null).length > 0) throw new PlatformError('invalid_definition', HUB_SCOPE_MESSAGE, { path: 'hubScope' });
      await this.assertAttributeRefsKnown(tx, ctx.workspaceId, input.hubScope);
      if (!isDeepStrictEqual(input.hubScope ?? null, before.hubScope ?? null)) {
        if (before.hubScope != null && !isAdmin(caller)) {
          throw new PlatformError('not_grantable', 'Only an owner or admin can change or clear the hub scope of a transition.');
        }
        for (const roleKey of new Set([...before.allowedRoles, ...before.escalationRoles, ...input.allowedRoles, ...input.escalationRoles])) assertAccessGrantable(caller, roleKey);
      }
    }

    const changedIn = (beforeKeys: readonly string[], afterKeys: readonly string[]): string[] => {
      const beforeSet = new Set(beforeKeys);
      const afterSet = new Set(afterKeys);
      return [...new Set([...beforeSet, ...afterSet])].filter((r) => beforeSet.has(r) !== afterSet.has(r));
    };
    const changedRoles = [...changedIn(before.allowedRoles, input.allowedRoles), ...changedIn(before.escalationRoles, input.escalationRoles)];
    for (const roleKey of new Set(changedRoles)) assertAccessGrantable(caller, roleKey);

    await sql`
      update public.transitions set
        allowed_roles = ${input.allowedRoles}::text[],
        condition = ${input.condition == null ? null : JSON.stringify(input.condition)}::jsonb,
        hub_scope = ${hubScope == null ? null : JSON.stringify(hubScope)}::jsonb,
        require_assignee = ${input.requireAssignee},
        four_eyes = ${input.fourEyes == null ? null : JSON.stringify(input.fourEyes)}::jsonb,
        escalate_after_hours = ${input.escalateAfterHours},
        escalation_roles = ${input.escalationRoles}::text[]
      where workspace_id = ${ctx.workspaceId}::uuid and id = ${transitionId}::uuid`.execute(tx);

    await this.audit.write(tx, ctx, { action: 'access.transition', targetType: 'transition', targetId: transitionId, data: { before, after: { ...input, hubScope } } });
    return { access: { ...input, hubScope }, post: [accessCachePostCommit()] };
  }

  /** `PUT /v1/workflows/:id/state-locks`: replaces the full set; every column must belong to the workflow's bound table (`unknown_column`). */
  async putStateLocks(ctx: TenantContext, workflowId: string, input: StateColumnLockInput[]): Promise<StateLocksResult> {
    const { locks, warnings, post } = await this.db.withTenant(ctx, (tx) => this.putStateLocksInTx(tx, ctx, workflowId, input));
    await runPostCommit(post);
    return { locks, warnings };
  }

  /**
   * Transaction-composable `putStateLocks`: NO permission check (the route checks `manage_access`) and no membership check either, so a system actor is not refused here (unlike the grant and transition helpers). Lock order: the workflow's draft version rows
   * (`for share`, in id order), then the workflow row (`for no key update`, parent) FIRST (the order `publish` takes them in), before the bound table, the columns and the existing locks are read; the lock rows are then replaced
   * as a set. Returns the access-cache invalidation as post-commit work.
   */
  async putStateLocksInTx(tx: Transaction<DB>, ctx: TenantContext, workflowId: string, input: StateColumnLockInput[]): Promise<{ locks: StateColumnLock[]; warnings: Problem[]; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    await this.lockWorkflow(tx, ctx.workspaceId, workflowId);
    const tableId = await this.boundTableId(tx, ctx.workspaceId, workflowId);
    const columnIds = [...new Set(input.map((i) => i.columnId))];
    if (columnIds.length > 0) {
      const known = tableId
        ? new Set(
            (
              await sql<{ id: string }>`
                select id from public.data_columns where workspace_id = ${ctx.workspaceId}::uuid and table_id = ${tableId}::uuid and id = any(${columnIds}::uuid[])`.execute(
                tx,
              )
            ).rows.map((r) => r.id),
          )
        : new Set<string>();
      for (const id of columnIds) {
        if (!known.has(id)) throw new PlatformError('unknown_column', `Column ${id} does not belong to a table this workflow is bound to.`, { columnId: id });
      }
    }

    const before = await this.stateLockRows(tx, ctx.workspaceId, workflowId);
    await sql`delete from public.state_column_locks where workspace_id = ${ctx.workspaceId}::uuid and workflow_id = ${workflowId}::uuid`.execute(tx);
    for (const item of input) {
      await sql`
        insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level)
        values (${ctx.workspaceId}::uuid, ${workflowId}::uuid, ${item.stateKey}, ${item.columnId}::uuid, ${item.level})`.execute(tx);
    }
    const after = await this.stateLockRows(tx, ctx.workspaceId, workflowId);

    await this.audit.write(tx, ctx, { action: 'access.state_lock', targetType: 'state_column_locks', targetId: workflowId, data: { before, after } });
    return { locks: after, warnings: await this.lockReadWarnings(tx, ctx.workspaceId, workflowId, tableId, after), post: [accessCachePostCommit()] };
  }

  /**
   * The `state_lock_hides_read` warnings the locks cause on EVERY workflow bound to the table (D12): a lock of one workflow drops the column for the functions of the
   * others too, because the row can be in any of its states. Per workflow (draft and published versions): a function check or transform that reads the row, without
   * `read_as: workflow`, and the start checks of its binding. The edited workflow's paths are bare, another workflow's carry `workflows.<key>.`. Warns, never refuses:
   * the lock is a deliberate choice and the author fixes the transition.
   */
  private async lockReadWarnings(tx: Transaction<DB>, ws: string, workflowId: string, tableId: string | null, locks: readonly StateColumnLock[]): Promise<Problem[]> {
    if (!tableId) return [];
    const meta = await loadTableMeta(tx, tableId, { workspaceId: ws });
    const ids = meta.table.workflows.map((w) => w.workflowId);
    const keyOf = new Map(meta.table.columns.map((c) => [c.id, c.key]));
    const hidden = await sql<{ workflow_id: string; state_key: string; column_id: string }>`
      select workflow_id, state_key, column_id from public.state_column_locks
      where workspace_id = ${ws}::uuid and level = 'hidden' and workflow_id = any(${ids}::uuid[])`.execute(tx);
    if (hidden.rows.length === 0 && locks.every((l) => l.level !== 'hidden')) return [];
    const byWorkflow = new Map<string, Map<string, Set<string>>>();
    for (const r of hidden.rows) {
      const k = keyOf.get(r.column_id);
      if (!k) continue;
      const states = byWorkflow.get(r.workflow_id) ?? new Map<string, Set<string>>();
      states.set(r.state_key, (states.get(r.state_key) ?? new Set<string>()).add(k));
      byWorkflow.set(r.workflow_id, states);
    }
    const calc = (m: Map<string, Set<string>>) => new Map([...m].map(([state, keys]) => [state, lockOmitSet(meta, keys)]));
    const out: Problem[] = [];
    for (const id of ids) {
      const own = calc(byWorkflow.get(id) ?? new Map());
      const elsewhere = new Map<string, Set<string>>();
      for (const [wf, m] of byWorkflow) {
        if (wf === id) continue;
        for (const [state, keys] of calc(m)) elsewhere.set(state, new Set([...(elsewhere.get(state) ?? []), ...keys]));
      }
      if (own.size === 0 && elsewhere.size === 0) continue;
      const rows = await sql<{ key: string; from_state_key: string | null; read_as: string; checks: unknown; transforms: unknown; wf_key: string }>`
        select t.key, s.key as from_state_key, t.read_as, t.checks, t.transforms, w.key as wf_key
        from public.transitions t
        join public.workflow_versions v on v.workspace_id = t.workspace_id and v.id = t.version_id
        join public.workflows w on w.workspace_id = v.workspace_id and w.id = v.workflow_id and (v.status = 'draft' or v.id = w.published_version_id)
        left join public.states s on s.workspace_id = t.workspace_id and s.id = t.from_state_id
        where t.workspace_id = ${ws}::uuid and w.id = ${id}::uuid
        order by t.key`.execute(tx);
      const transitions: LockReadTransition[] = rows.rows.map((r) => ({ key: r.key, fromStateKey: r.from_state_key, readAs: r.read_as as LockReadTransition['readAs'], checks: r.checks as LockReadTransition['checks'], transforms: r.transforms as LockReadTransition['transforms'] }));
      const binding = (await sql<{ start_checks: unknown }>`select start_checks from public.table_workflows where workspace_id = ${ws}::uuid and table_id = ${tableId}::uuid and workflow_id = ${id}::uuid`.execute(tx)).rows[0];
      const prefix = id === workflowId ? '' : `workflows.${rows.rows[0]?.wf_key ?? id}.`;
      for (const p of stateLockReadProblems(transitions, own, { elsewhere, startChecks: [{ path: 'binding.startChecks', checks: (binding?.start_checks ?? []) as NamedCheck[] }] })) {
        out.push({ ...p, path: `${prefix}${p.path}` });
      }
    }
    const seen = new Set<string>();
    return out.filter((p) => (seen.has(`${p.path}`) ? false : (seen.add(`${p.path}`), true)));
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Parent lock of a workflow's access rows (grants, state locks), taken BEFORE they are read: the draft version rows `for share` in id order, then the
   * `workflows` row `for no key update`: version before workflow, as `publish` (version `for update`, then the workflow row) takes them. A missing workflow
   * locks nothing.
   */
  private async lockWorkflow(tx: Transaction<DB>, ws: string, workflowId: string): Promise<void> {
    await lockWorkflowAdvisory(tx, [workflowId]); // first, before any row of the workflow (LIM-UNPUBLISH §6.1)
    await sql`select 1 from public.workflow_versions where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid and status = 'draft' order by id for share`.execute(tx);
    await sql`select 1 from public.workflows where workspace_id = ${ws}::uuid and id = ${workflowId}::uuid for no key update`.execute(tx);
  }

  private assertRoleKeyShape(roleKey: string): void {
    if (!ROLE_KEY_RE.test(roleKey)) throw new PlatformError('unknown_role', `"${roleKey}" is not a valid role key.`, { key: roleKey });
  }

  private callerAuth(ctx: TenantContext): MemberAuth {
    const m = memberAuthOf(ctx);
    if (!m) throw new PlatformError('forbidden', 'Not allowed');
    return m;
  }

  private async assertRoleExists(tx: Transaction<DB>, ws: string, roleKey: string): Promise<void> {
    const r = await sql`select 1 from public.workspace_roles where workspace_id = ${ws}::uuid and key = ${roleKey}`.execute(tx);
    if (r.rows.length === 0) throw new PlatformError('unknown_role', `There is no role "${roleKey}" in this workspace.`, { key: roleKey });
  }

  private async attributeDefs(tx: Transaction<DB>, ws: string): Promise<AttributeDefinitionDTO[]> {
    const r = await sql<AttributeDefinitionDTO>`
      select key, label, type, options, options_source as source, position from public.workspace_attributes where workspace_id = ${ws}::uuid
      order by position for share`.execute(tx);
    return r.rows;
  }

  /** `unknown_attribute` for any `actor.attributes.<k>` ref in `logic` not defined in the workspace (no type check: not compiled to SQL). */
  private async assertAttributeRefsKnown(tx: Transaction<DB>, ws: string, logic: JsonLogic | null): Promise<void> {
    if (logic == null) return;
    assertNoRuleCalls(logic);
    assertDerivedPlacement(logic);
    const all = scopeRefs(logic);
    const refs = all.actorAttributes;
    if (refs.length === 0) return;
    const defs = await this.attributeDefs(tx, ws);
    const known = new Set(defs.map((a) => a.key));
    for (const key of refs) {
      if (!known.has(key)) throw new PlatformError('unknown_attribute', `actor.attributes.${key} is not a defined attribute`);
    }
    for (const key of [...all.actorReports, ...all.actorTeam]) {
      const def = defs.find((a) => a.key === key);
      if (def && def.type !== 'member') throw new PlatformError('scope_not_compilable', `actor.reports / actor.team.${key}: ${key} is a ${def.type} attribute; derived lists need a member attribute`);
    }
    await assertUsedSourcesLive(tx, ws, defs, refs);
  }

  private async boundTableId(tx: Transaction<DB>, ws: string, workflowId: string): Promise<string | null> {
    const r = await sql<{ tableId: string }>`select table_id as "tableId" from public.table_workflows where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid`.execute(
      tx,
    );
    return r.rows[0]?.tableId ?? null;
  }

  private async workflowGrantRow(tx: Transaction<DB>, ws: string, workflowId: string, roleKey: string): Promise<WorkflowAccess | null> {
    const r = await sql<WorkflowAccessRow>`
      select workflow_id as "workflowId", role_key as "roleKey", can_start as "canStart", start_condition as "startCondition",
        can_view_runs as "canViewRuns", can_design as "canDesign", can_publish as "canPublish"
      from public.workflow_access where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid and role_key = ${roleKey}`.execute(tx);
    return r.rows[0] ? mapWorkflowGrant(r.rows[0]) : null;
  }

  /** SP1-08c: every workflow grant of the workspace. `manage_access` is checked by the route. */
  async allWorkflowGrants(ctx: TenantContext): Promise<WorkflowAccess[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const r = await sql<WorkflowAccessRow>`
        select workflow_id as "workflowId", role_key as "roleKey", can_start as "canStart", start_condition as "startCondition",
          can_view_runs as "canViewRuns", can_design as "canDesign", can_publish as "canPublish"
        from public.workflow_access where workspace_id = ${ctx.workspaceId}::uuid order by workflow_id, role_key`.execute(tx);
      return r.rows.map(mapWorkflowGrant);
    });
  }

  /** The transitions that carry a hub scope in each workflow's published version (key only, never the rule). `manage_access` is checked by the route. */
  async allHubScopes(ctx: TenantContext): Promise<{ workflowId: string; transitionKey: string }[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const r = await sql<{ workflowId: string; transitionKey: string }>`
        select w.id as "workflowId", t.key as "transitionKey"
        from public.transitions t join public.workflows w on w.workspace_id = t.workspace_id and w.published_version_id = t.version_id
        where t.workspace_id = ${ctx.workspaceId}::uuid and t.hub_scope is not null order by w.id, t.key`.execute(tx);
      return r.rows;
    });
  }

  private async workflowGrantRows(tx: Transaction<DB>, ws: string, workflowId: string): Promise<WorkflowAccess[]> {
    const r = await sql<WorkflowAccessRow>`
      select workflow_id as "workflowId", role_key as "roleKey", can_start as "canStart", start_condition as "startCondition",
        can_view_runs as "canViewRuns", can_design as "canDesign", can_publish as "canPublish"
      from public.workflow_access where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid
      order by role_key`.execute(tx);
    return r.rows.map(mapWorkflowGrant);
  }

  private async stateLockRows(tx: Transaction<DB>, ws: string, workflowId: string): Promise<StateColumnLock[]> {
    const r = await sql<StateColumnLock>`
      select workflow_id as "workflowId", state_key as "stateKey", column_id as "columnId", level
      from public.state_column_locks where workspace_id = ${ws}::uuid and workflow_id = ${workflowId}::uuid
      order by state_key, column_id`.execute(tx);
    return r.rows;
  }
}
