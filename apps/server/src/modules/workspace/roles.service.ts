import { Injectable } from '@nestjs/common';
import { PERMISSION_KEYS, type PermissionKey, ROLE_KEY_RE, type RoleDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { notFound, PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { AuditService } from './audit.service';
import { type CallerAuth } from './members.service';
import { stripRoleFromPolicy, type FailurePolicy } from './role-refs';
import { memberAuthOf, PermissionService } from './permission.service';
import { assertRoleScopeUnchanged, callerMemberScope } from './member-scope';
import { assertRolePermissionsGrantable } from './rbac';
import { accessCachePostCommit } from '../access/grants.service';
import { lockWorkspaceRow } from './workspace-lock';

const KNOWN_PERMS: ReadonlySet<string> = new Set(PERMISSION_KEYS);

/**
 * Body accepted for `PUT …/roles/:key`. Deliberately looser than the frozen `UpsertRoleRequestSchema` (which types
 * `permissions` as the `PermissionKey` enum): an unknown permission must be refused by the service as
 * `unknown_permission` (spec §5.2), not rejected as a bad request shape by the zod pipe.
 */
export const UpsertRoleBodySchema = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string().nullable().optional(),
  permissions: z.array(z.string()),
  /** SP-CB-05: the `member` attribute that confines this role's `manage_members` to the holder's team; omitted = keep, null = whole workspace. */
  memberScope: z.string().min(1).max(41).nullable().optional(),
});
export type UpsertRoleBody = z.infer<typeof UpsertRoleBodySchema>;

type GraphRef = { kind: 'escalation' | 'precheck' | 'timer' | 'emitter_failure' | 'notify_to' | 'assignee' | 'assignee_empty'; id: string; where: string; workflow: string; version: number; live: boolean; draft: boolean };

interface RoleRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  permissions: string[];
  isSystem: boolean;
  position: number;
  memberScope: string | null;
}

/** Permission keys, de-duplicated and reordered to the catalog's own order (spec §5.2). */
function dedupeInCatalogOrder(perms: readonly string[]): PermissionKey[] {
  const held = new Set(perms);
  return PERMISSION_KEYS.filter((p) => held.has(p));
}

/**
 * Roles and the permission catalog (spec §5.2, plan Task 7). System roles `owner`/`admin` can't be edited or
 * deleted; `member` keeps its name and description but its permissions are editable. Anti-escalation rule 2:
 * a non-admin can only touch (add, keep or remove) permissions they hold themselves.
 */
