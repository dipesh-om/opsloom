import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { type Actor, getRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { policyCovers } from '../access/mfa-policy';

// 02-interfaces.md §3 TenantModule

export const TENANT_ENTITIES = [
  'workspace', 'module', 'table', 'column', 'view', 'workflow', 'workflow_version', 'state', 'transition', 'emitter',
  'timer', 'invoker', 'run', 'job', 'form', 'form_version', 'function', 'function_version', 'connector', 'operation',
  'inflow_connection', 'inflow_sync', 'inflow_run', 'comment', 'attachment', 'notification', 'table_workflow', 'rule',
  'rule_version', 'report',
] as const;
export type TenantEntity = (typeof TENANT_ENTITIES)[number];

/**
 * The tenant table (02 §2) holding each entity; `resolveFrom` reads its `workspace_id` by `id` through
 * `private.entity_workspace(table, id)`, whose allow-list must list every value here except `workspaces`.
 * `workspace` is special-cased (`resolveWorkspace`): the workspaces table is keyed by `id` itself.
 */
export const ENTITY_TABLES = {
  workspace: 'workspaces',
  module: 'modules',
  table: 'data_tables',
  column: 'data_columns',
  view: 'table_views',
  workflow: 'workflows',
  workflow_version: 'workflow_versions',
  state: 'states',
  transition: 'transitions',
  emitter: 'emitters',
  timer: 'state_timers',
  invoker: 'invokers',
  run: 'workflow_runs',
  job: 'jobs',
  form: 'forms',
  form_version: 'form_versions',
  function: 'functions',
  function_version: 'function_versions',
  connector: 'connectors',
  operation: 'connector_operations',
  inflow_connection: 'inflow_connections',
  inflow_sync: 'inflow_syncs',
  inflow_run: 'inflow_runs',
  comment: 'row_comments',
  attachment: 'row_attachments',
  notification: 'notifications',
  table_workflow: 'table_workflows',
  rule: 'rules',
  rule_version: 'rule_versions',
  report: 'reports',
} as const satisfies Record<TenantEntity, keyof DB>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Workspace slugs (and anything else) longer than this can't exist; refuse before querying. */
const MAX_SEGMENT = 200;

/** The authenticated user actor of the current request, or `unauthenticated`. */
export function requireUserActor(): Actor {
  const actor = getRequestContext().actor;
  if (!actor || actor.kind !== 'user' || !actor.userId) throw new PlatformError('unauthenticated', 'Sign in required');
  return actor;
}

@Injectable()
export class TenantService {
  constructor(private readonly db: DbService) {}

  /**
   * Workspace id for an id-or-slug route segment. `not_found` unless the caller has a membership (active or suspended)
   * there: `private.resolve_workspace` is security definer, so a suspended member still resolves and TenantGuard can
   * answer `suspended` instead of `not_found`.
   */
  async resolveWorkspace(segment: string): Promise<string> {
    const actor = requireUserActor();
    if (!segment || segment.length > MAX_SEGMENT) throw notFound();
    const id = await this.db.withUser(actor, getRequestContext().requestId, (tx) => resolveWorkspaceIn(tx, segment));
    if (!id) throw notFound();
    return id;
  }

  /**
   * Workspace id of an entity by its id: missing, or in a workspace where the caller has no membership → `not_found`.
   * Like `resolveWorkspace`, a suspended member still resolves (security-definer `private.entity_workspace`), so
   * TenantGuard answers `suspended` on entity routes too.
   */
  async resolveFrom(kind: TenantEntity, id: string): Promise<string> {
    if (kind === 'workspace') return this.resolveWorkspace(id);
    const actor = requireUserActor();
    if (!UUID_RE.test(id)) throw notFound();
    const ws = await this.db.withUser(actor, getRequestContext().requestId, (tx) => resolveEntityIn(tx, kind, id));
    if (!ws) throw notFound();
    return ws;
  }
}

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

/** `private.resolve_workspace(segment)` inside a caller-owned transaction (TenantGuard batches it with the membership read). */
export async function resolveWorkspaceIn(tx: Transaction<DB>, segment: string): Promise<string | null> {
  if (!segment || segment.length > MAX_SEGMENT) return null;
  const r = await sql<{ id: string | null }>`select private.resolve_workspace(${segment}) as id`.execute(tx);
  return r.rows[0]?.id ?? null;
}

/**
 * `private.entity_workspace(table, id)` inside a caller-owned transaction: the entity's `workspace_id` when the caller
 * has a membership (active or suspended) there, else null.
 */
export async function resolveEntityIn(tx: Transaction<DB>, kind: Exclude<TenantEntity, 'workspace'>, id: string): Promise<string | null> {
  if (!UUID_RE.test(id)) return null;
  const r = await sql<{ id: string | null }>`select private.entity_workspace(${ENTITY_TABLES[kind]}, ${id}::uuid) as id`.execute(tx);
  return r.rows[0]?.id ?? null;
}

/** The caller's standing in one workspace, as `readMembershipIn` reads it. */
export interface Membership {
  status: 'active' | 'suspended' | null;
  role: string | null;
  role_keys: string[] | null;
  attributes: Record<string, unknown> | null;
  /** (Track X) the workspace's lifecycle status and reason; null for a caller who cannot read the workspace row */
  ws_status: 'active' | 'suspended' | 'deleting' | null;
  ws_reason: string | null;
  /** (SP1-01c) `settings.mfaRequiredRoles` of the workspace, `[]` when unset or unreadable */
  mfa_roles: string[] | null;
}

/**
 * The ONE membership query behind every route that binds a tenant (TenantGuard, the integrations executor). `membership_status`
 * is security definer (a suspended member's own row is hidden by RLS); the details are readable only for active members, which
 * is the only case that needs them. The workspace lifecycle status rides in the same statement (the row is readable by its
 * active members).
 */
export async function readMembershipIn(tx: Transaction<DB>, ws: string, userId: string | null): Promise<Membership | undefined> {
  const m = await sql<Membership>`
    select s.status, m.role, m.role_keys, m.attributes, w.status as ws_status, w.status_reason as ws_reason,
           case when jsonb_typeof(w.settings->'mfaRequiredRoles') = 'array' then array(select jsonb_array_elements_text(w.settings->'mfaRequiredRoles')) else '{}'::text[] end as mfa_roles
    from (select private.membership_status(${ws}::uuid) as status) s
    left join public.workspace_members m on m.workspace_id = ${ws}::uuid and m.user_id = ${userId}::uuid
    left join public.workspaces w on w.id = ${ws}::uuid`.execute(tx);
  return m.rows[0];
}

/**
 * The one set of checks on a `Membership` (fail closed). Member suspended → 403 `suspended`; not an active member, or a
 * workspace that is being deleted or whose status could not be read → 404 `not_found` (deleting is checked before suspended, so
 * its members never learn more than "gone"); workspace suspended → 403 `workspace_suspended` unless `allowWhenSuspended`.
 */
export function assertMembership(m: Membership | undefined, ws: string, allowWhenSuspended: boolean): asserts m is Membership & { role: string } {
  if (m?.status === 'suspended') throw new PlatformError('suspended', 'Your membership in this workspace is suspended');
  if (m?.status !== 'active' || !m.role) throw new PlatformError('not_found', 'Not found');
  if (m.ws_status !== 'active' && m.ws_status !== 'suspended') throw new PlatformError('not_found', 'Not found'); // 'deleting', null or anything new
  if (m.ws_status === 'suspended' && !allowWhenSuspended) {
    throw new PlatformError('workspace_suspended', 'This workspace is suspended', { workspaceId: ws, reason: m.ws_reason });
  }
}

/**
 * (SP1-01c) The workspace's second-factor policy for a user whose membership was just read (`actor.roles` filled): a covered
 * member on a session below aal2 gets 403 `mfa_required` with `details {reason: 'enrol'|'verify', workspaceId}`. Shared by
 * TenantGuard and every route that builds a user's tenant context by hand (`bindWorkspace`). The reason is read after the
 * decision, so allowed requests cost nothing extra.
 */
export async function assertSecondFactor(db: DbService, actor: Actor, membership: Membership, ws: string): Promise<void> {
  const rc = getRequestContext();
  if (!policyCovers(membership.mfa_roles, actor.roles) || (rc.jwt?.aal ?? 'aal1') === 'aal2') return;
  const enrolled = await db.withUser(actor, rc.requestId, async (tx) => (await sql<{ on: boolean }>`select private.caller_has_two_factor() as "on"`.execute(tx)).rows[0]?.on === true);
  throw new PlatformError('mfa_required', 'This workspace requires a second factor.', { reason: enrolled ? 'verify' : 'enrol', workspaceId: ws });
}
