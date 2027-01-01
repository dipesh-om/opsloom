import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  hashModel, objectHash, objectId, renameHash, renderPackage, resolvePlaceholders, scanSecrets,
  type Change, type PackageModel, type RenameEntry,
} from '@wb/config-format';
import type { ApplyResultDTO, ApplyWarning, ApplyWebhook, ConfigPolicyDTO, ConfigPolicyRequest, DeploymentDTO, VerifyDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { raiseConfigIdleTimeout } from '../../../db/idle-timeout';
import { PlatformError } from '../../../common/errors';
import { runPostCommit, type PostCommit } from '../../../common/post-commit';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { AccessService } from '../../access/access.service';
import { WorkflowAccessService } from '../../access/workflow-access.service';
import { gateSchedules } from './schedules';
import { BindingsService, InvokersService, PublishService, WorkflowSamplesService, WorkflowsService } from '../../engine/engine.service';
import { FormsService } from '../../forms/forms.service';
import { FunctionsService } from '../../functions/functions.service';
import type { PrecheckedFunctionReport } from '../../functions/publish';
import { reportFailedOnInfra } from '../../functions/infra-report';
import { ReportAccessService } from '../../reports/report-access';
import { ReportsService } from '../../reports/reports.service';
import { RulesService } from '../../rules/rules.service';
import { GrantsService } from '../../access/grants.service';
import { withRole } from '../../tables/ddl/ddl-executor';
import { assertPermission } from '../../tables/permission';
import { ColumnRenameService } from '../../tables/rename-column';
import { TablesService } from '../../tables/tables.service';
import { TableCatalog } from '../../tables/table-catalog';
import { RowWriter } from '../../rows/row-writer';
import { ViewsService } from '../../tables/views/views.service';
import { writeAuditEntry } from '../../workspace/audit.service';
import { AttributesService } from '../../workspace/attributes.service';
import { RolesService } from '../../workspace/roles.service';
import { WorkspacesService } from '../../workspace/workspaces.service';
import { configAuditEntry, configGate, configWriteContext, keyCreator, type ConfigActor } from '../config-auth';
import { ConfigExportService } from '../export/config-export.service';
import { accessColumnChanges, appliedIds, assertApplicable, keepRuleDates, planApplyChanges, requiredPermissions, settleDraftOnly } from './apply-plan';
import { createApplyState } from './apply-state';
import { changesHash } from '../plan/changes';
import { parkColumn, parkedRenames } from './appliers/column';
import { functionRequest } from './appliers/function';
import { goneWithTable } from './appliers/util';
import type { ApplyEnv, ApplyServices } from './kind-applier';
import { assertPreflight } from './preflight';
import { assertIntegrationsPreflight, assertNoRestAuthPlaceholder } from './integrations-preflight';
import { ConnectorsService } from '../../integrations/connectors.service';
import { OperationsService } from '../../integrations/operations.service';
import { InflowConnectionsService } from '../../inflow/connections/connections.service';
import { InflowSyncsService } from '../../inflow/syncs/syncs.service';
import { NamedSecretsService } from '../secrets/named-secrets.service';
import { isPgError } from '../../../db/pg-errors';
import { journalSince } from '../rename-journal';
import { REGISTRY } from './registry';

/** What a test can watch (and break) in the engine. Delivered only when `NODE_ENV` is `test`. */
export type ApplyHookEvent = { point: 'applier'; change: Change } | { point: 'gated' } | { point: 'after_prepare' } | { point: 'after_appliers'; webhooks: readonly unknown[] } | { point: 'post_commit'; names: string[] };

export interface ApplyOptions {
  /** The hash of the state the plan was made against (`hashModel(renderPackage(current))`). Required for a plan-based apply. */
  planHash?: string;
  /** Kept for the plan route: no code the engine refuses with can be overridden by it (the plan service decides what `accept` may carry). */
  accept?: string[];
  /** The hash of the changes the plan reported (`changesHash`): the apply refuses (`plan_changed`) when the changes it would make now differ. */
  plannedChangesHash?: string;
  deployment: { commit?: string; environment: string };
  /** Values for `${NAME}` placeholders of the package. A placeholder in a credential field is refused whatever its value. */
  values?: Record<string, string>;
  planId?: string;
  /**
   * Runs under the apply's lock, in the apply's transaction, on the state it just read and before any applier: the plan service re-runs the data checks of the plan here
   * (what the workspace holds may have changed in the 24 hours since the plan) and throws a refusal that rolls the apply back. Never from a request body.
   */
  recheck?: (tx: Transaction<DB>, a: { current: PackageModel; desired: PackageModel; changes: Change[] }) => Promise<void>;
  /**
   * The second person of a plan-based apply (four eyes): an owner, an admin or a holder of `manage_workspace`, not the actor.
   * The plan service derives this from a server-recorded approval tied to the plan id and the plan's hashes, never from a request body: the
   * engine trusts it as given, so a caller that names its own approver would defeat four eyes.
   */
  approvedBy?: string;
}

const DEFAULT_POLICY: ConfigPolicyDTO = { fourEyes: 'strict' };
const APPLIED_KINDS = new Set(['settings', 'module', 'attribute', 'role', 'table', 'column', 'tableAccess', 'view', 'rows', 'accessTest', 'form', 'function', 'rule', 'report', 'workflow', 'connector', 'inflow']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/**
 * Whether the apply is made by an API key: such an apply never makes a change that grants, even though it acts as the key's creator. A key's
 * transaction carries no user, so the access helpers (rule 7 runs against the caller's own membership) cannot evaluate the creator; a human decides.
 */
const isKey = (actor: ConfigActor): boolean => !!actor.apiKeyId;

type Hook = ((e: ApplyHookEvent) => Promise<void>) | null;

interface DeploymentRow {
  id: string;
  plan_id: string | null;
  commit: string | null;
  environment: string;
  actor_kind: 'user' | 'api_key';
  started_at: Date;
  finished_at: Date | null;
  result: string | null;
  verify: VerifyDTO | null;
  watch: DeploymentDTO['watch'];
}

const toDto = (r: DeploymentRow): DeploymentDTO => ({
  id: r.id,
  planId: r.plan_id,
  commit: r.commit,
  environment: r.environment,
  actorKind: r.actor_kind,
  startedAt: new Date(r.started_at).toISOString(),
  finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
  result: r.result,
  verify: r.verify,
  watch: r.watch,
});

/** The code of a failure and nothing else: a platform error's code (and its `reason` when it has one), a database error's SQLSTATE, else `internal`. */
function failureCode(err: unknown): string {
  if (err instanceof PlatformError) {
    const reason = (err.details as { reason?: unknown } | undefined)?.reason;
    return typeof reason === 'string' && /^[a-z0-9_]{1,60}$/.test(reason) ? `${err.code}:${reason}` : err.code;
  }
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SQLSTATE_RE.test(code) ? code : 'internal';
}

/** What the package and the workspace say together: the read-only half of an apply, shared with the plan. */
export interface Analysis {
  resolved: PackageModel;
  desired: PackageModel;
  current: PackageModel;
  omitted: ReturnType<ConfigExportService['exportStateInTx']> extends Promise<infer R> ? (R extends { omitted: infer O } ? O : never) : never;
  inflowIds: ReadonlyMap<string, { syncId: string; connectionId: string }>;
  changes: Change[];
  paused: ApplyWarning[];
}

interface Prepared {
  actor: ConfigActor;
  /** The package as the environment lets it run (a schedule it does not run is off); what is planned and applied. */
  desired: PackageModel;
  /** The package as resolved, before the environment's schedules are applied to it (the transaction decides them again against the state it reads). */
  resolved: PackageModel;
  /** The changes the checks before the transaction were made on (the transaction plans them again, under the lock). */
  changes: Change[];
  /** The test reports of the functions the apply adds or changes, by function key (made after the checks, before the transaction). */
  prechecks: Map<string, PrecheckedFunctionReport>;
  /** The plan was made against another state: the refusals of the changes (planned for the old state) are skipped, and the transaction says `plan_stale` under the lock and records the failure. */
  stale?: boolean;
}

/**
 * The apply engine of config as code (spec 2026-10-16): one package, one transaction.
 *
 * Before the transaction (one `withTenant`): the gate (the calling admin needs `manage_workspace`; a key needs `config:apply`; a break-glass
 * session is refused), four eyes, the refusals that need no lock (a package carrying the policy key, a placeholder in a credential field, a
 * change the server cannot take, a kind or a change the engine does not apply). Inside `withDdl` (one transaction, one advisory lock for the
 * workspace): the state is exported again, the plan hash is compared with it, the changes are recomputed and applied in rank order, the
 * hashes of the applied objects are recorded with a deployment row and a counts-only audit entry. After the commit: the post-commit work,
 * with a failure recorded as a code on the deployment. A failure inside the transaction rolls everything back and writes a `failed` deployment
 * in its own transaction; what it holds is a code, never a message.
 */
@Injectable()
export class ConfigApplyService {
  readonly #log = new Logger(ConfigApplyService.name);
  #hook: Hook = null;

  constructor(
    private readonly db: DbService,
    private readonly exporter: ConfigExportService,
    private readonly refs: ModuleRef,
  ) {}

  /** Test seam; ignored unless `NODE_ENV` is `test`. */
  setTestHook(hook: Hook): void {
    this.#hook = process.env.NODE_ENV === 'test' ? hook : null;
  }

  async applyModel(ctx: TenantContext, model: PackageModel, opts: ApplyOptions): Promise<ApplyResultDTO> {
    if (ctx.actor.breakGlass) throw new PlatformError('forbidden', 'A break-glass session reads only');
    if (opts.planId !== undefined && !UUID_RE.test(opts.planId)) throw new PlatformError('invalid_config', 'The plan id is not a uuid', { reason: 'invalid_plan_id' });
    // what is not a platform error or a database error is rethrown as a bare `internal` (see `#internal`); a failure of the gates writes no row
    const deploymentId = randomUUID();
    const gate: { actor?: ConfigActor } = {};
    const prepared = await this.#prepare(ctx, model, opts, gate).catch(async (err: unknown) => {
      // a refusal (a platform error) is the answer to the caller and writes no row; an unexpected failure after the gates (a database or driver error) leaves a failed deployment, a code only
      if (gate.actor && !(err instanceof PlatformError)) await this.#recordFailure(ctx, { actor: gate.actor } as Prepared, opts, deploymentId, failureCode(err));
      throw this.#internal(err);
    });
    // The tests of the functions run here: after the gates (nobody without the right runs the sandbox), and never inside the transaction.
    try {
      if (!prepared.stale) prepared.prechecks = await this.#precheckFunctions(prepared);
    } catch (err) {
      if (err instanceof PlatformError) throw err;
      await this.#recordFailure(ctx, prepared, opts, deploymentId, 'internal');
      throw this.#internal(err);
    }
    await this.#hook?.({ point: 'after_prepare' });
    let committed = false;
    try {
      const done = await this.db.withDdl(ctx, null, (tx) => this.#applyInTx(tx, ctx, prepared, opts, deploymentId));
      committed = true;
      await this.#hook?.({ point: 'post_commit', names: done.post.map((p) => p.name) });
      const results = await runPostCommit(done.post);
      const failed = results.filter((r) => !r.ok);
      const said = { warnings: done.warnings, webhooks: done.webhooks };
      if (failed.length === 0) return { ...toDto(done.row), ...said };
      const verify: VerifyDTO = {
        deploymentId,
        rows: failed.map((f) => ({ objectId: 'deployment', check: 'post_commit', status: 'failing' as const, detail: f.error ?? 'error' })),
      };
      await this.db.withTenant(ctx, (tx) => sql`update public.config_deployments set verify = ${JSON.stringify(verify)}::jsonb where workspace_id = ${ctx.workspaceId}::uuid and id = ${deploymentId}::uuid`.execute(tx));
      return { ...toDto({ ...done.row, verify }), ...said };
    } catch (err) {
      if (!committed) await this.#recordFailure(ctx, prepared, opts, deploymentId, failureCode(err));
      // what is not a platform error or a database error (which the error filter maps by code) is rethrown as a bare `internal`: the filter logs the stack
      // and message of what it gets, and a message of a stranger's code (a function, a driver) can hold values
      throw this.#internal(err);
    }
  }

  /**
   * The error to throw for `err`: a platform error or a database error as it is (the error filter maps them by code), anything else a bare `internal`. Only the
   * class name of the original is logged, never its message or stack (a stranger's code, a function or a driver can put values in them).
   */
  #internal(err: unknown): unknown {
    if (err instanceof PlatformError || isPgError(err)) return err;
    this.#log.error(`The apply failed with an error of class ${err instanceof Error ? err.constructor.name : typeof err}`);
    return new PlatformError('internal', 'The apply failed');
  }

  /** The policy: four eyes is strict, the only value. */
  async getPolicy(ctx: TenantContext): Promise<ConfigPolicyDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await configGate(tx, ctx, 'plan');
      return this.policyIn(tx, ctx.workspaceId);
    });
  }

  /** The policy as stored: four eyes is strict (the only value), `environment` is there once a person set it. Read in the caller's transaction. */
  async policyIn(tx: Transaction<DB>, ws: string): Promise<ConfigPolicyDTO> {
    const row = await withRole(tx, 'wb_app', async () => (await sql<{ environment: string | null }>`select settings->'configPolicy'->>'environment' environment from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]);
    return { ...DEFAULT_POLICY, ...(row?.environment ? { environment: row.environment } : {}) };
  }

  /**
   * The one way to change the policy. A signed-in admin with `manage_workspace` only (an API key is refused, so is a break-glass session): a
   * key that could relax four eyes would approve its own applies. Audited with the values set. `strict` is the only value there is today.
   */
  async setPolicy(ctx: TenantContext, body: ConfigPolicyRequest): Promise<ConfigPolicyDTO> {
    if (ctx.actor.apiKeyId || ctx.actor.kind !== 'user' || !ctx.actor.userId || ctx.actor.breakGlass) {
      throw new PlatformError('forbidden', 'The config policy changes with a signed-in admin session only');
    }
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      await assertPermission(tx, ws, 'manage_workspace');
      // The same lock the apply takes: a policy change waits for an apply in flight.
      await sql`select pg_advisory_xact_lock(hashtext(${`wb.config:${ws}`}))`.execute(tx);
      const before = await this.policyIn(tx, ws);
      const next: ConfigPolicyDTO = { ...before, ...(body.fourEyes !== undefined ? { fourEyes: body.fourEyes } : {}), ...(body.environment !== undefined ? { environment: body.environment } : {}) };
      // the stored object keeps `environment` unwritten until it is set
      await sql`update public.workspaces set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('configPolicy', coalesce(settings->'configPolicy', '{}'::jsonb) || ${JSON.stringify(next)}::jsonb) where id = ${ws}::uuid`.execute(tx);
      await writeAuditEntry(tx, ctx, { action: 'config.policy.update', targetType: 'workspace', targetId: ws, data: { fourEyes: next.fourEyes, ...(next.environment !== undefined ? { environment: next.environment } : {}) } });
      return next;
    });
  }

  /** Everything that needs no lock and no write, in one transaction: the gate, four eyes and the refusals. */
  async #prepare(ctx: TenantContext, model: PackageModel, opts: ApplyOptions, gate: { actor?: ConfigActor }): Promise<Prepared> {
    return this.db.withTenant(ctx, async (tx) => {
      await raiseConfigIdleTimeout(tx); // this transaction only (CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS); nothing when unset
      const actor = await configGate(tx, ctx, 'apply');
      await this.#fourEyes(tx, ctx, actor, opts);
      gate.actor = actor;
      await this.#hook?.({ point: 'gated' });
      if (!opts.planHash) throw new PlatformError('invalid_config', 'A plan-based apply needs the plan hash', { reason: 'plan_hash_required' });
      const a = await this.analyse(tx, ctx, model, { values: opts.values, environment: opts.deployment.environment });
      const { current, desired, changes, inflowIds } = a;
      // the plan was made against another state than this one: said before any refusal of changes that were planned for the old state (the transaction decides it again under the lock)
      if (hashModel(renderPackage(current)) !== opts.planHash) return { actor, desired, resolved: a.resolved, changes, prechecks: new Map(), stale: true };
      const key = isKey(actor);
      assertApplicable(changes, current, desired, { key });
      if (!key) await this.#assertMayWiden(tx, ctx, changes, current, desired);
      // a key acts as its creator: the rights of each kind are the creator's, exactly as for a session
      await this.#assertRights(tx, ctx.workspaceId, actor, requiredPermissions(changes, current, desired));
      await this.#preflight(tx, ctx, opts, changes, current, desired, inflowIds);
      return { actor, desired, resolved: a.resolved, changes, prechecks: new Map() };
    });
  }

  /**
   * The read-only half of an apply, in the caller's transaction: the package's own refusals (a policy key, a placeholder in a credential field or with no
   * value, a literal secret), the state exported, the environment's schedules decided and the changes planned. It writes nothing and holds no lock. A
   * refusal is a `PlatformError` with a `reason`; the checks that need the changes (`assertApplicable`, the preflights) are `refusal`.
   */
  async analyse(tx: Transaction<DB>, ctx: TenantContext, model: PackageModel, o: { values?: Record<string, string>; environment: string; rowsReader?: Parameters<ConfigExportService['exportStateInTx']>[2] }): Promise<Analysis> {
    if (Object.hasOwn(model.settings as object, 'configPolicy')) {
      throw new PlatformError('forbidden', 'The config policy is not part of a package', { reason: 'config_policy_key', key: 'settings.configPolicy' });
    }
    // a REST connection's `auth` placeholder is a known refusal with its own code (before the generic placeholder refusal)
    assertNoRestAuthPlaceholder(model);
    const resolved = resolvePlaceholders(model, o.values ?? {});
    if (resolved.blocked.length > 0) {
      throw new PlatformError('invalid_config', 'A placeholder stands in a credential field', { reason: 'blocked_placeholder', blocked: resolved.blocked.map((b) => ({ name: b.name, path: b.path })) });
    }
    if (resolved.unresolved.length > 0) {
      throw new PlatformError('invalid_config', 'A placeholder of the package has no value', { reason: 'unresolved_placeholder', unresolved: resolved.unresolved });
    }
    const resolvedModel = resolved.model;
    // a credential is only ever a `{secret: NAME}` link: a literal in a connector or an inflow is refused, naming the path and the code (never the value)
    const literal = scanSecrets(new Map([...renderPackage(resolvedModel)].filter(([f]) => /^(connectors|inflows)\//.test(f)))).filter((i) => /^(connectors|inflows)\//.test(i.path));
    if (literal.length > 0) {
      throw new PlatformError('invalid_config', 'A connector or an inflow of the package holds a literal secret', { reason: 'literal_secret', found: literal.map((i) => ({ path: i.path, code: i.code })) });
    }
    const { model: current, omitted, inflowIds } = await withRole(tx, 'wb_app', () => this.exporter.exportStateInTx(tx, ctx, o.rowsReader));
    const applied = await this.#appliedRenames(tx, ctx.workspaceId);
    const gated = gateSchedules(resolvedModel, current, o.environment);
    gated.model = keepRuleDates(current, gated.model);
    const changes = planApplyChanges(current, gated.model, applied, omitted);
    return { resolved: resolvedModel, desired: settleDraftOnly(current, gated.model), current, omitted, inflowIds, changes, paused: gated.paused };
  }

  /**
   * The first thing the apply would refuse the analysed package for, as its code (and reason), or null: the changes the engine cannot take and what the
   * workspace holds that would fail the apply half way. Read only; the rights of the applier and the approver are checked by the apply itself.
   */
  async refusal(tx: Transaction<DB>, ctx: TenantContext, a: Analysis, key: boolean): Promise<{ code: string; reason: string | null } | null> {
    try {
      assertApplicable(a.changes, a.current, a.desired, { key });
      await this.#preflight(tx, ctx, {}, a.changes, a.current, a.desired, a.inflowIds, false);
      return null;
    } catch (err) {
      if (!(err instanceof PlatformError)) throw err;
      const reason = (err.details as { reason?: unknown } | undefined)?.reason;
      return { code: err.code, reason: typeof reason === 'string' && /^[a-z0-9_]{1,60}$/.test(reason) ? reason : null };
    }
  }

  /**
   * Runs the tests of every function the apply adds or changes, in the sandbox, with no transaction open. A function with no test, or with a
   * failing one, refuses the whole apply (nothing is written), naming the function ids only: a test's data and a failure's message can hold
   * values. A passing report is bound to the content hash, so the publish inside the transaction takes it only for exactly this content.
   */
  async #precheckFunctions(p: Prepared): Promise<Map<string, PrecheckedFunctionReport>> {
    const functions = this.refs.get(FunctionsService, { strict: false });
    const reports = new Map<string, PrecheckedFunctionReport>();
    const empty: string[] = [];
    const failing: string[] = [];
    const unavailable: string[] = [];
    for (const c of p.changes) {
      if (c.kind !== 'function' || c.op === 'remove' || c.op === 'rename') continue;
      const req = functionRequest(p.desired.functions[c.key]);
      if (!req) continue; // refused by the kind's own check
      if (req.tests.length === 0) {
        empty.push(c.id);
        continue;
      }
      const report = await functions.precheckContent(req);
      if (report.ok) reports.set(c.key, report);
      else if (reportFailedOnInfra(report)) unavailable.push(c.id);
      else failing.push(c.id);
    }
    if (empty.length > 0) throw new PlatformError('invalid_definition', 'A function of the package has no tests', { reason: 'function_no_tests', functions: empty.sort() });
    if (failing.length > 0) throw new PlatformError('invalid_definition', 'A function of the package fails its tests', { reason: 'function_tests_failed', functions: failing.sort() });
    // the runner, not the package, failed (a cold sandbox): the same package deploys once the runner is up, so say so and let the caller try again
    if (unavailable.length > 0) throw new PlatformError('not_ready', 'The function runner is not available right now; try again shortly', { reason: 'function_runner_unavailable', functions: unavailable.sort() });
    return reports;
  }

  /**
   * A change of a mask or a computed-value override widens who sees a column: the column route needs `manage_access` and manage on the table
   * for it, and so does an apply by a person (the engine's own helper checks nothing). Tables the package adds are the creator's.
   */
  async #assertMayWiden(tx: Transaction<DB>, ctx: TenantContext, changes: Change[], current: PackageModel, desired: PackageModel): Promise<void> {
    const widening = accessColumnChanges(changes, desired);
    if (widening.length === 0) return;
    await withRole(tx, 'wb_app', () => assertPermission(tx, ctx.workspaceId, 'manage_access'));
    const access = this.refs.get(AccessService, { strict: false });
    for (const key of new Set(widening.map((c) => c.key.slice(0, c.key.indexOf('.'))))) {
      if (!current.tables[key]) continue;
      const id = await withRole(tx, 'wb_app', async () => (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${ctx.workspaceId}::uuid and key = ${key} and archived_at is null`.execute(tx)).rows[0]?.id);
      if (id && !(await withRole(tx, 'wb_app', () => access.effectiveAccessIn(tx, ctx.actor, id))).canManage) {
        throw new PlatformError('forbidden', 'Changing who sees a column needs manage access to the table', { reason: 'table_manage_required', table: key });
      }
    }
  }

  /** What the workspace holds that would fail the apply half way (archived keys, drafts, rule dates), and the approver's right to publish rules. Read only. */
  async #preflight(tx: Transaction<DB>, ctx: TenantContext, opts: Pick<ApplyOptions, 'approvedBy'>, changes: Change[], current: PackageModel, desired: PackageModel, inflowIds: ReadonlyMap<string, { syncId: string; connectionId: string }>, checkApprover = true): Promise<void> {
    const ws = ctx.workspaceId;
    const rules = changes.filter((c) => c.kind === 'rule' && c.op !== 'remove' && c.op !== 'rename');
    const today = rules.length > 0 ? await withRole(tx, 'wb_app', () => this.refs.get(RulesService, { strict: false }).today(tx, ws)) : '';
    await assertPreflight(tx, ws, changes, current, desired, today);
    await assertIntegrationsPreflight(tx, ws, changes, current, desired, inflowIds);
    // the approver is the publisher of the rules (the caller edits the draft): the right to publish is theirs, not the caller's
    if (checkApprover && rules.length > 0 && !(await this.#approverHolds(tx, ws, opts.approvedBy, 'publish_rules'))) {
      throw new PlatformError('four_eyes', 'The approver cannot publish rules in this workspace', { reason: 'approver_cannot_publish_rules' });
    }
  }

  /**
   * The rights of each kind of the package, held by whoever applies: a person's own session, or the creator of the key (a key's transaction carries no
   * user, so the creator's membership is read directly, as `private.has_permission` reads it). Refuses with `missing_permission` and the permission.
   */
  async #assertRights(tx: Transaction<DB>, ws: string, actor: ConfigActor, perms: readonly string[]): Promise<void> {
    for (const perm of perms) {
      if (!isKey(actor)) await assertPermission(tx, ws, perm as never);
      else if (!(await this.#approverHolds(tx, ws, actor.userId, perm))) throw new PlatformError('missing_permission', `You need the ${perm} permission to do this.`, { permission: perm });
    }
  }

  /** Whether the user holds `perm` as `private.has_permission` reads it (owner and admin hold every permission, others the union of their roles'). */
  // Owner/admin count as holding any permission here (as private.has_permission does). SP-CB-09: that is wrong for `unmask_data`, which they hold only through a role; never pass it.
  async #approverHolds(tx: Transaction<DB>, ws: string, userId: string | undefined, perm: string): Promise<boolean> {
    if (!userId) return false;
    return withRole(tx, 'wb_app', async () =>
      (
        await sql<{ ok: boolean }>`
          select exists (
            select 1 from public.workspace_members m
            where m.workspace_id = ${ws}::uuid and m.user_id::text = ${userId} and m.status = 'active'
              and (m.role in ('owner', 'admin') or exists (
                select 1 from public.workspace_roles r
                where r.workspace_id = m.workspace_id and r.key = any (array[m.role] || m.role_keys) and ${perm} = any (r.permissions)))
          ) ok`.execute(tx)
      ).rows[0]?.ok === true,
    );
  }

  async #fourEyes(tx: Transaction<DB>, ctx: TenantContext, actor: ConfigActor, opts: ApplyOptions): Promise<void> {
    const deny = (reason: string, message: string): PlatformError => new PlatformError('four_eyes', message, { reason });
    const approver = opts.approvedBy;
    if (!approver) throw deny('approval_required', 'An apply needs the approval of a second person');
    const actors = new Set<string>([actor.userId, ctx.actor.userId ?? undefined].filter((x): x is string => !!x));
    if (actors.has(approver)) throw deny('self_approval', 'The approver cannot be the one who applies');
    const ok = await withRole(tx, 'wb_app', async () =>
      (
        await sql<{ ok: boolean }>`
          select exists (
            select 1 from public.workspace_members m
            where m.workspace_id = ${ctx.workspaceId}::uuid and m.user_id::text = ${approver} and m.status = 'active'
              and (m.role in ('owner', 'admin') or exists (
                select 1 from public.workspace_roles r
                where r.workspace_id = m.workspace_id and r.key = any (array[m.role] || m.role_keys) and 'manage_workspace' = any (r.permissions)))
          ) ok`.execute(tx)
      ).rows[0]?.ok === true,
    );
    if (!ok) throw deny('approver_not_allowed', 'The approver cannot approve config applies of this workspace');
  }

  async #appliedRenames(tx: Transaction<DB>, ws: string): Promise<Set<string>> {
    const rows = await withRole(tx, 'wb_app', async () => (await sql<{ entry_hash: string }>`select entry_hash from public.config_renames_applied where workspace_id = ${ws}::uuid`.execute(tx)).rows);
    return new Set(rows.map((r) => r.entry_hash));
  }

  async #applyInTx(tx: Transaction<DB>, ctx: TenantContext, p: Prepared, opts: ApplyOptions, deploymentId: string): Promise<{ row: DeploymentRow; post: PostCommit[]; warnings: ApplyWarning[]; webhooks: ApplyWebhook[] }> {
    const ws = ctx.workspaceId;
    await raiseConfigIdleTimeout(tx); // this transaction only (CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS); nothing when unset
    // One apply per workspace at a time: a second one is refused at once rather than queued behind a long transaction.
    const locked = (await sql<{ ok: boolean }>`select pg_try_advisory_xact_lock(hashtext(${`wb.config:${ws}`})) ok`.execute(tx)).rows[0]?.ok === true;
    if (!locked) throw new PlatformError('conflict', 'Another config apply is running for this workspace', { reason: 'apply_in_progress' });
    // a session is rechecked in the database; a key's creator is rechecked against the membership rows (still active, still manage_workspace)
    if (p.actor.apiKeyId) await keyCreator(tx, ws, p.actor.apiKeyId, 'apply');
    else await assertPermission(tx, ws, 'manage_workspace');
    // What the checks before the transaction read may have changed since: the policy and the approver are read again, under the lock
    // (`setPolicy` takes the same lock).
    await this.#fourEyes(tx, ctx, p.actor, opts);

    // A plan is applied once, here, with the rest of the apply: the row moves to `applied` in this transaction, so an apply that rolls back leaves the plan usable
    // and two applies of one plan cannot both commit.
    if (opts.planId !== undefined) {
      const marked = await withRole(tx, 'wb_app', async () => (await sql<{ id: string }>`update public.config_plans set status = 'applied' where workspace_id = ${ws}::uuid and id = ${opts.planId}::uuid and status = 'ready' and expires_at > now() returning id`.execute(tx)).rows);
      if (marked.length === 0) throw new PlatformError('conflict', 'The plan is not ready to apply', { reason: 'plan_not_ready' });
    }
    const { model: current, omitted, inflowIds } = await withRole(tx, 'wb_app', () => this.exporter.exportStateInTx(tx, ctx));
    if (opts.planHash !== undefined && hashModel(renderPackage(current)) !== opts.planHash) {
      throw new PlatformError('conflict', 'The workspace changed since the plan was made', { reason: 'plan_stale' });
    }
    // the environment's schedules, decided again against the state read under the lock
    const gated = gateSchedules(p.resolved, current, opts.deployment.environment);
    gated.model = keepRuleDates(current, gated.model);
    const changes = planApplyChanges(current, gated.model, await this.#appliedRenames(tx, ws), omitted);
    const desired = settleDraftOnly(current, gated.model);
    if (opts.plannedChangesHash !== undefined && changesHash(changes) !== opts.plannedChangesHash) {
      throw new PlatformError('conflict', 'The changes of the apply are not the changes of the plan', { reason: 'plan_changed' });
    }
    assertApplicable(changes, current, desired, { key: isKey(p.actor) });
    await opts.recheck?.(tx, { current, desired, changes });
    // a person's per-table right to widen (and manage_access) is decided again on the state read under the lock: the prepare returns early on a stale plan, and table access may change since
    if (!isKey(p.actor)) await this.#assertMayWiden(tx, ctx, changes, current, desired);
    await this.#assertRights(tx, ws, p.actor, requiredPermissions(changes, current, desired));
    await this.#preflight(tx, ctx, opts, changes, current, desired, inflowIds);

    const st = createApplyState({ desired, current });
    st.warnings.push(...gated.paused);
    await this.#loadIds(tx, ws, st, inflowIds);
    const as = configWriteContext(ctx, p.actor);
    const env: ApplyEnv = { tx, ctx: as, st, svc: this.#services(), prechecks: p.prechecks, edited: new Set(changes.filter((c) => c.op !== 'remove' && !(c.kind === 'workflow' && c.fields === undefined && c.op === 'change')).map((c) => c.id)), key: isKey(p.actor), approver: opts.approvedBy!, via: { deploymentId, ...(p.actor.apiKeyId ? { apiKeyId: p.actor.apiKeyId } : {}), callerUserId: p.actor.userId } };
    const removedTables = new Set(changes.filter((c) => c.op === 'remove' && c.kind === 'table').map((c) => c.key));
    const run = async (c: Change): Promise<void> => {
      const applier = REGISTRY.get(c.kind);
      if (!applier) throw new PlatformError('internal', 'No applier for a kind');
      await this.#hook?.({ point: 'applier', change: c });
      await applier.apply(c, env);
    };
    // columns that trade keys move through a free key; the journal then holds steps the package never wrote, which are applied too (an export of this workspace must not replay them)
    const parks = parkedRenames(changes);
    const journalBefore = parks.length > 0 ? (await withRole(tx, 'wb_app', () => journalSince(tx, ws))).length : 0;
    for (const c of parks) await parkColumn(c, env);
    for (const c of changes.filter((x) => x.op !== 'remove')) await run(c);
    await st.runLater();
    for (const c of changes.filter((x) => x.op === 'remove' && !goneWithTable(x, removedTables))) await run(c);
    await st.runFinal();
    await this.#hook?.({ point: 'after_appliers', webhooks: st.webhooks });

    const row = await withRole(tx, 'wb_app', async () => {
      const inserted = await sql<DeploymentRow>`
        insert into public.config_deployments (workspace_id, id, plan_id, "commit", environment, actor_kind, actor_id, api_key_id, finished_at, result)
        values (${ws}::uuid, ${deploymentId}::uuid, ${opts.planId ?? null}::uuid, ${opts.deployment.commit ?? null}, ${opts.deployment.environment}, ${p.actor.apiKeyId ? 'api_key' : 'user'},
                ${p.actor.userId}::uuid, ${p.actor.apiKeyId ?? null}::uuid, now(), 'applied')
        returning id, plan_id, "commit", environment, actor_kind, started_at, finished_at, result, verify, watch`.execute(tx);
      return inserted.rows[0]!;
    });

    const after = changes.length > 0 ? (await withRole(tx, 'wb_app', () => this.exporter.exportStateInTx(tx, ctx))).model : current;
    await withRole(tx, 'wb_app', async () => {
      await this.#recordObjects(tx, ws, deploymentId, changes, after);
      await this.#recordRenames(tx, ws, changes, desired.renames, parks.length > 0 ? (await journalSince(tx, ws)).slice(journalBefore) : []);
      const count = (op: Change['op']): number => changes.filter((c) => c.op === op).length;
      await writeAuditEntry(
        tx,
        as,
        configAuditEntry(p.actor, { action: 'config.apply', targetType: 'workspace', targetId: ws, data: { deploymentId, ...(opts.planId ? { planId: opts.planId } : {}), ...(opts.approvedBy ? { approvedBy: opts.approvedBy } : {}), added: count('add'), changed: count('change'), removed: count('remove'), renamed: count('rename') } }),
      );
    });
    return { row, post: st.post, warnings: st.warnings, webhooks: st.webhooks };
  }

  /** The ids the keys of the package resolve to: what the workspace holds now. Created objects are added as their appliers run. */
  async #loadIds(tx: Transaction<DB>, ws: string, st: ReturnType<typeof createApplyState>, inflowIds: ReadonlyMap<string, { syncId: string; connectionId: string }>): Promise<void> {
    await withRole(tx, 'wb_app', async () => {
      const modules = await sql<{ id: string; key: string }>`select id, key from public.modules where workspace_id = ${ws}::uuid`.execute(tx);
      for (const m of modules.rows) st.ids.modules.set(m.key, m.id);
      const tables = await sql<{ id: string; key: string }>`select id, key from public.data_tables where workspace_id = ${ws}::uuid and archived_at is null`.execute(tx);
      for (const t of tables.rows) st.ids.tables.set(t.key, t.id);
      const columns = await sql<{ id: string; tkey: string; key: string }>`
        select c.id, t.key tkey, c.key from public.data_columns c join public.data_tables t on t.id = c.table_id and t.workspace_id = c.workspace_id
        where c.workspace_id = ${ws}::uuid and c.deleted_at is null and t.archived_at is null`.execute(tx);
      for (const c of columns.rows) st.ids.columns.set(`${c.tkey}.${c.key}`, c.id);
      const forms = await sql<{ id: string; key: string }>`select id, key from public.forms where workspace_id = ${ws}::uuid and archived_at is null`.execute(tx);
      for (const f of forms.rows) st.ids.forms.set(f.key, f.id);
      const functions = await sql<{ id: string; key: string }>`select id, key from public.functions where workspace_id = ${ws}::uuid and archived_at is null`.execute(tx);
      for (const f of functions.rows) st.ids.functions.set(f.key, f.id);
      const rules = await sql<{ id: string; key: string }>`select id, key from public.rules where workspace_id = ${ws}::uuid and archived_at is null`.execute(tx);
      for (const r of rules.rows) st.ids.rules.set(r.key, r.id);
      const connectors = await sql<{ id: string; key: string }>`select id, key from public.connectors where workspace_id = ${ws}::uuid`.execute(tx);
      for (const c of connectors.rows) st.ids.connectors.set(c.key, c.id);
      const operations = await sql<{ id: string; ckey: string; key: string }>`
        select o.id, c.key ckey, o.key from public.connector_operations o join public.connectors c on c.id = o.connector_id and c.workspace_id = o.workspace_id where o.workspace_id = ${ws}::uuid`.execute(tx);
      for (const o of operations.rows) st.ids.operations.set(`${o.ckey}.${o.key}`, o.id);
      for (const [k, v] of inflowIds) st.ids.inflows.set(k, v);
    });
  }

  /**
   * The hash of the files of every object the workspace holds after this apply, of the kinds the engine applies. Every row is recomputed (objects
   * that share a file, the attributes in `attributes.yaml`, the modules and settings in `settings.yaml`, a table and its columns, move together),
   * and an object that already matched the package gets its baseline on the first apply that sees it. A row whose object is gone is deleted.
   */
  async #recordObjects(tx: Transaction<DB>, ws: string, deploymentId: string, changes: Change[], after: PackageModel): Promise<void> {
    const files = renderPackage(after);
    const ids = new Set(appliedIds(after));
    const gone = new Set<string>();
    for (const c of changes) {
      if (c.op === 'remove') gone.add(c.id);
      if (c.op === 'rename' && c.fromKey !== undefined) gone.add(objectId(c.kind, c.fromKey));
    }
    const existing = (await sql<{ object_id: string }>`select object_id from public.config_applied_objects where workspace_id = ${ws}::uuid`.execute(tx)).rows.map((r) => r.object_id);
    const stale = [...new Set([...gone, ...existing.filter((id) => APPLIED_KINDS.has(id.slice(0, id.indexOf(':'))) && !ids.has(id))])].filter((id) => !ids.has(id));
    if (stale.length > 0) await sql`delete from public.config_applied_objects where workspace_id = ${ws}::uuid and object_id = any (${stale}::text[])`.execute(tx);
    for (const id of [...ids].sort()) {
      let hash: string;
      try {
        hash = objectHash(files, id);
      } catch {
        continue; // an object with no file of its own: nothing to hash
      }
      await sql`
        insert into public.config_applied_objects (workspace_id, object_id, hash, deployment_id) values (${ws}::uuid, ${id}, ${hash}, ${deploymentId}::uuid)
        on conflict (workspace_id, object_id) do update set hash = excluded.hash, deployment_id = excluded.deployment_id
        where config_applied_objects.hash is distinct from excluded.hash`.execute(tx);
    }
  }

  /** Records the journal entries this apply carried out (the entry of each rename change and, walking back, the entries that led to it). */
  async #recordRenames(tx: Transaction<DB>, ws: string, changes: Change[], journal: readonly RenameEntry[], made: readonly RenameEntry[] = []): Promise<void> {
    const hashes = new Set<string>(made.map(renameHash));
    for (const c of changes) {
      if (c.op !== 'rename') continue;
      let to = c.id;
      for (;;) {
        const e = journal.find((x) => x.kind === c.kind && objectId(x.kind, x.to) === to && x.from !== x.to && !hashes.has(renameHash(x)));
        if (!e) break;
        hashes.add(renameHash(e));
        to = objectId(e.kind, e.from);
      }
    }
    for (const h of hashes) await sql`insert into public.config_renames_applied (workspace_id, entry_hash) values (${ws}::uuid, ${h}) on conflict do nothing`.execute(tx);
  }

  /** A failed attempt, in its own transaction (the apply's rolled back). Code only. Never masks the error it records. */
  async #recordFailure(ctx: TenantContext, p: Prepared | undefined, opts: ApplyOptions, deploymentId: string, detail: string): Promise<void> {
    const verify: VerifyDTO = { deploymentId, rows: [{ objectId: 'deployment', check: 'apply', status: 'failing', detail }] };
    try {
      await this.db.withTenant(ctx, (tx) =>
        sql`
          insert into public.config_deployments (workspace_id, id, plan_id, "commit", environment, actor_kind, actor_id, api_key_id, finished_at, result, verify)
          values (${ctx.workspaceId}::uuid, ${deploymentId}::uuid, ${opts.planId ?? null}::uuid, ${opts.deployment.commit ?? null}, ${opts.deployment.environment},
                  ${p?.actor.apiKeyId ? 'api_key' : 'user'}, ${p?.actor.userId ?? ctx.actor.userId ?? null}::uuid, ${p?.actor.apiKeyId ?? null}::uuid, now(), 'failed', ${JSON.stringify(verify)}::jsonb)`.execute(tx),
      );
    } catch (err) {
      // the original error is the one the caller needs; a failure to record it is not allowed to replace it (the code only, never a message)
      this.#log.error(`config apply: the failed deployment was not recorded (${failureCode(err)})`);
    }
  }

  #services(): ApplyServices {
    const get = <T>(token: new (...args: never[]) => T): T => this.refs.get(token, { strict: false });
    return {
      tables: get(TablesService),
      rowWriter: get(RowWriter),
      catalog: get(TableCatalog),
      access: get(AccessService),
      views: get(ViewsService),
      grants: get(GrantsService),
      roles: get(RolesService),
      attributes: get(AttributesService),
      workspaces: get(WorkspacesService),
      columnRename: get(ColumnRenameService),
      forms: get(FormsService),
      functions: get(FunctionsService),
      rules: get(RulesService),
      reports: get(ReportsService),
      reportAccess: get(ReportAccessService),
      workflows: get(WorkflowsService),
      publish: get(PublishService),
      bindings: get(BindingsService),
      workflowAccess: get(WorkflowAccessService),
      invokers: get(InvokersService),
      samples: get(WorkflowSamplesService),
      connectors: get(ConnectorsService),
      operations: get(OperationsService),
      inflowConnections: get(InflowConnectionsService),
      inflowSyncs: get(InflowSyncsService),
      namedSecrets: get(NamedSecretsService),
    };
  }
}
