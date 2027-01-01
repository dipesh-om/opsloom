import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type AcceptInvitationResultDTO,
  type AttributeDefinitionDTO,
  type BaseRole,
  type MemberStatus,
  type CreateInvitationResultDTO,
  type CreateInvitationsRequest,
  type InvitationDTO,
  type InvitationPreviewDTO,
  type InvitationState,
  type RoleDTO,
  SYSTEM_ROLE_KEYS,
  smsPhone,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../common/errors';
import { type Actor, getRequestContext, type TenantContext } from '../../common/request-context';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import type { DB } from '../../db/schema.generated';
import { NotificationsService } from '../collab/notifications.service';
import { assertMembersActive, assertSourcedRowsExist, validateAttributes } from './attribute-values';
import { AttributesDenied, assertDelegatedMemberAttributes } from './attribute-delegation';
import { AuditService } from './audit.service';
import { auditWho, isPhoneEmail, PHONE_INVITES_PER_HOUR, PHONE_RESEND_GAP_MINUTES, phoneEmail } from '../identity/phone';
import { InviteMailer } from './invite-mailer';
import { hashInviteToken, invitationState, isInviteToken, newInviteToken } from './invite-token';
import { memberAuthOf, PermissionService } from './permission.service';
import { assertGrantableScope, assertInviteePlaced, callerMemberScope } from './member-scope';
import { assertCustomKeys, assertGrantableRoles, holdsUnmask, isAdmin, resolvePermissions } from './rbac';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Claims of a worker for no workspace: every tenant table reads empty; only the definer lookup sees the invitation. */
const NO_WORKSPACE = '00000000-0000-0000-0000-000000000000';
const SYSTEM_KEYS: ReadonlySet<string> = new Set(SYSTEM_ROLE_KEYS);

/** An invitation row as the service reads it (timestamps as Dates, `dbNow` = the transaction's `now()`). */
interface InvitationRow {
  id: string;
  workspaceId: string;
  email: string;
  role: 'admin' | 'member';
  roleKeys: string[];
  attributes: Record<string, unknown>;
  invitedBy: string | null;
  createdAt: Date;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  dbNow: Date;
}

/** An inviter who no longer exists holds no team: every member attribute they carried is refused at accept. */
const NO_USER = '00000000-0000-0000-0000-000000000000';

const INVITATION_COLUMNS = sql`i.id, i.workspace_id as "workspaceId", i.email, i.role, i.role_keys as "roleKeys", i.attributes,
  i.invited_by as "invitedBy", i.created_at as "createdAt", i.expires_at as "expiresAt", i.accepted_at as "acceptedAt",
  i.revoked_at as "revokedAt", now() as "dbNow"`;

const iso = (d: Date): string => d.toISOString();
const stateOf = (row: InvitationRow): InvitationState => invitationState(row, row.dbNow);

function toDTO(row: InvitationRow): InvitationDTO {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    roleKeys: row.roleKeys,
    attributes: row.attributes,
    state: stateOf(row),
    invitedBy: row.invitedBy,
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
  };
}

const notPending = (state: InvitationState): PlatformError => new PlatformError('not_pending', `This invitation is already ${state}.`, { state });

/** The 409 of an accept whose invitation is no longer pending. */
function stateError(state: Exclude<InvitationState, 'pending'>): PlatformError {
  switch (state) {
    case 'accepted':
      return new PlatformError('invitation_accepted', 'This invitation was already accepted.');
    case 'revoked':
      return new PlatformError('invitation_revoked', 'This invitation was revoked.');
    case 'expired':
      return new PlatformError('invitation_expired', 'This invitation has expired. Ask for a new one.');
  }
}

/** Thrown inside the accept transaction when `members_join` refuses the insert; diagnosed after the rollback. */
class JoinRefused extends Error {}

/** One invitation written by create/resend, emailed after the commit. */
interface Issued {
  row: InvitationRow;
  token: string;
}

/**
 * Invitations (spec §5.2 "Invitations" + "Email", R38). Tokens are 32 random bytes; only their sha256 is stored and the
 * plaintext lives only in the returned link. Tenant routes run in `withTenant`; the public preview reads through a
 * worker transaction of the invitation's workspace; accept runs as the user with `wb.invitation_id` set, so the
 * membership is inserted through the `members_join` policy (`private.can_join` re-checks the invitation and the
 * confirmed auth email). Magic-link emails are sent after the commit. Audits never contain the token.
 */