@Injectable()
export class RolesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly permissions: PermissionService,
  ) {}

  /**
   * `GET …/roles`: every role of the workspace, by `position`. Role names are structure of the access model, so only
   * `manage_access`, `design_workflows`, or `can_design` on any workflow (through one of the caller's roles) may read
   * them (diagrams spec 6.1); a break-glass session never does. `missing_permission` otherwise.
   */
  async list(ctx: TenantContext): Promise<RoleDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      if (ctx.actor.breakGlass) throw new PlatformError('missing_permission', 'You cannot list roles in this session', { permission: 'manage_access' });
      const held = await this.permissions.permissionsIn(tx, ctx);
      if (!held.includes('manage_access') && !held.includes('design_workflows')) {
        const roles = ctx.actor.roles ?? [];
        const designs =
          roles.length > 0 &&
          (
            await sql<{ ok: boolean }>`
              select exists (
                select 1 from public.workflow_access
                where workspace_id = ${ctx.workspaceId}::uuid and role_key = any(${roles}::text[]) and can_design
              ) as ok`.execute(tx)
          ).rows[0]?.ok;
        if (!designs) throw new PlatformError('missing_permission', 'You need manage_access, design_workflows or design access to a workflow to list roles', { permission: 'manage_access' });
      }
      return this.#all(tx, ctx.workspaceId);
    });
  }

  /**
   * `PUT …/roles/:key`: `invalid_key` (not `ROLE_KEY_RE`), `unknown_permission` (not in the catalog), `system_role`
   * (`owner`/`admin`), else create (position = max + 1) or edit in place. Rule 2 is checked against the union of the
   * role's current permissions and the requested ones, so a non-admin can neither widen nor narrow a permission they
   * don't hold (self-escalation through a role they hold included). Audited `role.upsert {name, permissions, created}`.
   */
  async upsert(ctx: TenantContext, key: string, body: UpsertRoleBody): Promise<RoleDTO> {
    this.#checkUpsert(key, body);
    const { dto, post } = await this.db.withTenant(ctx, (tx) => this.upsertInTx(tx, ctx, key, body));
    await runPostCommit(post);
    return dto;
  }

  /**
   * Transaction-composable `upsert`: inside the caller's transaction, NO permission check (the route checks `manage_access`; a caller of this
   * helper must have checked it). Rule 2 and the `unmask_data` self-grant rule still run against the caller's own membership, so a non-user
   * actor is refused with `forbidden`: config apply runs them as a real admin user (a key acts as its creator), with no exemption.
   * The same errors and audit rows as `upsert`. Lock order: the workspace row (`for no key update`) FIRST, then the role row (`for update`),
   * both before anything is read; a caller composing several roles takes them in key order. No post-commit work: an upsert changes the role's
   * permissions and no access row, and permissions are read from the database (nothing is cached), so `post` is empty and exists for the shared shape.
   */
  async upsertInTx(tx: Transaction<DB>, ctx: TenantContext, key: string, body: UpsertRoleBody): Promise<{ dto: RoleDTO; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    const permissions = this.#checkUpsert(key, body);
    await lockWorkspaceRow(tx, ctx.workspaceId);
    const existing = await this.#lock(tx, ctx.workspaceId, key);
    const caller = await this.#caller(tx, ctx);
    if (existing?.isSystem && key !== 'member') {
      throw new PlatformError('system_role', `"${existing.name}" is a system role and can't be edited.`);
    }

    const touched = dedupeInCatalogOrder([...(existing?.permissions ?? []), ...permissions]);
    assertRolePermissionsGrantable(caller, caller.permissions, touched);

    // CE-A3 §6: nobody (admins included) can add `unmask_data` to a role they hold themselves.
    const newlyUnmask = permissions.includes('unmask_data') && !existing?.permissions.includes('unmask_data');
    if (newlyUnmask && (caller.role === key || caller.roleKeys.includes(key))) {
      throw new PlatformError('self_grant_forbidden', "You can't add the unmask permission to a role you hold.", { key });
    }

    // SP-CB-05: omitted keeps the stored scope while the role still has manage_members; a role without it has no scope
    const hasMm = permissions.includes('manage_members');
    const memberScope = body.memberScope === undefined ? (hasMm ? (existing?.memberScope ?? null) : null) : body.memberScope;
    if (memberScope !== null) {
      // a scope that is unchanged is not re-validated, so a role keeps working (renames etc.) after its attribute was deleted
      const changed = memberScope !== (existing?.memberScope ?? null);
      const isMemberAttr = !changed || (await sql`select 1 from public.workspace_attributes where workspace_id = ${ctx.workspaceId}::uuid and key = ${memberScope} and type = 'member'`.execute(tx)).rows.length > 0;
      if (!hasMm || !isMemberAttr) {
        throw new PlatformError('validation_failed', 'A member scope needs the manage_members permission and the key of a member attribute.', { reason: 'bad_member_scope', memberScope });
      }
    }
    // a scoped caller changes nothing about who may manage members (the role may be held outside their team)
    assertRoleScopeUnchanged(callerMemberScope(caller, await this.#all(tx, ctx.workspaceId)), existing, { permissions, memberScope });

    const name = existing?.isSystem ? existing.name : body.name;
    const description = existing?.isSystem ? (existing.description ?? null) : (body.description ?? null);

    if (existing) {
      await sql`
        update public.workspace_roles
        set name = ${name}, description = ${description}, permissions = ${permissions}::text[], member_scope = ${memberScope}
        where workspace_id = ${ctx.workspaceId}::uuid and key = ${key}`.execute(tx);
    } else {
      const [{ next }] = (
        await sql<{ next: number }>`
          select coalesce(max(position), -1) + 1 as next from public.workspace_roles where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)
      ).rows;
      await sql`
        insert into public.workspace_roles (workspace_id, key, name, description, permissions, is_system, position, member_scope)
        values (${ctx.workspaceId}::uuid, ${key}, ${name}, ${description}, ${permissions}::text[], false, ${next}, ${memberScope})`.execute(tx);
    }

    await this.audit.write(tx, ctx, { action: 'role.upsert', targetType: 'role', targetId: key, data: { name, permissions, created: !existing, ...(memberScope !== (existing?.memberScope ?? null) ? { memberScope } : {}) } });
    if (existing?.permissions.includes('unmask_data') && !permissions.includes('unmask_data')) {
      await this.audit.write(tx, ctx, { action: 'role.unmask_data_revoked', targetType: 'role', targetId: key, data: { roleKey: key } });
    }
    if (newlyUnmask) await this.audit.write(tx, ctx, { action: 'role.unmask_data_granted', targetType: 'role', targetId: key, data: { roleKey: key } });
    return { dto: await this.#row(tx, ctx.workspaceId, key), post: [] };
  }

  /** `invalid_key` and `unknown_permission` (pure checks); returns the permissions de-duplicated in catalog order. */
  #checkUpsert(key: string, body: UpsertRoleBody): PermissionKey[] {
    if (!ROLE_KEY_RE.test(key)) throw new PlatformError('invalid_key', `"${key}" is not a valid role key.`, { key });
    const unknown = [...new Set(body.permissions)].filter((p) => !KNOWN_PERMS.has(p));
    if (unknown.length > 0) throw new PlatformError('unknown_permission', `Unknown permission: ${unknown.join(', ')}.`, { permissions: unknown });
    return dedupeInCatalogOrder(body.permissions);
  }

  /**
   * `DELETE …/roles/:key`: `system_role`, rule 2 on the role's own permissions, `role_in_use` (a published version or
   * a running run can still fire a transition naming this key), else a one-transaction clean-up (spec §5.2): the key
   * is removed from members, pending invitations, `default_role_keys` and every transition's `allowed_roles`
   * (emptied → `{owner,admin}`), and its `table_access`/`module_access`/`column_access`/`workflow_access` rows are
   * deleted. Audited `role.delete {name}`.
   */
  async remove(ctx: TenantContext, key: string): Promise<void> {
    const { post } = await this.db.withTenant(ctx, (tx) => this.removeInTx(tx, ctx, key));
    await runPostCommit(post);
  }

  /**
   * Transaction-composable `remove`: inside the caller's transaction, NO permission check (the route checks `manage_access`; a caller of this
   * helper must have checked it). Rule 2 runs against the caller's own membership, so a non-user actor is
   * refused with `forbidden` (see `upsertInTx`). The same errors and audit rows as `remove`. Locks, in order: the workspace row
   * (`for no key update`), the role row (`for update`), the draft `workflow_versions` (`for share`), all before anything is read. It then
   * deletes the role's `table_access`, `module_access`, `column_access`, `report_access`, `workflow_access` and other rows WITHOUT taking the
   * parent `data_tables` / `modules` / `reports` locks (they are not needed to delete a child row); a caller composing a role removal with the
   * grant or report helpers does the removal first (workspace group first). It was reasoned acyclic against the grant helpers: no table has a foreign key to `workspace_roles` (`table_access.role_key` has none), so a grant write never waits on the role row, and this helper holds no parent lock, so it never waits for a parent that a grant holds. A caller composing several roles takes them in key order. Returns the access-cache invalidation as post-commit
   * work (`accessCachePostCommit()`), because access rows are deleted: the caller runs it after its commit, never on a rollback.
   */
  async removeInTx(tx: Transaction<DB>, ctx: TenantContext, key: string): Promise<{ post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    await lockWorkspaceRow(tx, ctx.workspaceId);
    const role = await this.#lock(tx, ctx.workspaceId, key);
    const caller = await this.#caller(tx, ctx);
    if (!role) throw notFound();
    if (role.isSystem) throw new PlatformError('system_role', `"${role.name}" is a system role and can't be deleted.`);
    assertRolePermissionsGrantable(caller, caller.permissions, dedupeInCatalogOrder(role.permissions));
    // SP-CB-05: a scoped caller may not delete a role that manages members
    assertRoleScopeUnchanged(callerMemberScope(caller, await this.#all(tx, ctx.workspaceId)), role, { permissions: role.permissions.filter((p) => p !== 'manage_members'), memberScope: null });

    // (Q3) a publish takes its version row: share-lock the drafts so none is published (or edited) between the check and the strip
    await sql`select id from public.workflow_versions where workspace_id = ${ctx.workspaceId}::uuid and status = 'draft' order by id for share`.execute(tx);
    const inUse = await sql`
      select 1
      from public.transitions t
      join public.workflow_versions v on v.workspace_id = t.workspace_id and v.id = t.version_id
      where t.workspace_id = ${ctx.workspaceId}::uuid
        and ${key} = any(t.allowed_roles)
        and (
          v.status = 'published'
          or exists (
            select 1 from public.workflow_runs r
            where r.workspace_id = t.workspace_id and r.version_id = v.id and r.status = 'running'
          )
        )
      limit 1`.execute(tx);
    if (inUse.rows.length > 0) throw new PlatformError('role_in_use', `"${role.name}" can still fire a transition; remove it there first.`);

    // (Q3) the other places a version names a role: decide first (a published or running version blocks), write after
    const refs = await this.#graphRefs(tx, ctx.workspaceId, key);
    const live = refs.find((r) => r.live);
    if (live) {
      throw new PlatformError('role_in_use', `"${role.name}" is still named in "${live.workflow}" v${live.version} (${live.where}); remove it there first.`);
    }
    const stripped = await this.#stripGraphRefs(tx, ctx.workspaceId, key, refs);

    await sql`
      update public.workspace_members set role_keys = array_remove(role_keys, ${key})
      where workspace_id = ${ctx.workspaceId}::uuid and ${key} = any(role_keys)`.execute(tx);
    await sql`
      update public.workspace_invitations set role_keys = array_remove(role_keys, ${key})
      where workspace_id = ${ctx.workspaceId}::uuid and accepted_at is null and revoked_at is null and ${key} = any(role_keys)`.execute(tx);
    await sql`update public.workspaces set default_role_keys = array_remove(default_role_keys, ${key}) where id = ${ctx.workspaceId}::uuid`.execute(tx);
    // (SP1-01c) a deleted key leaves the second-factor policy too, so a role recreated under the same key is not covered silently
    const policy = (await sql<{ roles: string[] }>`select array(select jsonb_array_elements_text(settings->'mfaRequiredRoles')) as roles from public.workspaces where id = ${ctx.workspaceId}::uuid and jsonb_typeof(settings->'mfaRequiredRoles') = 'array'`.execute(tx)).rows[0]?.roles;
    if (policy?.includes(key)) {
      const after = policy.filter((k) => k !== key);
      await sql`update public.workspaces set settings = jsonb_set(settings, '{mfaRequiredRoles}', ${JSON.stringify(after)}::jsonb) where id = ${ctx.workspaceId}::uuid`.execute(tx);
      await this.audit.write(tx, ctx, { action: 'workspace.mfa_policy_changed', targetType: 'workspace', targetId: ctx.workspaceId, data: { before: policy, after, reason: 'role_deleted' } });
    }
    await sql`
      update public.transitions t
      set allowed_roles = case when array_remove(allowed_roles, ${key}) = '{}'::text[] then array['owner', 'admin']::text[] else array_remove(allowed_roles, ${key}) end
      where t.workspace_id = ${ctx.workspaceId}::uuid and ${key} = any(t.allowed_roles)
        and exists (select 1 from public.workflow_versions v where v.workspace_id = t.workspace_id and v.id = t.version_id and v.status = 'draft')`.execute(tx);
    await sql`delete from public.table_access where workspace_id = ${ctx.workspaceId}::uuid and role_key = ${key}`.execute(tx);
    await sql`delete from public.module_access where workspace_id = ${ctx.workspaceId}::uuid and role_key = ${key}`.execute(tx);
    await sql`delete from public.column_access where workspace_id = ${ctx.workspaceId}::uuid and role_key = ${key}`.execute(tx);
    await sql`delete from public.report_access where workspace_id = ${ctx.workspaceId}::uuid and role_key = ${key}`.execute(tx);
    await sql`delete from public.report_measure_overrides where workspace_id = ${ctx.workspaceId}::uuid and role_key = ${key}`.execute(tx);
    await sql`delete from public.workflow_access where workspace_id = ${ctx.workspaceId}::uuid and role_key = ${key}`.execute(tx);
    await sql`delete from public.notification_preferences where workspace_id = ${ctx.workspaceId}::uuid and role_key = ${key}`.execute(tx);
    await sql`delete from public.workspace_roles where workspace_id = ${ctx.workspaceId}::uuid and key = ${key}`.execute(tx);

    if (role.permissions.includes('unmask_data')) {
      await this.audit.write(tx, ctx, { action: 'role.unmask_data_revoked', targetType: 'role', targetId: key, data: { roleKey: key, reason: 'role_deleted' } });
    }
    await this.audit.write(tx, ctx, { action: 'role.delete', targetType: 'role', targetId: key, data: { name: role.name, ...(Object.keys(stripped).length ? { stripped } : {}) } });
    return { post: [accessCachePostCommit()] };
  }

  /** Every transition/timer/emitter in a version that names the role besides `allowed_roles`; `live` = published or has a running run. */
  async #graphRefs(tx: Transaction<DB>, ws: string, key: string): Promise<GraphRef[]> {
    const r = await sql<GraphRef>`
      with hits as (
        select version_id, 'transition ' || t.key || ': escalation roles' as "where", 'escalation' as kind, t.id from public.transitions t
          where t.workspace_id = ${ws}::uuid and ${key} = any(t.escalation_roles)
        union all
        select version_id, 'transition ' || t.key || ': on precheck failure, notify', 'precheck', t.id from public.transitions t
          where t.workspace_id = ${ws}::uuid and case when jsonb_typeof(t.on_precheck_failure->'notify') = 'array' then t.on_precheck_failure->'notify' else '[]'::jsonb end @> to_jsonb(${key}::text)
        union all
        select version_id, 'state timer ' || st.key || ': roles', 'timer', st.id from public.state_timers st
          where st.workspace_id = ${ws}::uuid and ${key} = any(st.roles)
        union all
        select version_id, 'emitter on failure, notify', 'emitter_failure', e.id from public.emitters e
          where e.workspace_id = ${ws}::uuid and case when jsonb_typeof(e.on_failure->'notify') = 'array' then e.on_failure->'notify' else '[]'::jsonb end @> to_jsonb(${key}::text)
        union all
        select version_id, 'notify emitter: recipient', 'notify_to', e.id from public.emitters e
          where e.workspace_id = ${ws}::uuid and e.config->'to'->>'kind' = 'role' and e.config->'to'->>'value' = ${key}
        union all
        select version_id, 'state ' || s.key || ': assignee rule', 'assignee', s.id from public.states s
          where s.workspace_id = ${ws}::uuid and s.assignee_rule->>'kind' in ('role', 'round_robin') and s.assignee_rule->>'roleKey' = ${key}
        union all
        select version_id, 'state ' || s.key || ': assignee rule, when nobody', 'assignee_empty', s.id from public.states s
          where s.workspace_id = ${ws}::uuid and s.assignee_rule->'onEmpty'->>'kind' = 'role' and s.assignee_rule->'onEmpty'->>'roleKey' = ${key}
      )
      select h.kind, h.id, h."where", w.name as workflow, v.version, v.status = 'draft' as draft,
        (v.status = 'published' or exists (
          select 1 from public.workflow_runs r where r.workspace_id = v.workspace_id and r.version_id = v.id and r.status = 'running'
        )) as live
      from hits h
      join public.workflow_versions v on v.workspace_id = ${ws}::uuid and v.id = h.version_id
      join public.workflows w on w.workspace_id = v.workspace_id and w.id = v.workflow_id
      order by w.name, v.version`.execute(tx);
    return r.rows;
  }

  /** Removes the role from the draft-side refs found; returns counts per kind. A policy left with nothing becomes null. */
  async #stripGraphRefs(tx: Transaction<DB>, ws: string, key: string, refs: GraphRef[]): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    // an archived version is locked (lock_published_graph) and cannot run anything unless a run is open (which blocks earlier): left as it is
    for (const ref of refs.filter((r) => r.draft)) {
      counts[ref.kind] = (counts[ref.kind] ?? 0) + 1;
      if (ref.kind === 'escalation') {
        await sql`update public.transitions set escalation_roles = array_remove(escalation_roles, ${key}) where workspace_id = ${ws}::uuid and id = ${ref.id}::uuid`.execute(tx);
      } else if (ref.kind === 'timer') {
        await sql`update public.state_timers set roles = array_remove(roles, ${key}) where workspace_id = ${ws}::uuid and id = ${ref.id}::uuid`.execute(tx);
      } else if (ref.kind === 'assignee') {
        await sql`update public.states set assignee_rule = null where workspace_id = ${ws}::uuid and id = ${ref.id}::uuid`.execute(tx);
      } else if (ref.kind === 'assignee_empty') {
        await sql`update public.states set assignee_rule = jsonb_set(assignee_rule, '{onEmpty}', '{"kind":"unassigned"}'::jsonb) where workspace_id = ${ws}::uuid and id = ${ref.id}::uuid`.execute(tx);
      } else if (ref.kind === 'notify_to') {
        await sql`update public.emitters set config = config - 'to' where workspace_id = ${ws}::uuid and id = ${ref.id}::uuid`.execute(tx);
      } else {
        const table = ref.kind === 'precheck' ? 'transitions' : 'emitters';
        const col = ref.kind === 'precheck' ? 'on_precheck_failure' : 'on_failure';
        const row = (await sql<{ policy: FailurePolicy }>`select ${sql.ref(col)} as policy from ${sql.table(`public.${table}`)} where workspace_id = ${ws}::uuid and id = ${ref.id}::uuid`.execute(tx)).rows[0];
        const next = stripRoleFromPolicy(row?.policy, key);
        await sql`update ${sql.table(`public.${table}`)} set ${sql.ref(col)} = ${next === null ? null : JSON.stringify(next)}::jsonb where workspace_id = ${ws}::uuid and id = ${ref.id}::uuid`.execute(tx);
      }
    }
    return counts;
  }

  async #caller(tx: Transaction<DB>, ctx: TenantContext): Promise<CallerAuth> {
    const m = memberAuthOf(ctx);
    if (!m) throw new PlatformError('forbidden', 'Not allowed');
    return { ...m, permissions: await this.permissions.permissionsIn(tx, ctx) };
  }

  async #lock(tx: Transaction<DB>, ws: string, key: string): Promise<RoleRow | null> {
    const r = await sql<RoleRow>`
      select id, key, name, description, permissions, is_system as "isSystem", position, member_scope as "memberScope"
      from public.workspace_roles where workspace_id = ${ws}::uuid and key = ${key}
      for update`.execute(tx);
    return r.rows[0] ?? null;
  }

  async #row(tx: Transaction<DB>, ws: string, key: string): Promise<RoleDTO> {
    const r = await sql<RoleDTO>`
      select key, name, description, permissions, is_system as "isSystem", position, member_scope as "memberScope"
      from public.workspace_roles where workspace_id = ${ws}::uuid and key = ${key}`.execute(tx);
    if (!r.rows[0]) throw notFound();
    return r.rows[0];
  }

  async #all(tx: Transaction<DB>, ws: string): Promise<RoleDTO[]> {
    const r = await sql<RoleDTO>`
      select key, name, description, permissions, is_system as "isSystem", position, member_scope as "memberScope"
      from public.workspace_roles where workspace_id = ${ws}::uuid
      order by position`.execute(tx);
    return r.rows;
  }
}
