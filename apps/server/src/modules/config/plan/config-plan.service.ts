import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { hashModel, lintPackage, parsePackage, renderPackage, scanSecrets, type Change, type PackageModel } from '@wb/config-format';
import {
  uuidv7, type ApplyPlanRequest, type ApplyResultDTO, type ApprovePlanRequest, type ConfigDiffDTO, type CheckFinding, type ConfigChange, type DeploymentDTO, type PlanAcceptedDTO, type PlanDTO, type PlanRequest, type PlanStatus,
  type PushRequest, type PushResultDTO, type QueueMessage,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { raiseConfigIdleTimeout } from '../../../db/idle-timeout';
import { withRole } from '../../tables/ddl/ddl-executor';
import { JOBS_PORT, type JobsPort } from '../../../common/jobs/jobs.port';
import { notFound, PlatformError } from '../../../common/errors';
import { withSentSchedules } from '../apply/schedules';
import type { Actor, TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { assertPermission, hasPermission } from '../../tables/permission';
import { writeAuditEntry } from '../../workspace/audit.service';
import { planActorOf } from './plan-actor';
import { ConfigApplyService, type Analysis } from '../apply/config-apply.service';
import { snapshotReader } from '../export/export-rows';
import { configGate, keyCreator } from '../config-auth';
import { dataSafetyCheck } from '../checks/data-safety.check';
import { packageIssueCode } from '../checks/inflow-mapping.check';
import { placeholderFinding, secretsCheck } from '../checks/secrets.check';
import { replayCheck } from '../shadow/replay.check';
import { rulesImpactCheck } from '../shadow/rules-impact.check';
import { BUILT_IN_CHECKS, CONFIG_PLATFORM_VERSION, newerVersion, type CheckInput, type PlanCheck } from './checks';
import { changesHash, sanitizeChange } from './changes';
import { renderPlanReport } from './report-markdown';

export const PLAN_JOB_KIND = 'config.plan';
/** A plan is good for 24 hours, then it is `expired` (decided on read). */
export const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What a person may accept in a dev environment, never: a refusal of the package or the platform, a placeholder, a broken reference, an unset secret, a bad cron or a bad mapping is a fact, not a risk (the data and live-reference checks and `drift` are the risks). */
const HARD_CHECKS = new Set(['package', 'platform', 'refusal', 'plan', 'placeholder', 'references', 'secrets', 'schedules', 'inflow_mapping']);
const DEV = /^(dev|development)$/i;
/** The most time (ms) each shadow check may spend when the apply runs it again under its lock (a plan allows them more). */
const APPLY_SHADOW_MS = 4_000;

/** `accept`: the blocker codes this approver agrees the applier may accept (the apply's own `accept` must be within it). */
interface Approval { by: string; at: string; bodyHash: string; targetHash: string; accept?: string[] }
export interface StoredResult {
  changes: ConfigChange[];
  findings: CheckFinding[];
  blocked: boolean;
  reportMarkdown: string;
  bodyHash: string;
  changesHash: string;
  error?: string;
  approvals: Approval[];
}
/** What a plan job stores: the plan, or the code it failed with. */
export interface PlanOutcome {
  status: 'ready' | 'failed';
  result: StoredResult;
  targetHash: string | null;
}
export interface PlanRow {
  id: string;
  status: PlanStatus;
  request: PlanRequest & { actor: Actor };
  result: StoredResult | null;
  target_hash: string | null;
  created_by: string | null;
  expires_at: Date;
}

/** Sorted-key JSON: jsonb does not keep key order, so the hash of a stored body is taken over a canonical form. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v !== null && typeof v === 'object') return `{${Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
const bodyHashOf = (r: PlanRequest): string => createHash('sha256').update(canon({ files: r.files, environment: r.environment, replay: r.replay ?? null, minPlatformVersion: r.minPlatformVersion })).digest('hex');

const code = (s: unknown): string | null => (typeof s === 'string' && /^[a-z0-9_]{1,60}$/.test(s) ? s : null);
const refusal = (c: ConstructorParameters<typeof PlatformError>[0], message: string, reason: string, extra: Record<string, unknown> = {}): PlatformError => new PlatformError(c, message, { reason, ...extra });

/**
 * Plans of config as code and what applies them. A plan is a row of `config_plans` (the request and the actor as the server saw them), made by a worker in a
 * READ-ONLY snapshot (a check that writes fails the plan), reported as codes, keys and counts, and applied by id: exactly the planned changes (their hash is
 * checked under the apply's lock), once, with the approval of a second person recorded on the server against the plan's id and hashes.
 */
@Injectable()
export class ConfigPlanService {
  readonly #log = new Logger(ConfigPlanService.name);
  readonly #checks: PlanCheck[] = [...BUILT_IN_CHECKS];
  #now: () => Date = () => new Date();
  #platformVersion = CONFIG_PLATFORM_VERSION;

  constructor(
    private readonly db: DbService,
    private readonly apply: ConfigApplyService,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
  ) {}

  /** Adds a check to every plan made from now on (later phases: replay, live state, access). */
  register(check: PlanCheck): () => void {
    this.#checks.push(check);
    return () => void this.#checks.splice(this.#checks.indexOf(check), 1);
  }

  /** Test seams; ignored unless `NODE_ENV` is `test`. */
  setClock(now: (() => Date) | null): void {
    if (process.env.NODE_ENV === 'test') this.#now = now ?? (() => new Date());
  }
  setPlatformVersion(v: string | null): void {
    if (process.env.NODE_ENV === 'test') this.#platformVersion = v ?? CONFIG_PLATFORM_VERSION;
  }

  /** The environment this workspace is, as a person set it (never the caller's word): refuses when it is not set or the request names another. */
  async #environmentOf(tx: Transaction<DB>, ws: string, asked: string): Promise<string> {
    const env = (await this.apply.policyIn(tx, ws)).environment;
    if (!env) throw refusal('invalid_config', 'The environment of this workspace is not set', 'environment_not_set');
    if (env !== asked) throw refusal('conflict', 'The request names another environment than this workspace is', 'environment_mismatch');
    return env;
  }

  /** 202: the plan row and its job in one transaction. */
  async create(ctx: TenantContext, req: PlanRequest): Promise<PlanAcceptedDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      const id = await this.#insert(tx, ctx, req);
      const msg: QueueMessage = { workspaceId: ctx.workspaceId, kind: PLAN_JOB_KIND, jobId: uuidv7(), idempotencyKey: `${PLAN_JOB_KIND}:${id}`, depth: 0, rootRunId: null, payload: { planId: id } };
      await this.jobs.enqueue(tx, msg);
      return { planId: id };
    });
  }

  async #insert(tx: Transaction<DB>, ctx: TenantContext, req: PlanRequest): Promise<string> {
    const actor = await configGate(tx, ctx, 'plan');
    await this.#environmentOf(tx, ctx.workspaceId, req.environment.name);
    // a credential is only ever a `{secret: NAME}` link: a literal in a connector or an inflow is refused here, so the stored request never holds one (paths and codes only)
    const literal = scanSecrets(new Map(Object.entries(req.files).filter(([f]) => /^(connectors|inflows)\//.test(f)))).filter((i) => /^(connectors|inflows)\//.test(i.path));
    if (literal.length > 0) throw refusal('invalid_config', 'A connector or an inflow of the package holds a literal secret', 'literal_secret', { found: literal.map((i) => ({ path: i.path, code: i.code })) });
    const id = uuidv7();
    // `request` holds the package as sent (rows data, placeholder values): never add it to a response or a log
    const stored = { ...req, actor: planActorOf(ctx.actor) };
    const expires = new Date(this.#now().getTime() + PLAN_TTL_MS);
    await sql`insert into public.config_plans (workspace_id, id, status, request, created_by, expires_at) values (${ctx.workspaceId}::uuid, ${id}::uuid, 'running', ${JSON.stringify(stored)}::jsonb, ${actor.userId}::uuid, ${expires.toISOString()}::timestamptz)`.execute(tx);
    return id;
  }

  /**
   * The worker's three phases (`ConfigPlanConsumer`), so no transaction is open while the plan computes: `begin` reads the `running` row
   * (a repeat delivery of a finished plan gives null), `make` computes it in its own read-only snapshot, `finish` stores it in a short write
   * that only lands on a plan still `running`.
   */
  async begin(tx: Transaction<DB>, ws: string, planId: string): Promise<PlanRow | null> {
    const row = await this.#row(tx, ws, planId);
    return row && row.status === 'running' ? row : null;
  }

  async make(ws: string, row: PlanRow): Promise<PlanOutcome> {
    return this.#make(ws, row);
  }

  async finish(tx: Transaction<DB>, ws: string, planId: string, out: PlanOutcome): Promise<void> {
    await this.#finish(tx, ws, planId, out);
  }

  /** A plan whose job died (every delivery threw) is `failed`, never `running` for ever. */
  async failInJob(tx: Transaction<DB>, ws: string, planId: string): Promise<void> {
    await sql`update public.config_plans set status = 'failed', result = ${JSON.stringify(this.#failed('plan_job_dead'))}::jsonb where workspace_id = ${ws}::uuid and id = ${planId}::uuid and status = 'running'`.execute(tx);
  }

  #failed(error: string): StoredResult {
    return { changes: [], findings: [], blocked: true, reportMarkdown: '', bodyHash: '', changesHash: '', error, approvals: [] };
  }

  async #row(tx: Transaction<DB>, ws: string, id: string, lock = false): Promise<PlanRow | undefined> {
    if (!UUID_RE.test(id)) return undefined;
    const q = sql<PlanRow>`select id, status, request, result, target_hash, created_by, expires_at from public.config_plans where workspace_id = ${ws}::uuid and id = ${id}::uuid ${lock ? sql`for update` : sql``}`;
    return (await q.execute(tx)).rows[0];
  }

  async #finish(tx: Transaction<DB>, ws: string, id: string, out: { status: 'ready' | 'failed'; result: StoredResult; targetHash: string | null }): Promise<void> {
    await sql`update public.config_plans set status = ${out.status}, result = ${JSON.stringify(out.result)}::jsonb, target_hash = ${out.targetHash} where workspace_id = ${ws}::uuid and id = ${id}::uuid and status = 'running'`.execute(tx);
  }

  /**
   * The plan itself, in one read-only snapshot as the actor who asked (a key's creator is checked again, a session's right too). Any error leaves a
   * `failed` plan with a code: what is inside an error is never stored.
   */
  async #make(ws: string, row: PlanRow): Promise<PlanOutcome> {
    const { actor: snap, ...req } = row.request;
    const ctx: TenantContext = { workspaceId: ws, actor: snap, requestId: `config-plan-${row.id}` };
    try {
      // the primary, always: a worker has no request to carry a minLsn, and a lagging replica would make the plan stale or flaky
      // the package is read and linted before the snapshot opens: that is pure work on the request and takes time in proportion to the package, which a transaction must not spend idle
      const parsed = parsePackage(new Map(Object.entries((req as PlanRequest).files)));
      const issues = [...parsed.issues, ...lintPackage(parsed.model)].filter((i) => i.severity === 'error');
      return await this.db.withTenantRead(ctx, (tx) => this.#compute(tx, ctx, req as PlanRequest, parsed, issues), { snapshot: true, primary: true });
    } catch (err) {
      const c = err instanceof PlatformError ? code((err.details as { reason?: unknown } | undefined)?.reason) ?? err.code : 'internal';
      // the class of the failure and nothing of its message (a check or a driver can put values in a message)
      this.#log.warn(`config plan ${row.id} failed (${c}${err instanceof PlatformError ? '' : `, ${err instanceof Error ? err.constructor.name : typeof err}`})`);
      return { status: 'failed', result: this.#failed(c), targetHash: null };
    }
  }

  async #compute(tx: Transaction<DB>, ctx: TenantContext, req: PlanRequest, parsed: ReturnType<typeof parsePackage>, issues: ReturnType<typeof lintPackage>): Promise<{ status: 'ready'; result: StoredResult; targetHash: string | null }> {
    const ws = ctx.workspaceId;
    await raiseConfigIdleTimeout(tx); // this plan's transaction only (CONFIG_IDLE_IN_TRANSACTION_TIMEOUT_MS); nothing when unset
    if (ctx.actor.apiKeyId) await keyCreator(tx, ws, ctx.actor.apiKeyId, 'plan');
    else if (ctx.actor.kind !== 'user' || !ctx.actor.userId || !(await hasPermission(tx, ws, 'manage_workspace'))) await assertPermission(tx, ws, 'manage_tables');
    const environment = await this.#environmentOf(tx, ws, req.environment.name);
    const body = bodyHashOf(req);
    const findings: CheckFinding[] = [];
    const block = (check: string, objectId: string, c: string, message: string, count?: number): void => void findings.push({ check, verdict: 'blocks', objectId, code: c, message, ...(count !== undefined ? { count } : {}) });
    const done = (changes: ConfigChange[], hash: string, targetHash: string | null): { status: 'ready'; result: StoredResult; targetHash: string | null } => {
      findings.sort((a, b) => (a.objectId + a.code < b.objectId + b.code ? -1 : 1));
      const blocked = findings.some((f) => f.verdict === 'blocks');
      const dto: PlanDTO = { id: '', status: 'ready', changes, findings, blocked, reportMarkdown: '', targetHash: targetHash ?? '', expiresAt: '' };
      return { status: 'ready', result: { changes, findings, blocked, reportMarkdown: renderPlanReport(dto), bodyHash: body, changesHash: hash, approvals: [] }, targetHash };
    };

    // the path and the code of each problem (a message of a schema can quote a value)
    for (const i of issues.slice(0, 50)) block('package', i.path, packageIssueCode(i.code, i.path), 'The package has an error at this path');
    if (issues.length > 0) return done([], '', null);

    const model: PackageModel = withSentSchedules(parsed.model, req.environment);
    let analysis: Analysis;
    try {
      analysis = await this.apply.analyse(tx, ctx, model, { values: req.environment.values, environment, rowsReader: snapshotReader(this.db, tx, ctx, { primary: true }) });
    } catch (err) {
      if (!(err instanceof PlatformError)) throw err;
      const reason = code((err.details as { reason?: unknown } | undefined)?.reason) ?? err.code;
      // a placeholder with no value is the spec's `placeholder_unresolved` (names of placeholders, never values)
      if (reason === 'unresolved_placeholder') findings.push(placeholderFinding(err.details));
      else block('package', 'package', reason, 'The package was refused');
      return done([], '', null);
    }
    const targetHash = hashModel(renderPackage(analysis.current));
    const refused = await this.apply.refusal(tx, ctx, analysis, !!ctx.actor.apiKeyId);
    // a secret the package links and the workspace lacks is the secrets check's `secret_unset` (the same fact, with the names)
    if (refused && refused.reason !== 'secret_missing') block('refusal', 'package', refused.reason ?? refused.code, 'The package cannot be applied as it is');
    for (const c of analysis.changes) if (c.blocked) block('refusal', c.id, code(c.blocked.reason) ?? 'blocked', 'The change collides with an object the export leaves out');

    const mode = (await sql<{ config_mode: string }>`select config_mode from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0]?.config_mode === 'locked' ? 'locked' : 'open';
    const input = {
      tx, ctx, now: this.#now(), reader: snapshotReader(this.db, tx, ctx, { primary: true }), current: analysis.current, desired: analysis.desired, resolved: analysis.resolved, changes: analysis.changes, env: req.environment, replay: req.replay ?? 0, paused: analysis.paused,
      minPlatformVersion: newerVersion(model.manifest.minPlatformVersion || '0.0.0', req.minPlatformVersion), platformVersion: this.#platformVersion, configMode: mode as 'open' | 'locked',
    };
    for (const check of this.#checks) {
      const t0 = Date.now();
      findings.push(...(await check.run(input)).map((f) => ({ ...f, check: f.check || check.name })));
      // the time of each check, by its name only (to see which one is slow on a big package); no value of the package
      this.#log.debug(`config plan check ${check.name} took ${Date.now() - t0} ms`);
    }
    return done(analysis.changes.map(sanitizeChange), changesHash(analysis.changes), targetHash);
  }

  #dto(row: PlanRow): PlanDTO {
    const expired = row.status !== 'applied' && this.#now().getTime() > new Date(row.expires_at).getTime();
    const status: PlanStatus = expired ? 'expired' : row.status;
    const r = row.result;
    const base = { id: row.id, status, targetHash: row.target_hash ?? '', expiresAt: new Date(row.expires_at).toISOString() };
    if (!r || r.error !== undefined) {
      const c = r?.error ?? 'plan_running';
      const findings: CheckFinding[] = r?.error !== undefined ? [{ check: 'plan', verdict: 'blocks', objectId: 'plan', code: c, message: 'The plan could not be made' }] : [];
      const dto: PlanDTO = { ...base, changes: [], findings, blocked: r?.error !== undefined || row.status === 'failed', reportMarkdown: '' };
      return { ...dto, reportMarkdown: row.status === 'running' ? '' : renderPlanReport(dto) };
    }
    return { ...base, changes: r.changes, findings: r.findings, blocked: r.blocked, reportMarkdown: r.reportMarkdown, approved: r.approvals.some((a) => a.bodyHash === r.bodyHash && a.targetHash === (row.target_hash ?? '')) };
  }

  async get(ctx: TenantContext, id: string): Promise<PlanDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await configGate(tx, ctx, 'plan');
      const row = await this.#row(tx, ctx.workspaceId, id);
      if (!row) throw notFound();
      return this.#dto(row);
    });
  }

  /**
   * A second person approves the plan: a signed-in admin with `manage_workspace` (a key never approves). The approval is the person, the plan's body hash, its target hash
   * and the blocker codes the approver lets the applier accept, recorded here; the apply uses an approval of someone other than the applier, whose accept set
   * covers the applier's. The target hash is the one the plan stored when it was made; what really binds the apply to the state it was planned against is the
   * apply's own check under its lock (the plan hash and the changes hash), not the copy of it kept in the approval.
   */
  async approve(ctx: TenantContext, id: string, body: ApprovePlanRequest = {}): Promise<PlanDTO> {
    if (ctx.actor.apiKeyId || ctx.actor.kind !== 'user' || !ctx.actor.userId || ctx.actor.breakGlass) throw new PlatformError('forbidden', 'A plan is approved by a signed-in admin session only');
    return this.db.withTenant(ctx, async (tx) => {
      const ws = ctx.workspaceId;
      await assertPermission(tx, ws, 'manage_workspace');
      // locked: an apply that marks the plan applied at this moment and this approval cannot interleave (and two approvals cannot overwrite each other)
      const row = await this.#row(tx, ws, id, true);
      if (!row) throw notFound();
      this.#assertUsable(row);
      const r = row.result!;
      if (bodyHashOf(this.#body(row)) !== r.bodyHash) throw refusal('conflict', 'The stored plan was changed', 'plan_tampered');
      const approval: Approval = { by: ctx.actor.userId!, at: this.#now().toISOString(), bodyHash: r.bodyHash, targetHash: row.target_hash ?? '', accept: [...new Set(body.accept ?? [])].sort() };
      r.approvals = [...r.approvals.filter((a) => a.by !== approval.by), approval];
      const done = await sql`update public.config_plans set result = ${JSON.stringify(r)}::jsonb where workspace_id = ${ws}::uuid and id = ${id}::uuid and status = 'ready'`.execute(tx);
      if (Number(done.numAffectedRows ?? 0) !== 1) throw refusal('conflict', 'The plan is not ready', 'plan_not_ready');
      await writeAuditEntry(tx, ctx, { action: 'config.plan.approve', targetType: 'workspace', targetId: ws, data: { planId: id } });
      return this.#dto(row);
    });
  }

  #body(row: PlanRow): PlanRequest {
    const { actor: _actor, ...req } = row.request;
    return req as PlanRequest;
  }

  #assertUsable(row: PlanRow): void {
    if (row.status === 'applied') throw refusal('conflict', 'The plan was applied', 'plan_not_ready');
    if (this.#now().getTime() > new Date(row.expires_at).getTime()) throw refusal('conflict', 'The plan expired', 'plan_expired');
    if (row.status !== 'ready' || !row.result || row.result.error !== undefined) throw refusal('conflict', 'The plan is not ready', 'plan_not_ready');
  }

  /**
   * What `accept` may cover: nothing of the package, the platform or the plan's own failure; in dev (and development) any other blocking code; anywhere else
   * only `drift`. A blocker still standing refuses the apply with the codes.
   */
  #assertAccepted(findings: readonly CheckFinding[], accept: readonly string[], environment: string): void {
    const may = (f: CheckFinding): boolean => !HARD_CHECKS.has(f.check) && accept.includes(f.code) && (DEV.test(environment) || f.code === 'drift');
    const standing = [...new Set(findings.filter((f) => f.verdict === 'blocks' && !may(f)).map((f) => f.code))].sort();
    if (standing.length > 0) throw refusal('conflict', 'The plan is blocked', 'plan_blocked', { codes: standing });
  }

  /** Applies the plan by id: exactly the planned changes, with the recorded approval of someone other than the applier. */
  async applyPlan(ctx: TenantContext, body: ApplyPlanRequest): Promise<ApplyResultDTO> {
    const { row, environment, approvedBy } = await this.db.withTenant(ctx, async (tx) => {
      const actor = await configGate(tx, ctx, 'apply');
      const r = await this.#row(tx, ctx.workspaceId, body.planId);
      if (!r) throw notFound();
      this.#assertUsable(r);
      const res = r.result!;
      if (bodyHashOf(this.#body(r)) !== res.bodyHash) throw refusal('conflict', 'The stored plan was changed', 'plan_tampered');
      const policy = await this.apply.policyIn(tx, ctx.workspaceId);
      if (!policy.environment) throw refusal('invalid_config', 'The environment of this workspace is not set', 'environment_not_set');
      if (policy.environment !== r.request.environment.name) throw refusal('conflict', 'The environment of this workspace is not the one of the plan', 'environment_changed');
      const accept = [...new Set(body.accept ?? [])];
      this.#assertAccepted(res.findings, accept, policy.environment);
      const me = new Set([actor.userId, ctx.actor.userId].filter((x): x is string => !!x));
      const valid = res.approvals.filter((a) => !me.has(a.by) && a.bodyHash === res.bodyHash && a.targetHash === (r.target_hash ?? ''));
      // the approval covers exactly what its approver let through: the applier cannot accept more than that
      const approved = valid.find((a) => accept.every((c) => (a.accept ?? []).includes(c)));
      if (valid.length > 0 && !approved) {
        const allowed = new Set(valid.flatMap((a) => a.accept ?? []));
        throw refusal('conflict', 'The approval does not cover the codes this apply accepts', 'accept_not_approved', { codes: accept.filter((c) => !allowed.has(c)).sort() });
      }
      return { row: r, environment: policy.environment, approvedBy: approved?.by };
    });
    const req = this.#body(row);
    const parsed = parsePackage(new Map(Object.entries(req.files)));
    return this.apply.applyModel(ctx, withSentSchedules(parsed.model, req.environment), {
      planHash: row.target_hash ?? '',
      planId: row.id,
      plannedChangesHash: row.result!.changesHash,
      accept: body.accept,
      approvedBy,
      values: req.environment.values,
      deployment: { environment, ...(body.commit ? { commit: body.commit } : {}) },
      recheck: (tx, a) => this.#recheckData(tx, ctx, req, environment, body.accept ?? [], a),
    });
  }

  /**
   * The data checks and the secret-name check again, at apply: what a plan reported about rows may be a day old (a column that was empty can hold data now). Runs in the apply's own transaction, under
   * its lock and on the state it read, so nothing can slip in between the check and the appliers that a config apply could change; the rows are read in that transaction
   * as the tenant (the DDL transaction is read committed, where the schema-version guard runs, so no second connection is needed; the apply's own lock holds other
   * config applies off and a row written later still lands before or after the whole apply). Every blocking finding must be covered by the accept codes of this apply
   * (and so of the approval, checked before), which only the dev environment allows: a blocker that still stands refuses the apply with `plan_blocked`.
   */
  async #recheckData(tx: Transaction<DB>, ctx: TenantContext, req: PlanRequest, environment: string, accept: readonly string[], a: { current: PackageModel; desired: PackageModel; changes: Change[] }): Promise<void> {
    const mode = (await withRole(tx, 'wb_app', async () => (await sql<{ config_mode: string }>`select config_mode from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0]))?.config_mode === 'locked' ? 'locked' : 'open';
    const input: CheckInput = {
      tx, ctx, now: this.#now(), reader: (fn) => withRole(tx, 'wb_app', () => fn(tx)), current: a.current, desired: a.desired, resolved: a.desired, changes: a.changes, env: req.environment, replay: req.replay ?? 0, paused: [],
      minPlatformVersion: req.minPlatformVersion, platformVersion: this.#platformVersion, configMode: mode, budgetMs: APPLY_SHADOW_MS,
    };
    // the secret names again too (plans live a day: a secret deleted since is `secret_unset`, a hard check no accept code covers); names only, never a value
    const fresh = [...(await dataSafetyCheck.run(input)).map((f) => ({ ...f, check: f.check || dataSafetyCheck.name })), ...(await withRole(tx, 'wb_app', () => secretsCheck.run(input))).map((f) => ({ ...f, check: f.check || secretsCheck.name }))];
    // the shadow checks that read rows and history, again: a row written since the plan, or a move since, can make the new rules fail (`rule_impact_errors`, `replay_errors`);
    // each is held to APPLY_SHADOW_MS, and what a spent budget leaves unjudged only warns (it never blocks)
    for (const check of [rulesImpactCheck, replayCheck]) fresh.push(...(await check.run(input)).map((f) => ({ ...f, check: f.check || check.name })));
    this.#assertAccepted(fresh, accept, environment);
  }

  /**
   * Open mode only (a locked workspace is `config_locked`): the plan is made at once and returned. It is applied only when it is already approved by a second
   * person and nothing blocks it: a push never approves itself (whether a workspace may be exempt from four eyes is an open decision, not built), so a new
   * push answers `needs: approval`.
   */
  async push(ctx: TenantContext, body: PushRequest): Promise<PushResultDTO> {
    const { accept, commit, ...req } = body;
    const id = await this.db.withTenant(ctx, async (tx) => {
      const mode = (await sql<{ config_mode: string }>`select config_mode from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0]?.config_mode;
      await configGate(tx, ctx, 'apply');
      if (mode !== 'open') throw refusal('forbidden', 'A locked workspace changes by plan and approval only', 'config_locked');
      return this.#insert(tx, ctx, req);
    });
    // three short steps, like the plan job: no transaction is open while the plan computes (an idle one is killed at 10 s, and this plan row would stay `running`)
    const row = await this.db.withTenant(ctx, (tx) => this.#row(tx, ctx.workspaceId, id));
    const out = await this.make(ctx.workspaceId, row!);
    await this.db.withTenant(ctx, (tx) => this.#finish(tx, ctx.workspaceId, id, out));
    const plan = await this.get(ctx, id);
    if (plan.status !== 'ready') return { plan, deployment: null, needs: null };
    const blockers = plan.findings.filter((f) => f.verdict === 'blocks');
    let needs: PushResultDTO['needs'] = null;
    try {
      const env = req.environment.name;
      this.#assertAccepted(plan.findings, accept ?? [], env);
    } catch (e) {
      if (!(e instanceof PlatformError)) throw e;
      needs = blockers.length > 0 ? 'accept' : null;
    }
    if (needs === null && !plan.approved) needs = 'approval';
    return { plan, deployment: needs === null ? await this.applyPlan(ctx, { planId: id, accept, commit }) : null, needs };
  }

  /**
   * What the request's files would change in this workspace, as the plan computes it (placeholders resolved with the environment's values, schedules gated for
   * the environment, the applied renames): the changes only, as paths and keys. Read only, on the primary, and nothing is stored. The right is a plan's.
   */
  async diff(ctx: TenantContext, req: PlanRequest): Promise<ConfigDiffDTO> {
    return this.db.withTenantRead(
      ctx,
      async (tx) => {
        await configGate(tx, ctx, 'plan');
        const environment = await this.#environmentOf(tx, ctx.workspaceId, req.environment.name);
        const parsed = parsePackage(new Map(Object.entries(req.files)));
        const issues = [...parsed.issues, ...lintPackage(parsed.model)].filter((i) => i.severity === 'error');
        if (issues.length > 0) throw refusal('invalid_config', 'The package has errors (wb lint names them)', 'package_invalid', { found: issues.slice(0, 50).map((i) => ({ path: i.path, code: i.code })) });
        const a = await this.apply.analyse(tx, ctx, withSentSchedules(parsed.model, req.environment), { values: req.environment.values, environment, rowsReader: snapshotReader(this.db, tx, ctx, { primary: true }) });
        return { changes: a.changes.map(sanitizeChange) };
      },
      { snapshot: true, primary: true },
    );
  }

  async getDeployment(ctx: TenantContext, id: string): Promise<DeploymentDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await configGate(tx, ctx, 'read');
      if (!UUID_RE.test(id)) throw notFound();
      const r = (
        await sql<{ id: string; plan_id: string | null; commit: string | null; environment: string; actor_kind: 'user' | 'api_key'; started_at: Date; finished_at: Date | null; result: string | null; verify: DeploymentDTO['verify']; watch: DeploymentDTO['watch'] }>`
          select id, plan_id, "commit", environment, actor_kind, started_at, finished_at, result, verify, watch from public.config_deployments where workspace_id = ${ctx.workspaceId}::uuid and id = ${id}::uuid`.execute(tx)
      ).rows[0];
      if (!r) throw notFound();
      return {
        id: r.id, planId: r.plan_id, commit: r.commit, environment: r.environment, actorKind: r.actor_kind, startedAt: new Date(r.started_at).toISOString(),
        finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null, result: r.result, verify: r.verify, watch: r.watch,
      };
    });
  }
}
