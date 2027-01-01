import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { readPolicyMembers } from '../access/mfa-policy';
import {
  type AttributeDefinitionDTO,
  type BaseRole,
  type JoinableWorkspaceDTO,
  type MemberDTO,
  type MemberStatus,
  type PermissionKey,
  type RoleDTO,
  SYSTEM_ROLE_KEYS,
  type BulkMemberAttributesRequest,
  type BulkMemberAttributesResult,
  type UpdateMemberRequest,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../common/errors';
import { ENV, type Env } from '../../config/env';
import { IdentityService } from '../identity/identity.service';
import { type Actor, getRequestContext, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { assertMembersActive, assertSourcedRowsExist, validateAttributes } from './attribute-values';
import { AttributesDenied, assertDelegatedMemberAttributes, memberAttributeChanges } from './attribute-delegation';
import { AuditService } from './audit.service';
import { memberAuthOf, PermissionService } from './permission.service';
import { assertGrantableScope, assertTargetInScope, callerMemberScope } from './member-scope';
import { assertCustomKeys, assertGrantableRoles, holdsUnmask, isAdmin, type MemberAuth } from './rbac';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Longest `:ws` segment worth resolving (as TenantService). */
const MAX_SEGMENT = 200;
const SYSTEM_KEYS: ReadonlySet<string> = new Set(SYSTEM_ROLE_KEYS);

/** The caller as `guardMemberChange` reads it: the membership plus its effective permissions. */
export interface CallerAuth extends MemberAuth {
  permissions: readonly PermissionKey[];
}

/** The change being guarded: a new base role (PATCH `role`), when there is one. */
interface MemberChange {
  role?: BaseRole;
}

const MEMBER_COLUMNS = sql`m.user_id as "userId", p.email, coalesce(p.full_name, '') as "fullName", p.avatar_url as "avatarUrl",
  m.role, m.role_keys as "roleKeys", m.attributes, m.status,
  to_char(m.joined_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "joinedAt"`;

const domainNotAllowed = (): PlatformError =>
  new PlatformError('domain_not_allowed', "Your email domain can't join this workspace. Ask an admin for an invitation.");

/** JSON with object keys sorted at every depth: equal values give equal strings whatever the key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

const sameArray = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Rules for changing someone's membership (spec §5.2 "Members", anti-escalation rules 4 and 5). First failure wins:
 * caller lacks `manage_members` → `missing_permission`; target missing → `not_found`; target is the owner →
 * `owner_protected`; target is an admin, or the change makes one, and the caller is not the owner → `forbidden`;
 * target is the caller and the caller is not an admin → `self_edit`. Rule 1 (newly added role keys) is checked by
 * the caller of this guard, which knows the keys.
 */
export function guardMemberChange(caller: CallerAuth, target: MemberAuth | null, change: MemberChange = {}): asserts target is MemberAuth {
  if (!caller.permissions.includes('manage_members')) {
    throw new PlatformError('missing_permission', 'You need the "manage_members" permission for this.', { permission: 'manage_members' });
  }
  if (!target) throw notFound();
  if (target.role === 'owner') throw new PlatformError('owner_protected', "The owner's membership can't be changed here; transfer ownership instead.");
  if ((target.role === 'admin' || change.role === 'admin') && caller.role !== 'owner') {
    throw new PlatformError('forbidden', 'Only the owner can change admins.');
  }
  if (target.userId === caller.userId && !isAdmin(caller)) throw new PlatformError('self_edit', "You can't change your own membership.");
}

/**
 * Members, suspension and domain join (spec §5.2). Tenant routes run in `withTenant` (RLS tenant wall); join and
 * joinable run in `withUser` (the caller is not a member yet).
 */
@Injectable()
export class MembersService {
  readonly #logger = new Logger(MembersService.name);
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly permissions: PermissionService,
    @Inject(ENV) private readonly env: Env,
    @Optional() private readonly identity?: IdentityService,
  ) {}

  /** Active member ids of `ws`, in `tx` (mentions, assignees, member columns, notification recipients; 02 §3). */
  async activeMemberIds(tx: Transaction<DB>, ws: string): Promise<string[]> {
    const r = await sql<{ user_id: string }>`
      select user_id from public.workspace_members
      where workspace_id = ${ws}::uuid and status = 'active'
      order by user_id`.execute(tx);
    return r.rows.map((row) => row.user_id);
  }

  /** `GET …/members`: every membership of the workspace (suspended included, with `status`), by join time. */
  async list(ctx: TenantContext): Promise<MemberDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const r = await sql<MemberDTO>`
        select ${MEMBER_COLUMNS}
        from public.workspace_members m join public.profiles p on p.id = m.user_id
        where m.workspace_id = ${ctx.workspaceId}::uuid
        order by m.joined_at, m.user_id`.execute(tx);
      // (SP1-01c) whether each member has a second factor: only for callers who manage the workspace or its members
      const mfa = new Map((await readPolicyMembers(tx, ctx.workspaceId)).map((m) => [m.userId, m.enabled]));
      return mfa.size === 0 ? r.rows : r.rows.map((m) => (mfa.has(m.userId) ? { ...m, twoFactorEnabled: mfa.get(m.userId) } : m));
    });
  }

  /**
   * `PATCH …/members/:userId` (omitted = keep): the guard, then rule 3 + rule 1 for **newly added** role keys and the
   * typed attributes (`attributes` replaces the stored object). Audited `member.update {changed}` when anything changed.
   */
  async update(ctx: TenantContext, userId: string, body: UpdateMemberRequest): Promise<MemberDTO> {
    try {
      return await this.#update(ctx, userId, body);
    } catch (e) {
      // the refusal rolled the edit back; the audit row is written on its own (CE-A5 §6), then the error goes on
      if (e instanceof AttributesDenied) {
        // a failing audit write must never replace the 403 the caller is owed
        await this.db
          .withTenant(ctx, (tx) => this.audit.write(tx, ctx, { action: 'member.attributes_denied', targetType: 'member', targetId: e.targetId, data: { key: e.key, reason: e.reason } }))
          .catch((err: unknown) => this.#logger.error({ err }, 'failed to write member.attributes_denied'));
      }
      throw e;
    }
  }

  async #update(ctx: TenantContext, userId: string, body: UpdateMemberRequest): Promise<MemberDTO> {
    return this.db.withTenant(ctx, (tx) => this.#updateIn(tx, ctx, userId, body));
  }

  async #updateIn(tx: Transaction<DB>, ctx: TenantContext, userId: string, body: UpdateMemberRequest): Promise<MemberDTO> {
    {
      const caller = await this.#caller(tx, ctx);
      const target = await this.#lock(tx, ctx.workspaceId, userId);
      guardMemberChange(caller, target, { role: body.role });
      const scope = await this.#scopeOf(tx, ctx, caller, target.userId);

      const changed: string[] = [];
      let role = target.role;
      let roleKeys = target.roleKeys;
      let attributes = target.attributes;
      let memberChanges: Record<string, unknown> = {};
      let unmaskAudit: Record<string, unknown> = {};
      let grantsUnmask = false;
      let revokesUnmask = false;
      if (body.role !== undefined && body.role !== target.role) {
        role = body.role;
        changed.push('role');
        unmaskAudit = { role: { from: target.role, to: role } };
      }
      if (body.roleKeys !== undefined) {
        const keys = [...new Set(body.roleKeys)];
        const added = keys.filter((k) => !target.roleKeys.includes(k));
        if (added.length > 0) {
          const roles = await this.#roles(tx, ctx.workspaceId);
          assertCustomKeys(added, roles);
          assertGrantableRoles(caller, caller.permissions, added, roles);
          assertGrantableScope(scope, added, roles);
        }
        if (!sameArray(keys, target.roleKeys)) {
          roleKeys = keys;
          changed.push('roleKeys');
          const removed = target.roleKeys.filter((k) => !keys.includes(k));
          unmaskAudit = { ...unmaskAudit, addedRoleKeys: added, removedRoleKeys: removed };
        }
      }
      if (body.attributes !== undefined) {
        const defs = await this.#attributeDefs(tx, ctx.workspaceId);
        const values = validateAttributes(defs, body.attributes);
        // Only new or changed ids need a live row: a value the member already holds (even if its row was archived
        // since) must not block an unrelated edit. Shape validation above applies to everything.
        await assertSourcedRowsExist(tx, ctx.workspaceId, defs, changedSourcedValues(defs, values, target.attributes));
        const changedMembers = changedMemberValues(defs, values, target.attributes);
        const selfRef = defs.filter((d) => d.type === 'member' && changedMembers[d.key] === target.userId).map((d) => d.key);
        if (selfRef.length > 0) {
          throw new PlatformError('bad_attributes', 'Some attribute values are not valid.', {
            errors: Object.fromEntries(selfRef.map((k) => [k, "A member can't be their own value"])),
          });
        }
        await assertMembersActive(tx, ctx.workspaceId, defs, changedMembers);
        await assertDelegatedMemberAttributes(tx, ctx.workspaceId, { userId: caller.userId, admin: isAdmin(caller) }, defs, target.attributes, values, target);
        if (canonical(values) !== canonical(target.attributes)) {
          attributes = values;
          changed.push('attributes');
          memberChanges = memberAttributeChanges(defs, target.attributes, values);
        }
      }
      if (changed.length > 0) {
        if (changed.includes('role') || changed.includes('roleKeys')) {
          // from the effective permissions before and after (SP-CB-09): crossing the admin line changes them when the system `member` role carries unmask_data
          const all = await this.#roles(tx, ctx.workspaceId);
          const before = holdsUnmask(target, all);
          const after = holdsUnmask({ ...target, role, roleKeys }, all);
          grantsUnmask = !before && after;
          revokesUnmask = before && !after;
        }
        await sql`
          update public.workspace_members
          set role = ${role}, role_keys = ${roleKeys}::text[], attributes = ${JSON.stringify(attributes)}::jsonb
          where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${target.userId}::uuid`.execute(tx);
        await this.audit.write(tx, ctx, { action: 'member.update', targetType: 'member', targetId: target.userId, data: { changed, ...unmaskAudit, ...(Object.keys(unmaskAudit).length > 0 ? { grantsUnmask, revokesUnmask } : {}), ...(Object.keys(memberChanges).length > 0 ? { member_attributes: memberChanges } : {}) } });
      }
      return this.#row(tx, ctx.workspaceId, target.userId);
    }
  }

  /**
   * `POST …/members/attributes/bulk` (SP-REQ-1): `set` / `clear` keys for several members in ONE transaction, each entry through the same
   * path as `PATCH` (validation, delegation, audit `member.update`), so one refusal rolls everything back. Rows are locked in user id
   * order. `dryRun` runs it all and rolls back. The answer, the errors and the summary audit carry counts and keys, never a value.
   */
  async bulkAttributes(ctx: TenantContext, body: BulkMemberAttributesRequest): Promise<BulkMemberAttributesResult> {
    const dryRun = body.dryRun === true;
    const ids = body.members.map((m) => m.userId.toLowerCase());
    if (new Set(ids).size !== ids.length) throw new PlatformError('bad_request', 'A member can appear once in a bulk call.');
    for (const m of body.members) {
      const clash = (m.clear ?? []).filter((k) => m.set !== undefined && Object.hasOwn(m.set, k));
      if (clash.length > 0) throw new PlatformError('bad_request', 'A key can be set or cleared, not both.', { userId: m.userId.toLowerCase(), keys: clash });
    }
    const rolledBack = Symbol('dry run');
    const result: BulkMemberAttributesResult = { dryRun, changed: 0, unchanged: 0, entries: [] };
    try {
      await this.db.withTenant(ctx, async (tx) => {
        // lock in user id order so two bulk calls cannot deadlock; the entries are then applied in the order given
        for (const id of [...ids].sort()) await this.#lock(tx, ctx.workspaceId, id);
        for (const [i, m] of body.members.entries()) {
          const userId = ids[i]!;
          const current = await this.#lock(tx, ctx.workspaceId, userId);
          if (!current) throw notFound();
          const merged: Record<string, unknown> = { ...current.attributes, ...(m.set ?? {}) };
          for (const k of m.clear ?? []) delete merged[k];
          const before = canonical(current.attributes);
          try {
            await this.#updateIn(tx, ctx, userId, { attributes: merged });
          } catch (e) {
            if (e instanceof PlatformError && !(e instanceof AttributesDenied)) {
              throw new PlatformError(e.code, e.message, { ...((e.details as object | undefined) ?? {}), entry: i, userId });
            }
            throw e;
          }
          const after = canonical((await this.#lock(tx, ctx.workspaceId, userId))!.attributes);
          const changed = after !== before;
          result.entries.push({ userId, status: changed ? 'changed' : 'unchanged' });
          if (changed) result.changed++;
          else result.unchanged++;
        }
        if (!dryRun) await this.audit.write(tx, ctx, { action: 'member.attributes_bulk', targetType: 'workspace', targetId: ctx.workspaceId, data: { entries: body.members.length, changed: result.changed, dryRun } });
        else throw rolledBack;
      });
    } catch (e) {
      if (e !== rolledBack) {
        if (e instanceof AttributesDenied) {
          await this.db
            .withTenant(ctx, (tx) => this.audit.write(tx, ctx, { action: 'member.attributes_denied', targetType: 'member', targetId: e.targetId, data: { key: e.key, reason: e.reason } }))
            .catch((err: unknown) => this.#logger.error({ err }, 'failed to write member.attributes_denied'));
        }
        throw e;
      }
    }
    return result;
  }

  /** `POST …/members/:userId/status`: the same guard (so nobody suspends themselves). Audited `member.status {from, to}`. */
  async setStatus(ctx: TenantContext, userId: string, status: MemberStatus): Promise<MemberDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const caller = await this.#caller(tx, ctx);
      const target = await this.#lock(tx, ctx.workspaceId, userId);
      guardMemberChange(caller, target);
      await this.#scopeOf(tx, ctx, caller, target.userId);
      if (target.status !== status) {
        await sql`update public.workspace_members set status = ${status}
                  where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${target.userId}::uuid`.execute(tx);
        await this.audit.write(tx, ctx, {
          action: 'member.status',
          targetType: 'member',
          targetId: target.userId,
          data: { from: target.status, to: status },
        });
      }
      return this.#row(tx, ctx.workspaceId, target.userId);
    });
  }

  /**
   * A removed member must not linger as another member's `member` attribute (for example `reports_to`): the value is
   * dropped from members and pending invitations of the workspace, audited as `member.attributes_cleared`. A suspended
   * member keeps being referenced (suspension is reversible); only a new value must name an active member.
   */
  async #clearMemberRefs(tx: Transaction<DB>, ctx: TenantContext, userId: string): Promise<void> {
    const keys = (
      await sql<{ key: string }>`select key from public.workspace_attributes where workspace_id = ${ctx.workspaceId}::uuid and type = 'member'`.execute(tx)
    ).rows.map((r) => r.key);
    for (const key of keys) {
      const hit = await sql<{ id: string }>`
        update public.workspace_members set attributes = attributes - ${key}::text
        where workspace_id = ${ctx.workspaceId}::uuid and attributes ->> ${key}::text = ${userId}
        returning user_id::text as id`.execute(tx);
      const inv = await sql<{ id: string }>`
        update public.workspace_invitations set attributes = attributes - ${key}::text
        where workspace_id = ${ctx.workspaceId}::uuid and accepted_at is null and revoked_at is null and attributes ->> ${key}::text = ${userId}
        returning id::text as id`.execute(tx);
      if (hit.rows.length > 0 || inv.rows.length > 0) {
        await this.audit.write(tx, ctx, {
          action: 'member.attributes_cleared',
          targetType: 'member',
          targetId: userId,
          data: { key, members: hit.rows.map((r) => r.id), invitations: inv.rows.map((r) => r.id) },
        });
      }
    }
  }

  /**
   * `POST …/members/:userId/password-reset-link` (no mail): a one-time reset link for the admin to hand over. Same
   * guard as any member change (never the owner, never someone with more rights), and only for an account that
   * belongs to this workspace alone: a link resets the account everywhere, so one admin must not take over a user
   * who is also a member (of any status) of another workspace (`forbidden`). Audited `member.password_reset_link`. The link is never logged.
   */
  async passwordResetLink(ctx: TenantContext, userId: string): Promise<{ link: string }> {
    if (!this.identity?.enabled || this.identity.mailEnabled) throw new PlatformError('not_found', 'Not found');
    const email = await this.db.withTenant(ctx, async (tx) => {
      const caller = await this.#caller(tx, ctx);
      const target = await this.#lock(tx, ctx.workspaceId, userId);
      guardMemberChange(caller, target);
      await this.#scopeOf(tx, ctx, caller, target.userId);
      const r = await sql<{ email: string }>`select p.email from public.profiles p where p.id = ${target.userId}::uuid`.execute(tx);
      if (!r.rows[0]) throw notFound();
      return r.rows[0].email;
    });
    // the target's own view, counting memberships of any status (the wall alone shows only active ones)
    const targetActor: Actor = { kind: 'user', userId, roles: [], attributes: {} };
    const others = await this.db.withUser(targetActor, getRequestContext().requestId, async (tx) => {
      const r = await sql<{ n: number }>`select private.other_memberships(${ctx.workspaceId}::uuid) as n`.execute(tx);
      return r.rows[0]?.n ?? 0;
    });
    if (others > 0) throw new PlatformError('forbidden', "This person also belongs to another workspace, so their password can't be reset from here.");
    const redirectTo = `${this.env.BUILDER_URL.replace(/\/+$/, '')}/auth/update-password`;
    const link = await this.identity.passwordResetLink(email, redirectTo);
    if (!link) throw notFound();
    // audited only once a link was actually issued
    await this.db.withTenant(ctx, (tx) =>
      this.audit.write(tx, ctx, { action: 'member.password_reset_link', targetType: 'member', targetId: userId, data: {} }),
    );
    return { link };
  }

  /**
   * `DELETE …/members/:userId`: anyone but the owner may leave; removing someone else needs `manage_members` and the
   * guard. Audited `member.remove {self}` — written before the delete, while the tenant wall still admits the caller.
   */
  async remove(ctx: TenantContext, userId: string): Promise<void> {
    await this.db.withTenant(ctx, async (tx) => {
      const self = memberAuthOf(ctx);
      if (!self) throw new PlatformError('forbidden', 'Not allowed');
      const target = await this.#lock(tx, ctx.workspaceId, userId);
      const leaving = target?.userId === self.userId;
      if (leaving) {
        if (target.role === 'owner') throw new PlatformError('owner_protected', "The owner can't leave; transfer ownership first.");
      } else {
        const caller = await this.#caller(tx, ctx);
        guardMemberChange(caller, target);
        await this.#scopeOf(tx, ctx, caller, target.userId);
      }
      const removed = target as MemberAuth;
      await this.audit.write(tx, ctx, { action: 'member.remove', targetType: 'member', targetId: removed.userId, data: { self: leaving } });
      // Before the delete: the DB trigger clears the same references on any membership delete (profile cascade included),
      // so clearing first is what lets the audit entry list what was cleared.
      await this.#clearMemberRefs(tx, ctx, removed.userId);
      await sql`delete from public.workspace_members
                where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${removed.userId}::uuid`.execute(tx);
    });
  }

  /** `GET /v1/workspaces/joinable`: `private.joinable_workspaces()` (confirmed email domain, no membership yet). */
  async joinable(actor: Actor): Promise<JoinableWorkspaceDTO[]> {
    return this.db.withUser(actor, getRequestContext().requestId, async (tx) => {
      const r = await sql<JoinableWorkspaceDTO>`select id, name, slug from private.joinable_workspaces()`.execute(tx);
      return r.rows;
    });
  }

  /**
   * `POST /v1/workspaces/:ws/join` (signed in, no TenantGuard). `:ws` is an id, or a slug of a workspace the caller
   * belongs to or may join (`joinable_workspaces()`); anything else is answered `domain_not_allowed`, like a real
   * workspace the domain can't join, so the endpoint reveals no more than `joinable` does. Suspended → `suspended`;
   * already active → the existing row. Otherwise inserts `member` through the `members_join` policy (a refused insert,
   * 42501, is `domain_not_allowed`; losing a concurrent join, 23505, is `already_member`), then — now a member —
   * sets the workspace's `default_role_keys` that still name a custom role. Audited `member.join {via: 'email_domain'}`.
   */
  async join(actor: Actor, segment: string): Promise<MemberDTO> {
    const userId = actor.userId as string;
    const requestId = getRequestContext().requestId;
    return this.db.withUser(actor, requestId, async (tx) => {
      const ws = await this.#joinTarget(tx, segment);
      if (!ws) throw domainNotAllowed();
      const status = (await sql<{ status: MemberStatus | null }>`select private.membership_status(${ws}::uuid) as status`.execute(tx)).rows[0]?.status;
      if (status === 'suspended') throw new PlatformError('suspended', 'Your membership in this workspace is suspended');
      if (status === 'active') return this.#row(tx, ws, userId);

      try {
        await sql`insert into public.workspace_members (workspace_id, user_id, role) values (${ws}::uuid, ${userId}::uuid, 'member')`.execute(tx);
      } catch (e) {
        // 42501: members_join refused (domain, unconfirmed email, or no such workspace); 23503: no such workspace.
        if (isPgError(e) && (e.code === '42501' || e.code === '23503')) throw domainNotAllowed();
        // 23505: a concurrent join (double click) inserted the row first; the aborted tx can't re-read it.
        if (isPgError(e) && e.code === '23505') throw new PlatformError('already_member', "You're already a member of this workspace.");
        throw e;
      }
      const defaults = (await sql<{ keys: string[] }>`select default_role_keys as keys from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.keys ?? [];
      const allRoles = await this.#roles(tx, ws);
      const known = new Set(allRoles.map((r) => r.key));
      // a default role that carries unmask_data is never applied on a self-service join (SP-CB-09)
      const carriers = new Set(allRoles.filter((r) => r.permissions.includes('unmask_data')).map((r) => r.key));
      const keys = [...new Set(defaults)].filter((k) => known.has(k) && !SYSTEM_KEYS.has(k) && !carriers.has(k));
      if (keys.length > 0) {
        await sql`update public.workspace_members set role_keys = ${keys}::text[]
                  where workspace_id = ${ws}::uuid and user_id = ${userId}::uuid`.execute(tx);
      }
      const ctx: TenantContext = { workspaceId: ws, actor, requestId };
      const grantsUnmask = holdsUnmask({ userId, role: 'member', roleKeys: keys, status: 'active' }, allRoles);
      await this.audit.write(tx, ctx, { action: 'member.join', targetType: 'member', targetId: userId, data: { via: 'email_domain', roleKeys: keys, grantsUnmask } });
      return this.#row(tx, ws, userId);
    });
  }

  async #joinTarget(tx: Transaction<DB>, segment: string): Promise<string | null> {
    if (!segment || segment.length > MAX_SEGMENT) return null;
    if (UUID_RE.test(segment)) return segment.toLowerCase();
    const r = await sql<{ id: string | null }>`
      select coalesce(private.resolve_workspace(${segment}),
                      (select j.id from private.joinable_workspaces() j where j.slug = ${segment} limit 1)) as id`.execute(tx);
    return r.rows[0]?.id ?? null;
  }

  async #caller(tx: Transaction<DB>, ctx: TenantContext): Promise<CallerAuth> {
    const m = memberAuthOf(ctx);
    if (!m) throw new PlatformError('forbidden', 'Not allowed');
    return { ...m, permissions: await this.permissions.permissionsIn(tx, ctx) };
  }

  /**
   * SP-CB-05: the caller's member-management scope (their roles' `member_scope`), and `forbidden` (`target_outside_scope`) when the
   * target is not in it. Returns the scope for the role-hand-out rule. Owners, admins and unscoped roles pass without a query.
   */
  async #scopeOf(tx: Transaction<DB>, ctx: TenantContext, caller: CallerAuth, targetId: string): Promise<string[] | null> {
    const scope = callerMemberScope(caller, await this.#roles(tx, ctx.workspaceId));
    await assertTargetInScope(tx, ctx.workspaceId, caller, scope, targetId);
    return scope;
  }

  async #lock(tx: Transaction<DB>, ws: string, userId: string): Promise<(MemberAuth & { attributes: Record<string, unknown> }) | null> {
    if (!UUID_RE.test(userId)) return null;
    const r = await sql<MemberAuth & { attributes: Record<string, unknown> }>`
      select user_id as "userId", role, role_keys as "roleKeys", status, attributes from public.workspace_members
      where workspace_id = ${ws}::uuid and user_id = ${userId.toLowerCase()}::uuid
      for update`.execute(tx);
    return r.rows[0] ?? null;
  }

  async #row(tx: Transaction<DB>, ws: string, userId: string): Promise<MemberDTO> {
    const r = await sql<MemberDTO>`
      select ${MEMBER_COLUMNS}
      from public.workspace_members m join public.profiles p on p.id = m.user_id
      where m.workspace_id = ${ws}::uuid and m.user_id = ${userId}::uuid`.execute(tx);
    if (!r.rows[0]) throw notFound();
    return r.rows[0];
  }

  async #roles(tx: Transaction<DB>, ws: string): Promise<RoleDTO[]> {
    return (
      await sql<RoleDTO>`
        select key, name, description, permissions, is_system as "isSystem", position, member_scope as "memberScope"
        from public.workspace_roles where workspace_id = ${ws}::uuid`.execute(tx)
    ).rows;
  }

  async #attributeDefs(tx: Transaction<DB>, ws: string): Promise<Pick<AttributeDefinitionDTO, 'key' | 'type' | 'options' | 'source'>[]> {
    return (
      await sql<Pick<AttributeDefinitionDTO, 'key' | 'type' | 'options' | 'source'>>`
        select key, type, options, options_source as source from public.workspace_attributes where workspace_id = ${ws}::uuid for share`.execute(tx)
    ).rows;
  }
}

/** The `member` attribute values that are not already stored (an unchanged value, even a suspended member, is left out). */
function changedMemberValues(
  defs: readonly { key: string; type: string }[],
  values: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of defs) if (d.type === 'member' && d.key in values && values[d.key] !== stored[d.key]) out[d.key] = values[d.key];
  return out;
}

/** The sourced attribute values that are not already stored: for a list only the ids not held; unchanged keys are left out. */
function changedSourcedValues(
  defs: readonly { key: string; source?: unknown }[],
  values: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of defs) {
    if (!d.source || !(d.key in values)) continue;
    const v = values[d.key];
    const held = new Set(Array.isArray(stored[d.key]) ? (stored[d.key] as unknown[]) : stored[d.key] === undefined ? [] : [stored[d.key]]);
    if (Array.isArray(v)) {
      const fresh = v.filter((id) => !held.has(id));
      if (fresh.length > 0) out[d.key] = fresh;
    } else if (!held.has(v)) out[d.key] = v;
  }
  return out;
}