@Injectable()
export class InvitationsService {
  readonly #logger = new Logger(InvitationsService.name);

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly permissions: PermissionService,
    private readonly mailer: InviteMailer,
    private readonly notifications: NotificationsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** `GET …/invitations` (`invite_members`): every invitation of the workspace, newest first, with its state. */
  async list(ctx: TenantContext): Promise<InvitationDTO[]> {
    return this.db.withTenant(ctx, async (tx) => {
      const r = await sql<InvitationRow>`
        select ${INVITATION_COLUMNS} from public.workspace_invitations i
        where i.workspace_id = ${ctx.workspaceId}::uuid
        order by i.created_at desc, i.id desc`.execute(tx);
      return r.rows.map(toDTO);
    });
  }

  /**
   * `POST …/invitations` (`invite_members`), all-or-nothing. The request is validated first: an admin invite needs an
   * owner or admin (`forbidden`), role keys must be custom (`not_grantable`) and grantable by the caller (rule 1),
   * attributes typed (`bad_attributes`), and no email may belong to an account with any membership here, active or
   * suspended (`already_member`, `details {email}`). Then per email: revoke its pending invite, insert the new one,
   * notify an existing account in-app, audit `invitation.create`. Emails go out after the commit.
   */
  async create(ctx: TenantContext, body: CreateInvitationsRequest): Promise<CreateInvitationResultDTO[]> {
    try {
      return await this.#create(ctx, body);
    } catch (e) {
      if (e instanceof AttributesDenied) await this.#auditDenied(ctx.workspaceId, ctx.actor, ctx.requestId, null, e);
      throw e;
    }
  }

  /** CE-A5 §6: the refusal rolled the invitation back, so its audit row (`member.attributes_denied`) is written on its own. */
  async #auditDenied(ws: string, actor: Actor, requestId: string, invitationId: string | null, e: AttributesDenied): Promise<void> {
    // a failing audit write must never replace the 403 the caller is owed
    await this.db
      .withWorker(ws, requestId, (tx) =>
        this.audit.write(tx, { workspaceId: ws, actor, requestId }, { action: 'member.attributes_denied', targetType: 'invitation', targetId: invitationId, data: { key: e.key, reason: e.reason } }),
      )
      .catch((err: unknown) => this.#logger.error({ err }, 'failed to write member.attributes_denied'));
  }

