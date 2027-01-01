import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type BaseRole,
  type MeDTO,
  type MfaPolicyDTO,
  type PermissionKey,
  REPORT_LIMITS,
  type RoleDTO,
  type UpdateWorkspaceRequest,
  UpdateWorkspaceRequestSchema,
  uuidv7,
  ConfigModeEnum,
  type OwnerDeleteWorkspaceRequest,
  type OwnerDeleteWorkspaceResult,
  type WorkspaceDTO,
  type WorkspaceQuotasDTO,
  type WorkspaceSettings,
  type WorkspaceSummaryDTO,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { assertTxWorkspace } from '../../common/assert-tx-workspace';
import { PlatformError } from '../../common/errors';
import { runPostCommit, type PostCommit } from '../../common/post-commit';
import { ENV, type Env } from '../../config/env';
import { type Actor, getRequestContext, type TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError } from '../../db/pg-errors';
import { RealtimeAccess } from '../realtime/realtime.access';
import type { DB } from '../../db/schema.generated';
import { knownRoleKeys, MFA_POLICY_MAX_ROLES, normalizePolicyRoles, pendingMembers, policyCovers, readPolicyMembers } from '../access/mfa-policy';
import { readMembershipIn } from '../tenant/tenant.service';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { startFloorRebuild } from '../reports/report-rebuild';
import { TablesService } from '../tables/tables.service';
import { AuditService } from './audit.service';
import { platformHostDenied } from './branding-host';
import { memberAuthOf, PermissionService } from './permission.service';
import { assertNoManageMembersRole, callerMemberScope } from './member-scope';
import { assertCustomKeys, assertGrantableRoles } from './rbac';
import { isSlug, slugCandidate, slugify } from './slug';
import { keyCandidates } from './workspace-key';

/** Workspace name length (0001 check `char_length(name) between 1 and 80`). */
const WORKSPACE_NAME_MAX = 80;
/** `max_invoke_depth` range (0001 check). */
const INVOKE_DEPTH_MIN = 1;
const INVOKE_DEPTH_MAX = 50;
/** Upper bound on `base`, `base-2`, … attempts before giving up with `slug_taken`. */
const MAX_SLUG_ATTEMPTS = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** The three system roles of every workspace (same names and descriptions as the seed). `member` holds nothing. */
const SYSTEM_ROLES = [
  { key: 'owner', name: 'Owner', description: 'Holds every permission; exactly one per workspace', position: 0 },
  { key: 'admin', name: 'Admin', description: 'Holds every permission', position: 1 },
  { key: 'member', name: 'Member', description: 'Holds the permissions the workspace gives it', position: 2 },
] as const;

const TIME_ZONES: ReadonlySet<string> = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);

/**
 * An IANA zone known to the runtime: in `Intl.supportedValuesOf('timeZone')` (plus `UTC`), directly or through its
 * canonical name (ICU lists `Asia/Calcutta`, not the current `Asia/Kolkata`; both are accepted).
 */
export function isTimeZone(tz: string): boolean {
  if (TIME_ZONES.has(tz)) return true;
  try {
    return TIME_ZONES.has(new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone);
  } catch {
    return false;
  }
}

/** Domains as stored (lower-cased, without `@`, deduplicated, in first-seen order). */
function normalizeDomains(domains: readonly string[]): string[] {
  return [...new Set(domains.map((d) => d.trim().toLowerCase().replace(/^@+/, '')))];
}

/**
 * `UpdateWorkspaceRequest` plus the server-side limits the frozen schema leaves open: name ≤ 80, slug shape (1–48
 * `[a-z0-9-]`, not UUID-shaped), domains, `settings.timezone` a known IANA zone, `maxInvokeDepth` 1–50. Failures are
 * 422 `validation_failed` through the zod pipe.
 */