  /**
   * Accept time re-check of the inviter's authority over the invitation's member attributes (their team may have
   * changed since create). Read through the worker: the invitee is not a member yet.
   */
  async #assertInviterMayAttributes(inv: InvitationRow, requestId: string): Promise<void> {
    await this.#assertInviterMayScope(inv, requestId);
    if (Object.keys(inv.attributes).length === 0) return;
    await this.db.withWorker(inv.workspaceId, requestId, async (tx) => {
      const inviter = inv.invitedBy
        ? (await sql<{ role: BaseRole; roleKeys: string[]; status: MemberStatus }>`select role, role_keys as "roleKeys", status from public.workspace_members
                                                       where workspace_id = ${inv.workspaceId}::uuid and user_id = ${inv.invitedBy}::uuid`.execute(tx)).rows[0]
        : undefined;
      // the inviter's authority is judged now: a suspended or removed inviter, or one who lost invite_members, holds no team
      const roles = inviter ? await this.#roles(tx, inv.workspaceId) : [];
      const mayInvite = !!inviter && resolvePermissions({ userId: inv.invitedBy!, ...inviter }, roles).includes('invite_members');
      const admin = !!inviter && isAdmin({ userId: inv.invitedBy!, ...inviter });
      const defs = await this.#attributeDefs(tx, inv.workspaceId);
      await assertDelegatedMemberAttributes(tx, inv.workspaceId, { userId: mayInvite ? inv.invitedBy! : NO_USER, admin: mayInvite && admin }, defs, {}, inv.attributes, null);
    });
  }

  /**
   * SP-CB-05 accept time re-check: an invitation that gives a `manage_members` role is judged against the inviter's scope now, as at
   * create: the role must still be one the inviter may hand out (`assertGrantableScope`) and the invitee placed along the role's own
   * scope attribute. A removed inviter holds no scope, so any `manage_members` role is refused, as for a suspended one (fail closed).
   */
  async #assertInviterMayScope(inv: InvitationRow, requestId: string): Promise<void> {
    if (inv.roleKeys.length === 0) return;
    await this.db.withWorker(inv.workspaceId, requestId, async (tx) => {
      const roles = await this.#roles(tx, inv.workspaceId);
      if (!roles.some((r) => inv.roleKeys.includes(r.key) && r.permissions.includes('manage_members'))) return;
      const inviter = inv.invitedBy
        ? (await sql<{ role: BaseRole; roleKeys: string[]; status: MemberStatus }>`select role, role_keys as "roleKeys", status from public.workspace_members
                                                       where workspace_id = ${inv.workspaceId}::uuid and user_id = ${inv.invitedBy}::uuid`.execute(tx)).rows[0]
        : undefined;
      if (!inviter) throw new PlatformError('forbidden', 'The person who invited you can no longer give this role.', { reason: 'target_outside_scope' });
      const scope = callerMemberScope({ userId: inv.invitedBy!, ...inviter }, roles);
      assertGrantableScope(scope, inv.roleKeys, roles);
      await assertInviteePlaced(tx, inv.workspaceId, inv.invitedBy!, scope, inv.roleKeys, roles, inv.attributes);
    });
  }

  async #create(ctx: TenantContext, body: CreateInvitationsRequest): Promise<CreateInvitationResultDTO[]> {
    const notified: string[] = [];
    const issued = await this.db.withTenant(ctx, async (tx) => {
      const caller = memberAuthOf(ctx);
      if (!caller) throw new PlatformError('forbidden', 'Not allowed');
      const perms = await this.permissions.require(ctx, 'invite_members', tx);
      if (body.role === 'admin' && !isAdmin(caller)) throw new PlatformError('forbidden', 'Only owners and admins can invite admins.');
      const roleKeys = [...new Set(body.roleKeys)];
      if (roleKeys.length > 0) {
        const roles = await this.#roles(tx, ctx.workspaceId);
        assertCustomKeys(roleKeys, roles);
        assertGrantableRoles(caller, perms, roleKeys, roles);
        const scope = callerMemberScope(caller, roles);
        assertGrantableScope(scope, roleKeys, roles);
        // SP-CB-05: the invitee of a scoped inviter lands in the inviter's team
        await assertInviteePlaced(tx, ctx.workspaceId, caller.userId, scope, roleKeys, roles, validateAttributes(await this.#attributeDefs(tx, ctx.workspaceId), body.attributes));
      }
      const defs = await this.#attributeDefs(tx, ctx.workspaceId);
      const attributes = validateAttributes(defs, body.attributes);
      await assertSourcedRowsExist(tx, ctx.workspaceId, defs, attributes);
      await assertMembersActive(tx, ctx.workspaceId, defs, attributes);
      await assertDelegatedMemberAttributes(tx, ctx.workspaceId, { userId: caller.userId, admin: isAdmin(caller) }, defs, {}, attributes, null);

      // a phone-only invitee is stored under the synthetic address of the number (identity/phone.ts), so joining, listing and
      // revoking work as for any email
      const phones = new Set(body.phones.flatMap((p) => smsPhone(p) ?? [])); // the request schema refused any that is null
      const recipients = [...new Set([...body.emails, ...[...phones].map(phoneEmail)])];
      await this.#assertSmsBudget(tx, ctx.workspaceId, caller.userId, phones.size);
      const accounts = new Map<string, string | null>();
      for (const email of recipients) {
        const account = await this.#account(tx, ctx.workspaceId, email);
        if (account) {
          const member = await sql`select 1 from public.workspace_members
                                   where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${account}::uuid`.execute(tx);
          if (member.rows.length > 0) throw new PlatformError('already_member', `${email} is already a member of this workspace.`, { email });
        }
        accounts.set(email, account);
      }

      const out: Issued[] = [];
      for (const email of recipients) {
        await sql`update public.workspace_invitations set revoked_at = now()
                  where workspace_id = ${ctx.workspaceId}::uuid and email = ${email} and accepted_at is null and revoked_at is null`.execute(tx);
        const { token, hash } = newInviteToken();
        const r = await sql<InvitationRow>`
          insert into public.workspace_invitations as i (workspace_id, email, role, role_keys, attributes, token_hash, invited_by, expires_at)
          values (${ctx.workspaceId}::uuid, ${email}, ${body.role}, ${roleKeys}::text[], ${JSON.stringify(attributes)}::jsonb, ${hash},
                  ${caller.userId}::uuid, now() + interval '7 days')
          returning ${INVITATION_COLUMNS}`.execute(tx);
        const row = r.rows[0];
        const account = accounts.get(email);
        if (account) notified.push(...(await this.#notify(tx, ctx, account, row.id, body.role, token)));
        await this.audit.write(tx, ctx, {
          action: 'invitation.create',
          targetType: 'invitation',
          targetId: row.id,
          data: { email: auditWho(email), role: body.role, role_keys: roleKeys },
        });
        out.push({ row, token });
      }
      return out;
    });
    await this.#flush(notified);
    const results: CreateInvitationResultDTO[] = [];
    for (const { row, token } of issued) results.push(await this.#deliver(row, token));
    return results;
  }

  /** `POST …/invitations/:id/revoke` (`invite_members`): pending only (`not_pending`). Audited `invitation.revoke`. */
  async revoke(ctx: TenantContext, id: string): Promise<InvitationDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const row = await this.#lock(tx, ctx.workspaceId, id);
      const state = stateOf(row);
      if (state !== 'pending') throw notPending(state);
      const r = await sql<InvitationRow>`
        update public.workspace_invitations i set revoked_at = now()
        where i.workspace_id = ${ctx.workspaceId}::uuid and i.id = ${row.id}::uuid
        returning ${INVITATION_COLUMNS}`.execute(tx);
      await this.audit.write(tx, ctx, { action: 'invitation.revoke', targetType: 'invitation', targetId: row.id, data: { email: auditWho(row.email) } });
      return toDTO(r.rows[0]);
    });
  }

  /**
   * `POST …/invitations/:id/resend` (`invite_members`): a new token (the old link stops working) and a fresh 7-day
   * expiry, emailed after the commit; an existing account gets a new in-app notification (the old one's link is dead).
   * Pending or expired invitations only; accepted or revoked → `not_pending` (as v2). Audited `invitation.resend`.
   */
  async resend(ctx: TenantContext, id: string): Promise<CreateInvitationResultDTO> {
    const notified: string[] = [];
    const { row, token } = await this.db.withTenant(ctx, async (tx): Promise<Issued> => {
      const current = await this.#lock(tx, ctx.workspaceId, id);
      const state = stateOf(current);
      if (state === 'accepted' || state === 'revoked') throw notPending(state);
      // a phone invitation costs an SMS per send: `expires_at` was set to now + 7 days by the last create / resend, so a
      // value still within the gap of that means it was texted a moment ago
      if (isPhoneEmail(current.email) && new Date(current.expiresAt).getTime() > Date.now() + (7 * 24 * 60 - PHONE_RESEND_GAP_MINUTES) * 60_000) {
        throw new PlatformError('rate_limited', `A phone invitation can be sent again after ${PHONE_RESEND_GAP_MINUTES} minutes.`, { retryAfterSeconds: PHONE_RESEND_GAP_MINUTES * 60 });
      }
      if (isPhoneEmail(current.email)) {
        const caller = memberAuthOf(ctx);
        if (!caller) throw new PlatformError('forbidden', 'Not allowed');
        await this.#assertSmsBudget(tx, ctx.workspaceId, caller.userId, 1); // a resend texts again: same hourly budget as a create
      }
      const { token, hash } = newInviteToken();
      const r = await sql<InvitationRow>`
        update public.workspace_invitations i set token_hash = ${hash}, expires_at = now() + interval '7 days'
        where i.workspace_id = ${ctx.workspaceId}::uuid and i.id = ${current.id}::uuid
        returning ${INVITATION_COLUMNS}`.execute(tx);
      const account = await this.#account(tx, ctx.workspaceId, current.email);
      if (account) notified.push(...(await this.#notify(tx, ctx, account, current.id, current.role, token)));
      await this.audit.write(tx, ctx, { action: 'invitation.resend', targetType: 'invitation', targetId: current.id, data: { email: auditWho(current.email) } });
      return { row: r.rows[0], token };
    });
    await this.#flush(notified);
    return this.#deliver(row, token);
  }

  /** `GET /v1/invitations/:token` (public): the invite card, no ids. Bad or unknown token → `not_found`. */
  async preview(token: string): Promise<InvitationPreviewDTO> {
    const requestId = getRequestContext().requestId;
    const found = await this.#find(token, (fn) => this.db.withWorker(NO_WORKSPACE, requestId, fn));
    return this.db.withWorker(found.workspaceId, requestId, async (tx) => {
      const r = await sql<InvitationRow & { workspaceName: string; inviterName: string | null; roleNames: string[] }>`
        select ${INVITATION_COLUMNS}, w.name as "workspaceName", coalesce(p.full_name, p.email) as "inviterName",
               array(select r.name from public.workspace_roles r
                     where r.workspace_id = i.workspace_id and r.key = any (i.role_keys)
                     order by r.position, r.key) as "roleNames"
        from public.workspace_invitations i
        join public.workspaces w on w.id = i.workspace_id
        left join public.profiles p on p.id = i.invited_by
        where i.workspace_id = ${found.workspaceId}::uuid and i.id = ${found.id}::uuid`.execute(tx);
      const row = r.rows[0];
      if (!row) throw notFound();
      return {
        workspaceName: row.workspaceName,
        inviterName: row.inviterName,
        email: row.email,
        role: row.role,
        roleNames: row.roleNames,
        state: stateOf(row),
        expiresAt: iso(row.expiresAt),
      };
    });
  }

  /**
   * `POST /v1/invitations/:token/accept` (signed in, no TenantGuard). First failure wins: bad token → `not_found`;
   * not pending → `invitation_accepted|revoked|expired`; auth email (not `profiles.email`) differs case-insensitively or
   * is unconfirmed → `email_mismatch`; suspended membership → `suspended`. An active member keeps their role (an owner
   * stays owner); otherwise the membership is inserted through `members_join` with the invite's role, attributes and
   * role keys (or the workspace defaults), minus keys of roles that no longer exist. The invitation is then locked and
   * marked accepted in the same transaction, so of two concurrent accepts one wins and the other gets
   * `invitation_accepted` (a concurrent membership insert fails on the primary key). Audited `invitation.accept`.
   */
  async accept(actor: Actor, token: string): Promise<AcceptInvitationResultDTO> {
    const userId = actor.userId as string;
    const requestId = getRequestContext().requestId;
    const found = await this.#find(token, (fn) => this.db.withUser(actor, requestId, fn));
    const inv = await this.#workerRead(found.workspaceId, found.id, requestId);
    const state = stateOf(inv);
    if (state !== 'pending') throw stateError(state);
    try {
      await this.#assertInviterMayAttributes(inv, requestId);
    } catch (e) {
      if (e instanceof AttributesDenied) await this.#auditDenied(inv.workspaceId, actor, requestId, inv.id, e);
      throw e;
    }

    try {
      return await this.db.withUser(
        actor,
        requestId,
        async (tx) => {
          const identity = (await sql<{ email: string; confirmed: boolean }>`select email, confirmed from private.auth_identity()`.execute(tx)).rows[0];
          if (!identity || !identity.confirmed || identity.email !== inv.email) {
            throw new PlatformError('email_mismatch', `This invitation is for ${inv.email}. Sign in with that (confirmed) email to accept it.`);
          }
          const ws = inv.workspaceId;
          const status = (await sql<{ status: string | null }>`select private.membership_status(${ws}::uuid) as status`.execute(tx)).rows[0]?.status;
          if (status === 'suspended') throw new PlatformError('suspended', 'Your membership in this workspace is suspended. Ask an admin to reactivate it.');

          if (status !== 'active') {
            try {
              await sql`insert into public.workspace_members (workspace_id, user_id, role, attributes, invited_by)
                        values (${ws}::uuid, ${userId}::uuid, ${inv.role}, ${JSON.stringify(inv.attributes)}::jsonb, ${inv.invitedBy}::uuid)`.execute(tx);
            } catch (e) {
              // 23505: the other tab inserted the membership first (it has accepted this invitation).
              if (isPgError(e) && e.code === '23505') throw stateError('accepted');
              // 42501: members_join refused — the invitation stopped being pending since the read above.
              if (isPgError(e) && e.code === '42501') throw new JoinRefused();
              throw e;
            }
          }
          // Now a member: the invitation is visible through the tenant wall. Lock it and re-check (two tabs).
          const locked = await this.#lock(tx, ws, inv.id);
          const now = stateOf(locked);
          if (now !== 'pending') throw stateError(now);
          // A resend committed since the lookup rotated the token: this link is dead (as it would be a moment later).
          const current = await sql<{ hash: string }>`select token_hash as hash from public.workspace_invitations
                                                      where workspace_id = ${ws}::uuid and id = ${inv.id}::uuid`.execute(tx);
          if (current.rows[0]?.hash !== hashInviteToken(token)) throw notFound();
          // Serialise with an attribute upsert/delete: take `for share` on the definitions (waits for an in-flight
          // upsert, blocks a later one until we commit) and re-check the invite's values against the committed definitions.
          // (The membership insert above precedes this: the tenant wall hides the definitions from a non-member.)
          const invKeys = Object.keys(locked.attributes);
          if (invKeys.length > 0) {
            const defs = (await this.#attributeDefs(tx, ws)).filter((d) => invKeys.includes(d.key));
            validateAttributes(defs, locked.attributes);
          }
          await sql`update public.workspace_invitations set accepted_at = now(), accepted_by = ${userId}::uuid
                    where workspace_id = ${ws}::uuid and id = ${inv.id}::uuid`.execute(tx);

          let appliedKeys: string[] = [];
          if (status !== 'active') {
            const w = (await sql<{ keys: string[] }>`select default_role_keys as keys from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0];
            const allRoles = await this.#roles(tx, ws);
            const carriers = new Set(allRoles.filter((r) => r.permissions.includes('unmask_data')).map((r) => r.key));
            // the invitation's own roles were checked when it was sent; workspace defaults never apply a role that carries unmask_data (SP-CB-09)
            const wanted = locked.roleKeys.length > 0 ? locked.roleKeys : (w?.keys ?? []).filter((k) => !carriers.has(k));
            const known = new Set(allRoles.map((r) => r.key));
            const keys = [...new Set(wanted)].filter((k) => known.has(k) && !SYSTEM_KEYS.has(k));
            appliedKeys = keys;
            if (keys.length > 0) {
              await sql`update public.workspace_members set role_keys = ${keys}::text[]
                        where workspace_id = ${ws}::uuid and user_id = ${userId}::uuid`.execute(tx);
            }
          }
          const m = (
            await sql<{ role: BaseRole; slug: string }>`
              select m.role, w.slug from public.workspace_members m join public.workspaces w on w.id = m.workspace_id
              where m.workspace_id = ${ws}::uuid and m.user_id = ${userId}::uuid`.execute(tx)
          ).rows[0];
          const ctx: TenantContext = { workspaceId: ws, actor, requestId };
          // SP-CB-09: from the effective permissions the accepted membership now holds (a new member only; an existing one is unchanged)
          const grantsUnmask = status !== 'active' && holdsUnmask({ userId, role: m.role, roleKeys: appliedKeys, status: 'active' }, await this.#roles(tx, ws));
          await this.audit.write(tx, ctx, {
            action: 'invitation.accept',
            targetType: 'invitation',
            targetId: inv.id,
            data: { email: auditWho(inv.email), role: m.role, existing: status === 'active', roleKeys: appliedKeys, grantsUnmask },
          });
          return { workspaceId: ws, workspaceSlug: m.slug, role: m.role };
        },
        { invitationId: inv.id },
      );
    } catch (e) {
      if (!(e instanceof JoinRefused)) throw e;
      const again = stateOf(await this.#workerRead(found.workspaceId, found.id, requestId));
      throw again === 'pending' ? new PlatformError('email_mismatch', `This invitation is for ${inv.email}.`) : stateError(again);
    }
  }

  /** Link, then the magic-link email (after the commit; a failure only sets `emailSent: false`). */
  async #deliver(row: InvitationRow, token: string): Promise<CreateInvitationResultDTO> {
    const link = `${this.env.OPS_URL.replace(/\/+$/, '')}/invite/${token}`;
    const emailSent = await this.mailer.send(row.email, link);
    return { invitation: toDTO(row), link, emailSent };
  }

  /** `find_invitation` by the token's hash in `run`'s transaction; a malformed token or anything but one row → `not_found`. */
  async #find(
    token: string,
    run: <T>(fn: (tx: Transaction<DB>) => Promise<T>) => Promise<T>,
  ): Promise<{ id: string; workspaceId: string }> {
    if (!isInviteToken(token)) throw notFound();
    const rows = await run(async (tx) => {
      const r = await sql<{ id: string; workspace_id: string }>`select id, workspace_id from private.find_invitation(${hashInviteToken(token)})`.execute(tx);
      return r.rows;
    });
    if (rows.length !== 1) throw notFound();
    return { id: rows[0].id, workspaceId: rows[0].workspace_id };
  }

  /** The invitation as the invitation's workspace worker reads it (the caller may not be a member yet). */
  async #workerRead(ws: string, id: string, requestId: string): Promise<InvitationRow> {
    const row = await this.db.withWorker(ws, requestId, async (tx) => {
      const r = await sql<InvitationRow>`
        select ${INVITATION_COLUMNS} from public.workspace_invitations i
        where i.workspace_id = ${ws}::uuid and i.id = ${id}::uuid`.execute(tx);
      return r.rows[0];
    });
    if (!row) throw notFound();
    return row;
  }

  /** The invitation `id` of `ws`, locked `for update`, as the tenant wall shows it; missing → `not_found`. */
  async #lock(tx: Transaction<DB>, ws: string, id: string): Promise<InvitationRow> {
    if (!UUID_RE.test(id)) throw notFound();
    const r = await sql<InvitationRow>`
      select ${INVITATION_COLUMNS} from public.workspace_invitations i
      where i.workspace_id = ${ws}::uuid and i.id = ${id.toLowerCase()}::uuid
      for update`.execute(tx);
    if (!r.rows[0]) throw notFound();
    return r.rows[0];
  }

  /** The auth account of `email` (`private.invitee_account`, null unless the caller holds `invite_members` in `ws`). */
  async #account(tx: Transaction<DB>, ws: string, email: string): Promise<string | null> {
    const r = await sql<{ id: string | null }>`select private.invitee_account(${ws}::uuid, ${email}) as id`.execute(tx);
    return r.rows[0]?.id ?? null;
  }

  /**
   * SMS cost guard for phone invitations: at most `PHONE_INVITES_PER_HOUR.workspace` per workspace and `.caller` per inviter in the
   * last hour (429 `rate_limited`). Counted from the audit rows of every text (create and resend), under a per-workspace advisory lock.
   */
  async #assertSmsBudget(tx: Transaction<DB>, ws: string, caller: string, n: number): Promise<void> {
    if (n === 0) return;
    // one budget check at a time per workspace, or N parallel creates would each see the same count and send N x the limit
    await sql`select pg_advisory_xact_lock(hashtext(${'sms:' + ws}))`.execute(tx);
    // every text is an audit row (create and resend), whose invitee is masked as `***dddd`; email invitations are not
    const r = await sql<{ workspace: string; caller: string }>`
      select count(*) as workspace, count(*) filter (where actor_id = ${caller}::uuid) as caller
      from public.audit_log
      where workspace_id = ${ws}::uuid and action in ('invitation.create', 'invitation.resend')
        and data ->> 'email' like '***%' and created_at > now() - interval '1 hour'`.execute(tx);
    const used = r.rows[0];
    if (Number(used.workspace) + n > PHONE_INVITES_PER_HOUR.workspace || Number(used.caller) + n > PHONE_INVITES_PER_HOUR.caller) {
      throw new PlatformError('rate_limited', 'Too many phone invitations in the last hour. Try again later.', { retryAfterSeconds: 3600 });
    }
  }

  /** Announces the notifications after the commit; a failure is logged and never fails the request or suppresses the email. */
  async #flush(ids: string[]): Promise<void> {
    try {
      await this.notifications.flush(ids);
    } catch (e) {
      this.#logger.warn(`invitation notification flush failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The in-app `invitation` notification for an existing account, through `NotificationsService`; returns its ids (for `flush` after the commit). */
  async #notify(tx: Transaction<DB>, ctx: TenantContext, userId: string, invitationId: string, role: string, token: string): Promise<string[]> {
    const r = await sql<{ title: string; body: string }>`
      select 'You''re invited to ' || w.name as title,
             coalesce((select coalesce(p.full_name, p.email) from public.profiles p where p.id = ${ctx.actor.userId}::uuid), 'Someone')
               || ' invited you as ' || ${role} || '.' as body
      from public.workspaces w where w.id = ${ctx.workspaceId}::uuid`.execute(tx);
    const text = r.rows[0];
    if (!text) return [];
    return this.notifications.createInvitation(tx, ctx.workspaceId, invitationId, userId, { title: text.title, body: text.body, link: `/invite/${token}` });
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