export const UpdateWorkspaceBodySchema = UpdateWorkspaceRequestSchema.superRefine((v, ctx) => {
  if (v.name !== undefined && v.name.length > WORKSPACE_NAME_MAX) ctx.addIssue({ code: 'custom', path: ['name'], message: `At most ${WORKSPACE_NAME_MAX} characters` });
  if (v.slug !== undefined && !isSlug(v.slug)) {
    ctx.addIssue({ code: 'custom', path: ['slug'], message: 'Use 1–48 lowercase letters, digits or dashes (not an id)' });
  }
  if (v.allowedEmailDomains !== undefined) {
    normalizeDomains(v.allowedEmailDomains).forEach((d, i) => {
      if (!DOMAIN_RE.test(d)) ctx.addIssue({ code: 'custom', path: ['allowedEmailDomains', i], message: 'Not an email domain' });
    });
  }
  // CE-M1: the migration window is its own owner-only table; no settings key may open it
  if (v.settings !== undefined && 'migration' in v.settings) ctx.addIssue({ code: 'custom', path: ['settings', 'migration'], message: 'Not a workspace setting' });
  const tz = v.settings?.timezone;
  if (tz !== undefined && !isTimeZone(tz)) ctx.addIssue({ code: 'custom', path: ['settings', 'timezone'], message: 'Unknown time zone' });
  if (v.maxInvokeDepth !== undefined && (v.maxInvokeDepth < INVOKE_DEPTH_MIN || v.maxInvokeDepth > INVOKE_DEPTH_MAX)) {
    ctx.addIssue({ code: 'custom', path: ['maxInvokeDepth'], message: `Between ${INVOKE_DEPTH_MIN} and ${INVOKE_DEPTH_MAX}` });
  }
});

const WORKSPACE_COLUMNS = sql`id, name, slug, owner_id as "ownerId", allowed_email_domains as "allowedEmailDomains",
  default_role_keys as "defaultRoleKeys", settings, max_invoke_depth as "maxInvokeDepth"`;

const isKeyConflict = (e: unknown): boolean => isPgError(e) && e.code === '23505' && e.constraint === 'workspaces_key_key';

const isSlugConflict = (e: unknown): boolean => isPgError(e) && e.code === '23505' && e.constraint === 'workspaces_slug_key';

const sameArray = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Workspaces (spec §5.2): create with the `data_<ws>` schema, settings update, ownership transfer, quotas. */
@Injectable()
export class WorkspacesService {
  readonly #logger = new Logger(WorkspacesService.name);

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly permissions: PermissionService,
    private readonly tables: TablesService,
    @Inject(ENV) private readonly env: Env,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
    private readonly realtime: RealtimeAccess,
  ) {}

  /** The caller's workspaces where the membership is active, by name. */
  async list(actor: Actor, requestId: string): Promise<WorkspaceSummaryDTO[]> {
    return this.db.withUser(actor, requestId, async (tx) => {
      const r = await sql<WorkspaceSummaryDTO>`
        select w.id, w.name, w.slug, m.role, w.status
        from public.workspaces w
        join public.workspace_members m on m.workspace_id = w.id
        where m.user_id = ${actor.userId}::uuid and m.status = 'active' and w.status <> 'deleting'
        order by w.name, w.id`.execute(tx);
      return r.rows;
    });
  }

  /** The caller's membership in the resolved workspace, with effective permissions (`PermissionService.permissionsIn`). */
  async me(ctx: TenantContext): Promise<MeDTO> {
    // (Track X) a break-glass reader is no member: no role, no permissions, and the grant they are reading under
    const bg = ctx.actor.breakGlass;
    if (bg) {
      return {
        workspaceId: ctx.workspaceId,
        userId: ctx.actor.userId as string,
        role: 'member',
        roles: [],
        permissions: [],
        attributes: {},
        breakGlass: { grantId: bg.grantId, expiresAt: bg.expiresAt, includeHidden: bg.includeHiddenState },
      };
    }
    return this.db.withTenant(ctx, async (tx) => {
      const m = await readMembershipIn(tx, ctx.workspaceId, ctx.actor.userId);
      if (m?.status !== 'active' || !m.role) throw new PlatformError('not_found', 'Not found');
      return {
        workspaceId: ctx.workspaceId,
        userId: ctx.actor.userId as string,
        role: m.role as BaseRole,
        roles: [m.role, ...(m.role_keys ?? [])],
        permissions: await this.permissions.permissionsIn(tx, ctx),
        attributes: m.attributes ?? {},
        ...(m.ws_status ? { workspaceStatus: m.ws_status } : {}),
        ...(await this.#configLock(tx, ctx.workspaceId)),
      };
    });
  }

  /**
   * What the banner of a locked workspace says (config as code): the commit of the last applied deployment and, while a break-glass window runs, when it ends and
   * the name of the owner who opened it (the name only, never the reason). Nothing while the workspace is open.
   */
  async #configLock(tx: Transaction<DB>, ws: string): Promise<{ configLock?: NonNullable<MeDTO['configLock']> }> {
    const w = (await sql<{ mode: string; until: Date | null }>`select config_mode as mode, config_unlocked_until as until from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0];
    const mode = ConfigModeEnum.safeParse(w?.mode);
    if (!w || !mode.success) throw new PlatformError('internal', 'The workspace has no valid config mode'); // never reported as "open"
    if (mode.data === 'open') return {};
    const commit = (await sql<{ commit: string | null }>`select commit from public.config_deployments where workspace_id = ${ws}::uuid and result = 'applied' order by started_at desc limit 1`.execute(tx)).rows[0]?.commit ?? null;
    const open = w.until !== null && w.until.getTime() > Date.now();
    const by = open
      ? (await sql<{ name: string | null }>`
          select coalesce(nullif(p.full_name, ''), 'An owner') as name from public.audit_log a left join public.profiles p on p.id = a.actor_id
          where a.workspace_id = ${ws}::uuid and a.action = 'config.unlock' order by a.id desc limit 1`.execute(tx)).rows[0]?.name ?? 'An owner'
      : null;
    return { configLock: { mode: 'locked', commit, unlockedUntil: open ? w.until!.toISOString() : null, unlockedBy: by } };
  }

  /**
   * `POST /v1/workspaces`: one transaction as the caller: the workspace (UUIDv7 id, first free slug `base`, `base-2`,
   * …), the owner membership, the three system roles, default quotas and the `data_<ws>` schema. Any failure (the
   * schema included) rolls everything back. Not audited (`workspace.create` is not a spec action).
   */
  async create(actor: Actor, name: string): Promise<WorkspaceDTO> {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > WORKSPACE_NAME_MAX) {
      throw new PlatformError('validation_failed', `The name must be 1–${WORKSPACE_NAME_MAX} characters.`, { field: 'name' });
    }
    if (actor.kind !== 'user' || !actor.userId) throw new PlatformError('unauthenticated', 'Sign in required');
    const userId = actor.userId;
    return this.db.withUser(actor, getRequestContext().requestId, async (tx) => {
      const ws = await this.#insertWithFreeSlug(tx, uuidv7(), trimmed, userId);
      // members_bootstrap_owner (0005) admits exactly this row; from here on the tenant wall lets the owner in.
      await sql`insert into public.workspace_members (workspace_id, user_id, role) values (${ws.id}::uuid, ${userId}::uuid, 'owner')`.execute(tx);
      for (const r of SYSTEM_ROLES) {
        await sql`insert into public.workspace_roles (workspace_id, key, name, description, permissions, is_system, position)
                  values (${ws.id}::uuid, ${r.key}, ${r.name}, ${r.description}, '{}', true, ${r.position})`.execute(tx);
      }
      await sql`insert into public.workspace_quotas (workspace_id) values (${ws.id}::uuid)`.execute(tx);
      await this.tables.createWorkspaceSchema(tx, ws.id);
      return ws;
    });
  }

  /**
   * The caller cannot see other tenants' workspaces (RLS), so taken slugs are found by the unique index itself:
   * `insert … on conflict (slug) do nothing` tries `base`, `base-2`, … until a row is inserted. Race-safe (the index
   * arbiter decides) and leaks nothing beyond "this slug is taken", which `PATCH`'s `slug_taken` reveals anyway.
   * The immutable `key` (schema `data_<key>`) is derived from the slug: a clash on `workspaces_key_key` (the slug
   * arbiter runs first, so only a free slug can reach it) is rolled back to a savepoint and the next key candidate is
   * tried (`base_2`, … `base_<8hex>`, `w_<32hex>`). A key clash is never an error and never visible to the caller.
   */
  async #insertWithFreeSlug(tx: Transaction<DB>, id: string, name: string, ownerId: string): Promise<WorkspaceDTO> {
    const base = slugify(name);
    for (let n = 1; n <= MAX_SLUG_ATTEMPTS; n++) {
      const slug = slugCandidate(base, n);
      if (!isSlug(slug)) continue;
      for (const key of keyCandidates(slug, id)) {
        await sql`savepoint wk`.execute(tx);
        try {
          const r = await sql<WorkspaceDTO>`
            insert into public.workspaces (id, name, slug, key, owner_id)
            values (${id}::uuid, ${name}, ${slug}, ${key}, ${ownerId}::uuid)
            on conflict (slug) do nothing
            returning ${WORKSPACE_COLUMNS}`.execute(tx);
          await sql`release savepoint wk`.execute(tx);
          if (r.rows[0]) return r.rows[0];
          break; // the slug is taken: the next slug, whatever the key would have been
        } catch (e) {
          if (!isKeyConflict(e)) throw e;
          await sql`rollback to savepoint wk`.execute(tx);
          await sql`release savepoint wk`.execute(tx);
        }
      }
    }
    throw new PlatformError('slug_taken', 'No free slug for this name; pick another name.');
  }

  /**
   * `PATCH /v1/workspaces/:ws` (`manage_workspace`, checked by the route): only the listed fields; domains stored
   * lower-cased without `@`; `settings` is a **shallow merge** into the stored settings (keys other tracks own, e.g.
   * `demoSeed`, `bulkSeed`, `businessHours`, survive a partial update; `branding` is replaced as a whole, so omitting a field clears it); newly added `defaultRoleKeys` pass rules 3 and 1.
   * Audited `workspace.update {changed}` (fields whose value changed) in the same transaction.
   */
  async update(ctx: TenantContext, body: UpdateWorkspaceRequest): Promise<WorkspaceDTO> {
    const { dto, post } = await this.db.withTenant(ctx, (tx) => this.updateSettingsInTx(tx, ctx, body));
    await runPostCommit(post);
    return dto;
  }

  /**
   * Transaction-composable `update` (the settings and every other field `PATCH /v1/workspaces/:ws` takes: one statement writes them together, so
   * the helper takes the whole `UpdateWorkspaceRequest`): inside the caller's transaction, NO permission check (the route checks
   * `manage_workspace`; a caller of this helper must have checked it). Every guard still runs with the same errors and audit rows:
   * `#assertDefaultRoles` (rules 1 and 3, against the caller's own membership, so a non-user actor is refused with
   * `forbidden` when `defaultRoleKeys` gains a role; config apply runs as a real admin user), `#mfaPolicyChange` (needs an `aal2` session in the request
   * context), the k_min floor (owner or admin only), the platform-host denial and slug uniqueness. Lock order: the workspace row FIRST, before it is read: `for no key update` (the same strength as the roles and attributes helpers, so a composed transaction does not upgrade its lock and wait for the key-share lock of a concurrent child insert such as an invitation accept; two updates still serialise on it), but `for update` from the start when the body carries a slug (as the public `update` always did: `slug` is a key column, so the UPDATE that changes it would otherwise upgrade the lock and deadlock with a key-share holder that waits on us, e.g. `private.workspace_key_create`). A composed transaction that changes the slug should therefore do it FIRST. The statement names `slug` in its SET list only when it changes (Postgres takes the full lock only if a key column's value changes); roles and attributes rows (by key) belong after it, then data_tables -> modules -> workflow_versions -> workflows ->
   * transitions -> reports. The floor rebuild is a job row written in this transaction, so there is no post-commit work today: `post` is empty and
   * exists for the shared shape.
   */
  async updateSettingsInTx(tx: Transaction<DB>, ctx: TenantContext, body: UpdateWorkspaceRequest): Promise<{ dto: WorkspaceDTO; post: PostCommit[] }> {
    assertTxWorkspace(tx, ctx);
    const current = await this.#lock(tx, ctx.workspaceId, body.slug !== undefined ? 'update' : 'no key update');
    const set: Record<string, unknown> = {};
    const changed: string[] = [];
    let floorChange: { before: number; after: number } | undefined;
    let policyChange: { before: string[]; after: string[] } | undefined;
    const next = <K extends keyof WorkspaceDTO>(field: K, value: WorkspaceDTO[K], same: boolean) => {
      if (same) return;
      set[field] = value;
      changed.push(field);
    };
    if (body.name !== undefined) next('name', body.name, body.name === current.name);
    if (body.slug !== undefined) next('slug', body.slug, body.slug === current.slug);
    if (body.allowedEmailDomains !== undefined) {
      const domains = normalizeDomains(body.allowedEmailDomains);
      next('allowedEmailDomains', domains, sameArray(domains, current.allowedEmailDomains));
    }
    if (body.defaultRoleKeys !== undefined) {
      const keys = [...new Set(body.defaultRoleKeys)];
      const added = keys.filter((k) => !current.defaultRoleKeys.includes(k));
      if (added.length > 0) {
        await this.#assertDefaultRoles(tx, ctx, added);
      }
      next('defaultRoleKeys', keys, sameArray(keys, current.defaultRoleKeys));
    }
    if (body.settings !== undefined) {
      // `settings.configPolicy` holds the config-as-code policy (four-eyes, open mode): the guard of config apply. It changes only through
      // `PUT /v1/workspaces/:ws/config/policy` (session only, audited), never through this update, and so never through a config apply.
      if (Object.hasOwn(body.settings, 'configPolicy')) {
        throw new PlatformError('forbidden', 'The config policy has its own route.', { reason: 'config_policy_key', key: 'settings.configPolicy' });
      }
      const host = body.settings.branding?.host;
      if (host !== undefined && host !== current.settings.branding?.host && platformHostDenied(host, [this.env.BUILDER_URL, this.env.OPS_URL, this.env.ADMIN_URL, this.env.PLATFORM_PUBLIC_URL, this.env.STORAGE_PUBLIC_URL])) {
        throw new PlatformError('validation_failed', 'That host belongs to the platform.', { fields: [{ path: ['settings', 'branding', 'host'], message: 'Not available as a login host' }] });
      }
      // `branding: null` clears the theme: stored as `{}` ("no theme" to every reader), never as JSON null
      const { branding, ...rest } = body.settings;
      const merged: WorkspaceSettings = { ...current.settings, ...rest, ...(branding !== undefined ? { branding: branding ?? {} } : {}) };
      if (body.settings.mfaRequiredRoles !== undefined) {
        const change = await this.#mfaPolicyChange(tx, ctx, current.settings.mfaRequiredRoles ?? [], body.settings.mfaRequiredRoles);
        merged.mfaRequiredRoles = change.after;
        policyChange = change.audit;
      }
      // `reports` merges key by key (the flag and the k_min floor are set separately); only an owner or admin moves the floor
      if (body.settings.reports !== undefined) {
        merged.reports = { ...current.settings.reports, ...body.settings.reports };
        const floorBefore = current.settings.reports?.kMinFloor ?? REPORT_LIMITS.kMinFloor;
        const floorAfter = merged.reports.kMinFloor ?? REPORT_LIMITS.kMinFloor;
        if (floorAfter !== floorBefore) {
          if (!ctx.actor.roles.includes('owner') && !ctx.actor.roles.includes('admin')) throw new PlatformError('forbidden', 'Only an owner or admin can change the minimum group size for report overrides.');
          floorChange = { before: floorBefore, after: floorAfter };
        }
      }
      next('settings', merged, JSON.stringify(merged) === JSON.stringify(current.settings));
    }
    if (body.maxInvokeDepth !== undefined) next('maxInvokeDepth', body.maxInvokeDepth, body.maxInvokeDepth === current.maxInvokeDepth);
    if (changed.length === 0) return { dto: current, post: [] };
    // a login host is inert until verified (DNS proof, a follow-up): any change of host clears the flag
    const hostChanged = set.settings !== undefined && (set.settings as WorkspaceSettings).branding?.host !== current.settings.branding?.host;

    let updated: WorkspaceDTO;
    try {
      updated = (
        await sql<WorkspaceDTO>`
          update public.workspaces set
            name = coalesce(${set.name ?? null}::text, name),
            ${set.slug === undefined ? sql`` : sql`slug = ${set.slug as string}::text,`}
            allowed_email_domains = coalesce(${set.allowedEmailDomains ?? null}::text[], allowed_email_domains),
            default_role_keys = coalesce(${set.defaultRoleKeys ?? null}::text[], default_role_keys),
            settings = coalesce(${set.settings === undefined ? null : JSON.stringify(set.settings)}::jsonb, settings),
            branding_host_verified = branding_host_verified and ${!hostChanged},
            branding_host_misses = case when ${hostChanged} then 0 else branding_host_misses end,
            branding_host_checked_at = case when ${hostChanged} then now() else branding_host_checked_at end,
            max_invoke_depth = coalesce(${set.maxInvokeDepth ?? null}::int, max_invoke_depth)
          where id = ${ctx.workspaceId}::uuid
          returning ${WORKSPACE_COLUMNS}`.execute(tx)
      ).rows[0] as WorkspaceDTO;
    } catch (e) {
      if (isSlugConflict(e)) throw new PlatformError('slug_taken', 'That slug is already taken.', { slug: body.slug });
      throw e;
    }
    if (hostChanged) await sql`delete from public.workspace_host_challenges where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx); // a new host gets a new challenge
    await this.audit.write(tx, ctx, { action: 'workspace.update', targetType: 'workspace', targetId: ctx.workspaceId, data: { changed, ...(set.settings !== undefined && JSON.stringify(current.settings.branding) !== JSON.stringify((set.settings as WorkspaceSettings).branding) ? { branding: { before: current.settings.branding ?? null, after: (set.settings as WorkspaceSettings).branding ?? null } } : {}) } });
    if (policyChange) await this.audit.write(tx, ctx, { action: 'workspace.mfa_policy_changed', targetType: 'workspace', targetId: ctx.workspaceId, data: policyChange });
    if (floorChange) {
      await this.audit.write(tx, ctx, { action: 'workspace.k_min_floor.changed', targetType: 'workspace', targetId: ctx.workspaceId, data: floorChange });
      await startFloorRebuild(tx, this.jobs, ctx.workspaceId, ctx.actor.userId); // the floor is baked into every overridden report's built view: one paged job
    }
    return { dto: updated, post: [] };
  }

  /**
   * (SP1-01c) A change to `settings.mfaRequiredRoles`: known role keys only (stale ones already stored may be dropped
   * silently), at most {@link MFA_POLICY_MAX_ROLES}; the caller must hold an `aal2` session; and it must not lock out the
   * caller or the owner (a covered member with no second factor), who could not get back in to fix it.
   */
  async #mfaPolicyChange(tx: Transaction<DB>, ctx: TenantContext, stored: readonly string[], submitted: readonly string[]) {
    const known = await knownRoleKeys(tx, ctx.workspaceId);
    const { kept: before } = normalizePolicyRoles(stored, known);
    const { kept: after, unknown } = normalizePolicyRoles(submitted, known);
    const fresh = unknown.filter((k) => !stored.includes(k));
    if (fresh.length > 0 || after.length > MFA_POLICY_MAX_ROLES) {
      throw new PlatformError('validation_failed', fresh.length > 0 ? 'Unknown role.' : `At most ${MFA_POLICY_MAX_ROLES} roles.`, {
        fields: [{ path: ['settings', 'mfaRequiredRoles'], message: fresh.length > 0 ? `Unknown role: ${fresh.join(', ')}` : `At most ${MFA_POLICY_MAX_ROLES} roles` }],
      });
    }
    const changed = after.length !== before.length || after.some((k) => !before.includes(k));
    // the stored array also moves when only stale keys are dropped: audited, but no step-up (the effective policy is the same)
    const audit = sameArray(stored, after) ? undefined : { before: [...stored], after };
    if (!changed) return { audit, after };
    const aal = getRequestContext().jwt?.aal;
    if (aal !== 'aal2') {
      const on = (await sql<{ on: boolean }>`select private.caller_has_two_factor() as "on"`.execute(tx)).rows[0]?.on === true;
      throw new PlatformError('mfa_required', 'A second factor is required to change the second-factor policy.', { reason: on ? 'verify' : 'enrol' });
    }
    const pending = pendingMembers(after, await readPolicyMembers(tx, ctx.workspaceId));
    const self = pending.find((m) => m.userId === ctx.actor.userId);
    const owner = pending.find((m) => m.role === 'owner');
    if (self || owner) {
      throw new PlatformError('validation_failed', self ? 'This would lock you out: you have no second factor yet.' : 'This would lock out the owner: they have no second factor yet.', {
        reason: self ? 'would_lock_out_caller' : 'would_lock_out_owner',
        fields: [{ path: ['settings', 'mfaRequiredRoles'], message: self ? 'You must enrol a second factor first' : 'The owner must enrol a second factor first' }],
      });
    }
    return { audit, after };
  }

  /** `GET …/mfa-policy`: who the policy covers and who has not enrolled. `manage_workspace` or `manage_members`. */
  async mfaPolicy(ctx: TenantContext): Promise<MfaPolicyDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const held = await this.permissions.permissionsIn(tx, ctx);
      if (!held.includes('manage_workspace') && !held.includes('manage_members')) {
        throw new PlatformError('missing_permission', 'You need the "manage_members" permission for this.', { permission: 'manage_members' });
      }
      const ws = (await sql<{ roles: string[] }>`select array(select jsonb_array_elements_text(settings->'mfaRequiredRoles')) as roles from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0];
      const known = await knownRoleKeys(tx, ctx.workspaceId);
      const requiredRoles = normalizePolicyRoles(ws?.roles ?? [], known).kept;
      const covered = (await readPolicyMembers(tx, ctx.workspaceId)).filter((m) => policyCovers(requiredRoles, [m.role, ...m.roleKeys]));
      const pending = covered.filter((m) => !m.enabled).map((m) => ({ userId: m.userId, role: m.role }));
      return { requiredRoles, memberCount: covered.length, enrolledCount: covered.length - pending.length, pending };
    });
  }

  /** Rule 3 (no system keys, known keys) then rule 1 (non-admins hand out only roles within their permissions). */
  async #assertDefaultRoles(tx: Transaction<DB>, ctx: TenantContext, added: string[]): Promise<void> {
    const roles = (
      await sql<RoleDTO>`
        select key, name, description, permissions, is_system as "isSystem", position, member_scope as "memberScope"
        from public.workspace_roles where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)
    ).rows;
    assertCustomKeys(added, roles);
    // SP-CB-09: a default role is handed to every self-service joiner, so it can never carry the unmask permission
    if (roles.some((r) => added.includes(r.key) && r.permissions.includes('unmask_data'))) {
      throw new PlatformError('forbidden', "A default role can't carry the unmask permission.", { reason: 'default_role_unmask' });
    }
    const caller = memberAuthOf(ctx);
    if (!caller) throw new PlatformError('forbidden', 'Not allowed');
    const held: PermissionKey[] = await this.permissions.permissionsIn(tx, ctx);
    assertGrantableRoles(caller, held, added, roles);
    assertNoManageMembersRole(callerMemberScope(caller, roles), added, roles);
  }

  /**
   * `POST /v1/workspaces/:ws/transfer-ownership` (owner only): the target must be an active member other than the
   * caller. Three updates in one transaction, ordered for the partial unique "one owner per workspace": old owner →
   * admin first (zero owners for a moment, never two), then target → owner, then `workspaces.owner_id`. The workspace
   * row is locked first, so concurrent transfers serialise. Audited `workspace.transfer {from, to}`.
   */
  async transferOwnership(ctx: TenantContext, targetUserId: string): Promise<WorkspaceDTO> {
    const caller = memberAuthOf(ctx);
    if (caller?.role !== 'owner') throw new PlatformError('forbidden', 'Only the owner can transfer ownership.');
    const target = targetUserId.toLowerCase();
    if (!UUID_RE.test(target)) throw new PlatformError('validation_failed', 'userId must be a user id.', { field: 'userId' });
    if (target === caller.userId.toLowerCase()) throw new PlatformError('validation_failed', 'You already own this workspace.', { field: 'userId' });
    return this.db.withTenant(ctx, async (tx) => {
      const current = await this.#lock(tx, ctx.workspaceId);
      if (current.ownerId !== caller.userId) throw new PlatformError('forbidden', 'Only the owner can transfer ownership.');
      // `for update`, in the same lock order MembersService uses (workspace row already locked above, this
      // membership row next): a concurrent `members …/status` suspension (which also locks this row) must
      // serialise with this read, so the check below never runs against a row a suspension is mid-flight on.
      const t = await sql<{ status: string }>`
        select status from public.workspace_members
        where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${target}::uuid
        for update`.execute(tx);
      if (t.rows[0]?.status !== 'active') {
        throw new PlatformError('not_active_member', 'The new owner must be an active member of this workspace.', { userIds: [target] });
      }
      await sql`update public.workspace_members set role = 'admin'
                where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${caller.userId}::uuid`.execute(tx);
      await sql`update public.workspace_members set role = 'owner'
                where workspace_id = ${ctx.workspaceId}::uuid and user_id = ${target}::uuid`.execute(tx);
      const updated = (
        await sql<WorkspaceDTO>`update public.workspaces set owner_id = ${target}::uuid where id = ${ctx.workspaceId}::uuid
                                returning ${WORKSPACE_COLUMNS}`.execute(tx)
      ).rows[0] as WorkspaceDTO;
      await this.audit.write(tx, ctx, {
        action: 'workspace.transfer',
        targetType: 'workspace',
        targetId: ctx.workspaceId,
        data: { from: caller.userId, to: target },
      });
      return updated;
    });
  }

  /**
   * `POST /v1/workspaces/:ws/delete` (owner only, SP-CB-07): a soft delete. The workspace row is locked, then: not the owner → 403 `forbidden`
   * (audited denied by the route), `confirmKey` not the workspace key → `confirmation_mismatch`, not `active` or a run still `running` → 409
   * `conflict` with a `reason`. `private.owner_delete_workspace` then revokes every active API key, sets `status = 'deleting'` (every member
   * and key gets 404 from then on; nothing is removed) with `purge_after` = now + `WORKSPACE_OWNER_DELETE_RETENTION`, or infinity when unset,
   * and writes the `workspace.owner_delete` audit rows (the platform one outlives the purge). The helper re-checks the owner itself.
   */
  async ownerDelete(ctx: TenantContext, body: OwnerDeleteWorkspaceRequest): Promise<OwnerDeleteWorkspaceResult> {
    const caller = memberAuthOf(ctx);
    if (caller?.role !== 'owner') throw new PlatformError('forbidden', 'Only the owner can delete the workspace.');
    const result = await this.db.withTenant(ctx, async (tx) => {
      const current = (await sql<{ ownerId: string; key: string; status: string }>`select owner_id as "ownerId", key, status from public.workspaces where id = ${ctx.workspaceId}::uuid for update`.execute(tx)).rows[0];
      if (!current) throw new PlatformError('not_found', 'Not found');
      if (current.ownerId !== caller.userId) throw new PlatformError('forbidden', 'Only the owner can delete the workspace.');
      if (body.confirmKey !== current.key) return 'mismatch' as const;
      if (current.status !== 'active') throw new PlatformError('conflict', 'This workspace cannot be deleted in its current state.', { reason: 'workspace_not_active' });
      const running = (await sql<{ n: number }>`select count(*)::int as n from public.workflow_runs where workspace_id = ${ctx.workspaceId}::uuid and status = 'running'`.execute(tx)).rows[0].n;
      if (running > 0) throw new PlatformError('conflict', 'Cancel or finish the running workflow runs before deleting the workspace.', { reason: 'runs_active', runs: running });
      const retention = this.env.WORKSPACE_OWNER_DELETE_RETENTION;
      const done = (
        await sql<{ r: { revokedKeys: number } }>`
          select private.owner_delete_workspace(${ctx.workspaceId}::uuid, ${body.confirmKey}, ${retention === undefined ? null : sql`make_interval(secs => ${retention}::int)`}, ${body.reason ?? null}, ${ctx.requestId}) as r`.execute(tx)
      ).rows[0].r;
      return { id: ctx.workspaceId, status: 'deleting' as const, revokedKeys: done.revokedKeys };
    });
    if (result === 'mismatch') {
      // the refusal is recorded on the platform side (the workspace audit log is purged with the workspace); what was typed is never stored
      await this.db.withTenant(ctx, async (tx) => {
        await sql`select private.owner_delete_denied(${ctx.workspaceId}::uuid, 'confirmation_mismatch', ${ctx.requestId})`.execute(tx);
      });
      throw new PlatformError('confirmation_mismatch', 'The confirmation does not match the workspace key.');
    }
    // open sockets leave the rooms now, not at the next 5-minute sweep (the members no longer pass the check)
    // the delete is committed: a failing recheck must not turn it into a 500 (the 5-minute sweep removes the sockets later)
    try {
      await this.realtime.recheck(ctx.workspaceId);
    } catch (e) {
      this.#logger.warn(`realtime recheck after the owner delete of ${ctx.workspaceId} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return result;
  }

  /**
   * `GET /v1/workspaces/:ws` (`@TenantWorkspace`, checked by the route): any active member, by id or slug, incl.
   * `settings`. Human decision 2026-09-28 (S's stress runner and I's demo seeder use this instead of reading
   * `public.workspaces` directly). Not audited (a read).
   */
  async get(ctx: TenantContext): Promise<WorkspaceDTO> {
    const row = await this.db.withTenant(ctx, async (tx) =>
      (await sql<WorkspaceDTO>`select ${WORKSPACE_COLUMNS} from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0],
    );
    if (!row) throw new PlatformError('not_found', 'Not found');
    return row;
  }

  /** `GET /v1/workspaces/:ws/quotas` (`manage_workspace`, checked by the route). */
  async quotas(ctx: TenantContext): Promise<WorkspaceQuotasDTO> {
    const row = await this.db.withTenant(ctx, async (tx) =>
      (
        await sql<WorkspaceQuotasDTO>`
          select rows_per_day as "rowsPerDay", max_syncs as "maxSyncs", runs_per_hour as "runsPerHour"
          from public.workspace_quotas where workspace_id = ${ctx.workspaceId}::uuid`.execute(tx)
      ).rows[0],
    );
    if (!row) throw new PlatformError('not_found', 'Not found');
    return row;
  }

  /** The workspace row, read and locked at the strength asked: `update` (transfer of ownership) or `no key update` (settings). */
  async #lock(tx: Transaction<DB>, ws: string, mode: 'update' | 'no key update' = 'update'): Promise<WorkspaceDTO> {
    const row = (
      mode === 'update'
        ? await sql<WorkspaceDTO>`select ${WORKSPACE_COLUMNS} from public.workspaces where id = ${ws}::uuid for update`.execute(tx)
        : await sql<WorkspaceDTO>`select ${WORKSPACE_COLUMNS} from public.workspaces where id = ${ws}::uuid for no key update`.execute(tx)
    ).rows[0];
    if (!row) throw new PlatformError('not_found', 'Not found');
    return row;
  }
}
