import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Inject } from '@nestjs/common';
import { buildRefGraph } from '@wb/config-format';
import { uuidv7, type QueueMessage, type VerifyAcceptedDTO, type VerifyAccessTest, type VerifyDTO, type VerifyRequest } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { JOBS_PORT, type JobsPort } from '../../../common/jobs/jobs.port';
import { notFound, PlatformError } from '../../../common/errors';
import { SYSTEM_ACTOR, type Actor, type TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { assertPermission, hasPermission } from '../../tables/permission';
import { ExplainService } from '../../access/explain.service';
import { EngineService } from '../../engine/engine.service';
import { FormsService } from '../../forms/forms.service';
import { InflowConnectionsService } from '../../inflow/connections/connections.service';
import { InflowPreviewService } from '../../inflow/preview/preview.service';
import { IntegrationsService } from '../../integrations/integrations.service';
import { withRole } from '../../tables/ddl/ddl-executor';
import { configWriteContext, keyCreator, type ConfigActor } from '../config-auth';
import { ConfigExportService } from '../export/config-export.service';
import { accessRows, affected, capRows, carriedRows, connectorCallRow, postCommitRows, previewRow, reportRow, row, sampleRow, skip, unhandledRows, type VerifyRow } from './verify-rows';

export const VERIFY_JOB_KIND = 'config.verify';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Cost bounds of one verify: after the deadline the checks not started are `skipped`, never silently passed. */
export const verifyLimits: { deadlineMs: number; callTimeoutMs: number; operationsPerConnector: number; now: () => number } = { deadlineMs: 5 * 60_000, callTimeoutMs: 10_000, operationsPerConnector: 20, now: () => Date.now() };

interface Payload {
  deploymentId: string;
  actor: Actor;
  accessTests: VerifyAccessTest[];
  /** The run token the POST answered; absent on a message queued before the token existed. */
  runId?: string;
}

/** What a failed check says: the code of a platform error, or `internal`. Never a message (a stranger's code, a driver or an upstream can put values in one). */
const codeOf = (e: unknown): string => (e instanceof PlatformError ? e.code : 'internal');

/** A check that could not run for a reason that is not a finding about the object (a missing right, a rate limit): a blocking skip, never a pass and never a failure of the object. */
function blockedRow(e: unknown, objectId: string, check: string): VerifyRow | null {
  if (!(e instanceof PlatformError)) return null;
  if (e.status >= 401 && e.status <= 403) return skip(objectId, check, `the caller may not run this check (${e.code})`, true);
  if (e.code === 'rate_limited') return skip(objectId, check, 'rate limited', true);
  return null;
}

/**
 * `wb verify` (spec 2026-10-16 section 4.4): after a deploy, says what works and what fails, tied to the objects that deployment changed (the objects
 * whose recorded hash it wrote) and to every caller of a changed function. It reads and tests; it never writes workspace data, and it NEVER calls a write
 * operation of a connector (a connector test goes through `integrations.execute` with `test: true`, `requireReadOnly: true`, and only for operations the
 * connector declares read-only). Rows carry keys, statuses and counts: the detail passes through the leak guard before it is stored or shown.
 *
 * It runs as a job like a plan (`config.verify`); the result is stored in `config_deployments.verify` with `finishedAt`, and read with `GET config/verify/:id`.
 * The scope is `config:plan` (config-auth already counts verify with plan: it changes nothing and reads like a plan).
 */
@Injectable()
export class ConfigVerifyService {
  readonly #log = new Logger(ConfigVerifyService.name);

  constructor(
    private readonly db: DbService,
    private readonly refs: ModuleRef,
    private readonly engine: EngineService,
    private readonly exporter: ConfigExportService,
    @Inject(JOBS_PORT) private readonly jobs: JobsPort,
  ) {}

  #get<T>(token: new (...args: never[]) => T): T {
    return this.refs.get(token, { strict: false });
  }

  /** The same right a plan needs, checked in the database: a key's creator must still hold it; a break-glass session reads only. */
  async #gate(tx: Transaction<DB>, ctx: TenantContext): Promise<ConfigActor> {
    const ws = ctx.workspaceId;
    if (ctx.actor.apiKeyId) return { kind: 'key', userId: await keyCreator(tx, ws, ctx.actor.apiKeyId, 'plan'), apiKeyId: ctx.actor.apiKeyId };
    if (ctx.actor.kind !== 'user' || !ctx.actor.userId) throw new PlatformError('forbidden', 'Config needs a signed-in user or an API key');
    if (ctx.actor.breakGlass) throw new PlatformError('forbidden', 'A break-glass session reads only');
    if (!(await hasPermission(tx, ws, 'manage_workspace'))) await assertPermission(tx, ws, 'manage_tables');
    return { kind: 'user', userId: ctx.actor.userId };
  }

  async #deployment(tx: Transaction<DB>, ws: string, id: string | undefined): Promise<{ id: string; verify: VerifyDTO | null }> {
    if (id !== undefined && !UUID_RE.test(id)) throw notFound();
    const q =
      id === undefined
        ? sql<{ id: string; verify: VerifyDTO | null }>`select id, verify from public.config_deployments where workspace_id = ${ws}::uuid order by started_at desc, id desc limit 1`
        : sql<{ id: string; verify: VerifyDTO | null }>`select id, verify from public.config_deployments where workspace_id = ${ws}::uuid and id = ${id}::uuid`;
    const r = (await q.execute(tx)).rows[0];
    if (!r) throw notFound();
    return r;
  }

  /** 202: marks the stored result as not finished and queues the job, in one transaction. */
  async request(ctx: TenantContext, req: VerifyRequest): Promise<VerifyAcceptedDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#gate(tx, ctx);
      const dep = await this.#deployment(tx, ctx.workspaceId, req.deploymentId);
      // the previous rows stay (the post-commit failures an apply recorded are read from them), the finish mark goes: a reader waits for the new one
      const kept = dep.verify?.rows ?? [];
      const runId = uuidv7();
      await sql`update public.config_deployments set verify = ${JSON.stringify({ deploymentId: dep.id, rows: kept, runId })}::jsonb where workspace_id = ${ctx.workspaceId}::uuid and id = ${dep.id}::uuid`.execute(tx);
      const actor: Actor = { kind: ctx.actor.kind, userId: ctx.actor.userId, roles: ctx.actor.roles, attributes: {}, ...(ctx.actor.apiKeyId ? { apiKeyId: ctx.actor.apiKeyId } : {}) };
      const payload: Payload = { deploymentId: dep.id, actor, accessTests: req.accessTests ?? [], runId };
      const msg: QueueMessage = { workspaceId: ctx.workspaceId, kind: VERIFY_JOB_KIND, jobId: runId, idempotencyKey: `${VERIFY_JOB_KIND}:${dep.id}:${uuidv7()}`, depth: 0, rootRunId: null, payload: payload as unknown as Record<string, unknown> };
      await this.jobs.enqueue(tx, msg);
      return { deploymentId: dep.id, runId };
    });
  }

  /** The stored result of a deployment (`rows: []` and no `finishedAt` while the run is in flight or none was asked). */
  async get(ctx: TenantContext, deploymentId: string): Promise<VerifyDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await this.#gate(tx, ctx);
      const dep = await this.#deployment(tx, ctx.workspaceId, deploymentId);
      return dep.verify ?? { deploymentId: dep.id, rows: [] };
    });
  }

  /** The worker's entry. A payload that cannot be run stores a failing result (a CLI waiting for it is not left to wait out its deadline). */
  async runInJob(ws: string, payload: unknown): Promise<void> {
    const p = payload as Partial<Payload> | null;
    const deploymentId = p && typeof p.deploymentId === 'string' && UUID_RE.test(p.deploymentId) ? p.deploymentId : null;
    const runId = p && typeof p.runId === 'string' ? p.runId : undefined;
    if (!p || deploymentId === null) {
      this.#log.warn('config verify job with a malformed payload (no deployment), dropped');
      return;
    }
    if (!p.actor || typeof p.actor !== 'object') {
      this.#log.warn(`config verify of ${deploymentId} has a malformed payload`);
      await this.#storeFailure({ workspaceId: ws, actor: SYSTEM_ACTOR, requestId: `config-verify-${deploymentId}` }, deploymentId, runId, row('deployment', 'verify', 'failing', 'the verify could not run (malformed_payload)'));
      return;
    }
    const ctx: TenantContext = { workspaceId: ws, actor: p.actor, requestId: `config-verify-${deploymentId}` };
    try {
      await this.verify(ctx, deploymentId, { accessTests: Array.isArray(p.accessTests) ? p.accessTests : [], recheckKey: true, ...(runId !== undefined ? { runId } : {}) });
    } catch (err) {
      // what is inside an error is never stored: the class of the failure and its code
      this.#log.warn(`config verify of ${deploymentId} failed (${codeOf(err)}${err instanceof PlatformError ? '' : `, ${err instanceof Error ? err.constructor.name : typeof err}`})`);
      await this.#storeFailure(ctx, deploymentId, runId, row('deployment', 'verify', 'failing', `the verify could not run (${codeOf(err)})`));
    }
  }

  /** A job that died on every delivery leaves a finished result that says so, never a run in flight for ever. */
  async failInJob(ws: string, payload: unknown): Promise<void> {
    const p = payload as Partial<Payload> | null;
    if (!p || typeof p.deploymentId !== 'string' || !p.actor) return;
    await this.#storeFailure({ workspaceId: ws, actor: p.actor, requestId: `config-verify-${p.deploymentId}` }, p.deploymentId, p.runId, row('deployment', 'verify', 'failing', 'the verify job died (verify_job_dead)'));
  }

  /** The context's transaction; for the system actor (a payload with no actor) the worker's. */
  #inTx<T>(ctx: TenantContext, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    return ctx.actor.kind === 'system' ? this.db.withWorker(ctx.workspaceId, ctx.requestId, fn) : this.db.withTenant(ctx, fn);
  }

  /** The key of a run started with one is checked again where the work is done: a key revoked or expired after the POST, or no longer holding `config:plan`, starts no upstream call. */
  async #assertKeyLive(tx: Transaction<DB>, ws: string, keyId: string): Promise<void> {
    const live = await withRole(tx, 'wb_app', async () =>
      (await sql<{ ok: boolean }>`select true ok from public.api_keys where workspace_id = ${ws}::uuid and id = ${keyId}::uuid and revoked_at is null and expires_at > now() and 'config:plan' = any (scopes)`.execute(tx)).rows[0]?.ok === true,
    );
    if (!live) throw new PlatformError('forbidden', 'The API key of this verify is no longer valid', { reason: 'key_revoked' });
  }

  /**
   * Stores a finished result. With a run token the write is made only while the stored result is still that run's (or has no token): a run that was
   * superseded by a newer request (overlapping verifies) never overwrites the newer run's result.
   */
  async #store(ctx: TenantContext, deploymentId: string, rows: VerifyRow[], runId?: string): Promise<VerifyDTO> {
    const dto: VerifyDTO = { deploymentId, rows: capRows(rows), finishedAt: new Date().toISOString(), ...(runId === undefined ? {} : { runId }) };
    await this.#inTx(ctx, (tx) =>
      runId === undefined
        ? sql`update public.config_deployments set verify = ${JSON.stringify(dto)}::jsonb where workspace_id = ${ctx.workspaceId}::uuid and id = ${deploymentId}::uuid`.execute(tx)
        : sql`update public.config_deployments set verify = ${JSON.stringify(dto)}::jsonb where workspace_id = ${ctx.workspaceId}::uuid and id = ${deploymentId}::uuid and (verify->>'runId' is null or verify->>'runId' = ${runId})`.execute(tx),
    );
    return dto;
  }

  /** A verify that could not run: its failure row, and the failures the apply recorded (post-commit, apply) of the stored value, which it never erases. */
  async #storeFailure(ctx: TenantContext, deploymentId: string, runId: string | undefined, failure: VerifyRow): Promise<void> {
    let previous: VerifyDTO | null = null;
    try {
      previous = (await this.#inTx(ctx, async (tx) => (await sql<{ verify: VerifyDTO | null }>`select verify from public.config_deployments where workspace_id = ${ctx.workspaceId}::uuid and id = ${deploymentId}::uuid`.execute(tx)).rows[0]?.verify)) ?? null;
    } catch {
      /* the failure row is still stored */
    }
    await this.#store(ctx, deploymentId, [failure, ...carriedRows(previous)], runId);
  }

  /**
   * Verifies a deployment (default: the latest) and stores the result in its `verify` column. `accessTests` are the expectations of `tests/access/*.yaml`
   * (the server keeps no row for an access test, so the caller sends the files' content: see `wb verify`).
   */
  async verify(ctx: TenantContext, deploymentId?: string, opts: { accessTests?: readonly VerifyAccessTest[]; runId?: string; recheckKey?: boolean } = {}): Promise<VerifyDTO> {
    const ws = ctx.workspaceId;
    const { actor, dep, changed } = await this.db.withTenant(ctx, async (tx) => {
      if (opts.recheckKey && ctx.actor.apiKeyId) await this.#assertKeyLive(tx, ws, ctx.actor.apiKeyId);
      const actor = await this.#gate(tx, ctx);
      const dep = await this.#deployment(tx, ws, deploymentId);
      const changed = (await sql<{ object_id: string }>`select object_id from public.config_applied_objects where workspace_id = ${ws}::uuid and deployment_id = ${dep.id}::uuid order by object_id`.execute(tx)).rows.map((r) => r.object_id);
      return { actor, dep, changed };
    });
    // a run that a newer request superseded does no work: no upstream call, nothing stored (the newer run's result is the one that counts)
    const superseded = (stored: string | undefined): boolean => opts.runId !== undefined && stored !== undefined && stored !== opts.runId;
    if (superseded(dep.verify?.runId)) return dep.verify ?? { deploymentId: dep.id, rows: [] };
    const as = configWriteContext(ctx, actor);
    const rows: VerifyRow[] = [...postCommitRows(dep.verify)];
    const deadlineAt = verifyLimits.now() + verifyLimits.deadlineMs;

    // every caller of a changed function is checked too (the package's own reference graph over the live state)
    let usedBy = (_id: string): string[] => [];
    if (changed.some((id) => id.startsWith('function:'))) {
      const graph = buildRefGraph(await this.exporter.exportModel(as));
      usedBy = (id) => graph.usedBy(id);
    }
    const targets = affected(changed, usedBy);
    const callers = changed.filter((id) => id.startsWith('function:')).flatMap((id) => usedBy(id));

    // a stop: a newer request took over the stored result since this run began
    let stopped = false;
    const stillMine = async (): Promise<boolean> => {
      if (stopped) return false;
      if (opts.runId === undefined) return true;
      const cur = await this.db.withTenant(ctx, async (tx) => (await this.#deployment(tx, ws, dep.id)).verify?.runId);
      if (superseded(cur)) stopped = true;
      return !stopped;
    };
    const attempt = async (objectId: string, check: string, fn: () => Promise<VerifyRow[]>): Promise<void> => {
      if (stopped) return;
      if (verifyLimits.now() > deadlineAt) return void rows.push(skip(objectId, check, 'deadline passed before this check started', true));
      if (!(await stillMine())) return;
      try {
        rows.push(...(await fn()));
      } catch (e) {
        rows.push(blockedRow(e, objectId, check) ?? row(objectId, check, 'failing', `the check failed (${codeOf(e)})`));
      }
    };

    for (const id of targets) {
      const colon = id.indexOf(':');
      const kind = id.slice(0, colon);
      const key = id.slice(colon + 1);
      if (kind === 'workflow') {
        await attempt(id, 'samples', () => this.#workflow(as, actor, key, deadlineAt));
      } else if (kind === 'report') {
        await attempt(id, 'report_build', () => this.#report(as, key));
      } else if (kind === 'connector') {
        await attempt(id, 'connector_test', () => this.#connector(as, key, deadlineAt));
      } else if (kind === 'inflow') {
        await attempt(id, 'inflow', () => this.#inflow(as, key));
      } else if (kind === 'form') {
        await attempt(id, 'form_check', () => this.#form(as, key));
      }
    }
    // no kind passes unchecked in silence: whatever has no check here gets a row (a caller of a changed function that is not checked is blocking)
    rows.push(...unhandledRows(changed, callers));
    for (const t of opts.accessTests ?? []) await attempt(`accessTest:${t.key}`, 'access', () => this.#access(as, t));
    await attempt('deployment', 'schedules', () => this.#schedules(as, targets));
    // superseded while it ran: what it found is not stored over the newer run's result
    if (stopped) return dep.verify ?? { deploymentId: dep.id, rows: [] };
    return this.#store(ctx, dep.id, rows, opts.runId);
  }

  async #workflow(as: TenantContext, actor: ConfigActor, key: string, deadlineAt: number): Promise<VerifyRow[]> {
    const id = `workflow:${key}`;
    const wf = await this.db.withTenant(as, async (tx) => (await sql<{ id: string }>`select id from public.workflows where workspace_id = ${as.workspaceId}::uuid and key = ${key} and archived_at is null`.execute(tx)).rows[0]);
    if (!wf) return [skip(id, 'samples', 'the workflow is not in the workspace')];
    const left = deadlineAt - verifyLimits.now();
    const results = await this.engine.runSamples(as, wf.id, {}, { designChecked: actor.kind === 'key', budgetMs: Math.max(1, Math.min(left, 20_000)) });
    return [
      sampleRow(key, results),
      // The replay of the newest 50 transitions is the shadow replay of plan task 23, which is not on this server yet: said, not silently passed.
      skip(id, 'replay', 'replay of recent transitions is not available on this server yet'),
    ];
  }

  async #report(as: TenantContext, key: string): Promise<VerifyRow[]> {
    const r = await this.db.withTenant(as, async (tx) => (await sql<{ status: string }>`select status from public.reports where workspace_id = ${as.workspaceId}::uuid and key = ${key} and deleted_at is null`.execute(tx)).rows[0]);
    return [r ? reportRow(key, r.status) : skip(`report:${key}`, 'report_build', 'the report is not in the workspace')];
  }

  /**
   * The read-only operations of the connector, one test call each. A write operation is never called: it gets a `skipped` row. The flag is read from the
   * operation's row, and the call itself carries `requireReadOnly`, so a row changed between the read and the call is refused by the executor too.
   */
  async #connector(as: TenantContext, key: string, deadlineAt: number): Promise<VerifyRow[]> {
    const id = `connector:${key}`;
    const ops = await this.db.withTenant(as, async (tx) =>
      (
        await sql<{ key: string; read_only: boolean; inputs: { required?: boolean }[] | null; enabled: boolean }>`
          select o.key, o.read_only, o.inputs, c.enabled from public.connector_operations o join public.connectors c on c.id = o.connector_id and c.workspace_id = o.workspace_id
          where o.workspace_id = ${as.workspaceId}::uuid and c.key = ${key} order by o.key`.execute(tx)
      ).rows,
    );
    if (ops.length === 0) return [skip(id, 'connector_test', 'the connector has no operations in the workspace')];
    const out: VerifyRow[] = [];
    const integrations = this.#get(IntegrationsService);
    let called = 0;
    for (const op of ops) {
      const check = `connector_test:${op.key}`;
      if (!op.read_only) out.push(skip(id, check, 'write operation, never called by verify'));
      else if (!op.enabled) out.push(skip(id, check, 'the connector is turned off'));
      else if (Array.isArray(op.inputs) && op.inputs.some((i) => i?.required === true)) out.push(skip(id, check, 'the operation needs inputs verify does not have'));
      else if (called >= verifyLimits.operationsPerConnector || verifyLimits.now() > deadlineAt) out.push(skip(id, check, 'not called: the per-connector limit or the deadline was reached', true));
      else {
        called++;
        try {
          const r = await integrations.execute(as, { operation: `${key}.${op.key}`, inputs: {}, context: 'test', test: true, requireReadOnly: true, timeoutMs: verifyLimits.callTimeoutMs });
          out.push(connectorCallRow(key, op.key, r));
        } catch (e) {
          out.push(blockedRow(e, id, check) ?? row(id, check, 'failing', `the call could not be made (${codeOf(e)})`));
        }
      }
    }
    return out;
  }

  /** The connection test and the preview of the sync (the preview is the 20-row dry run through the mapping: column checks and a row count are all that is kept). */
  async #inflow(as: TenantContext, key: string): Promise<VerifyRow[]> {
    const id = `inflow:${key}`;
    const s = await this.db.withTenant(as, async (tx) =>
      (await sql<{ sync_id: string; connection_id: string }>`select s.id sync_id, s.connection_id from public.inflow_syncs s where s.workspace_id = ${as.workspaceId}::uuid and s.key = ${key}`.execute(tx)).rows[0],
    );
    if (!s) return [skip(id, 'inflow_connection', 'the inflow is not in the workspace')];
    const out: VerifyRow[] = [];
    try {
      // no-store: verify leaves inflow_connections.status and last_tested_at as they are
      const t = await this.#get(InflowConnectionsService).test(as, s.connection_id, { store: false });
      out.push(row(id, 'inflow_connection', t.ok ? 'working' : 'failing', t.ok ? 'connection test passed' : `connection test failed${t.status !== null ? ` (HTTP ${t.status})` : ''}`));
    } catch (e) {
      out.push(blockedRow(e, id, 'inflow_connection') ?? row(id, 'inflow_connection', 'failing', `the connection test could not run (${codeOf(e)})`));
    }
    try {
      out.push(previewRow(key, await this.#get(InflowPreviewService).preview(as, s.sync_id, {}, { verify: true })));
    } catch (e) {
      // the same classes as every other check: a rate limit or a missing right is a blocking skip
      out.push(blockedRow(e, id, 'inflow_preview') ?? row(id, 'inflow_preview', 'failing', `the preview could not run (${codeOf(e)})`));
    }
    return out;
  }

  /** The form check on the published version (the newest version when none is published). Paths of the problems only. */
  async #form(as: TenantContext, key: string): Promise<VerifyRow[]> {
    const id = `form:${key}`;
    const v = await this.db.withTenant(as, async (tx) =>
      (
        await sql<{ version_id: string }>`
          select coalesce(f.published_version_id, (select fv.id from public.form_versions fv where fv.workspace_id = f.workspace_id and fv.form_id = f.id order by fv.version desc limit 1)) version_id
          from public.forms f where f.workspace_id = ${as.workspaceId}::uuid and f.key = ${key} and f.archived_at is null`.execute(tx)
      ).rows[0],
    );
    if (!v?.version_id) return [skip(id, 'form_check', 'the form has no version in the workspace')];
    const report = await this.#get(FormsService).check(as, v.version_id);
    return [row(id, 'form_check', report.ok ? 'working' : 'failing', report.ok ? 'form check passed' : `${report.problems.length} problems at: ${[...new Set(report.problems.map((p) => p.path))].slice(0, 5).join(', ')}`)];
  }

  /** One access expectation, checked by view-as (the same decisions enforcement uses). */
  async #access(as: TenantContext, t: VerifyAccessTest): Promise<VerifyRow[]> {
    const id = `accessTest:${t.key}`;
    const table = await this.db.withTenant(as, async (tx) => (await sql<{ id: string }>`select id from public.data_tables where workspace_id = ${as.workspaceId}::uuid and key = ${t.table} and archived_at is null`.execute(tx)).rows[0]);
    if (!table) return [row(id, 'access', 'failing', `table ${t.table} is not in the workspace`)];
    let result;
    try {
      result = await this.#get(ExplainService).explain(as, table.id, null, { roleKey: t.role });
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'unknown_role') return [row(id, 'access', 'failing', `role ${t.role} is not in the workspace`)];
      throw e;
    }
    return accessRows(t, result.access);
  }

  /** Every schedule of the checked workflows, reports and inflows that is enabled has a next run; a paused one is `skipped`. */
  async #schedules(as: TenantContext, targets: readonly string[]): Promise<VerifyRow[]> {
    const ws = as.workspaceId;
    const keys = (kind: string): string[] => targets.filter((t) => t.startsWith(`${kind}:`)).map((t) => t.slice(kind.length + 1));
    const workflows = keys('workflow');
    const reports = keys('report');
    const inflows = keys('inflow');
    if (workflows.length + reports.length + inflows.length === 0) return [];
    const out: VerifyRow[] = [];
    const next = (id: string, enabled: boolean, nextAt: Date | null): void => void out.push(!enabled ? skip(id, 'schedule', 'schedule is paused') : nextAt ? row(id, 'schedule', 'working', 'registered with a next run') : row(id, 'schedule', 'failing', 'enabled but no next run is registered'));
    await this.db.withTenant(as, async (tx) => {
      if (workflows.length > 0) {
        const r = await sql<{ wf: string; key: string | null; enabled: boolean; next_run_at: Date | null }>`
          select w.key wf, i.key, i.enabled, i.next_run_at from public.invokers i join public.workflows w on w.id = i.workflow_id and w.workspace_id = i.workspace_id
          where i.workspace_id = ${ws}::uuid and i.kind = 'schedule' and w.key = any (${workflows}::text[]) order by w.key, i.key`.execute(tx);
        for (const x of r.rows) next(`workflow:${x.wf}.${x.key ?? ''}`, x.enabled, x.next_run_at);
      }
      if (reports.length > 0) {
        const r = await sql<{ key: string; next_refresh_at: Date | null }>`
          select key, next_refresh_at from public.reports where workspace_id = ${ws}::uuid and deleted_at is null and schedule_cron is not null and key = any (${reports}::text[]) order by key`.execute(tx);
        for (const x of r.rows) next(`report:${x.key}`, true, x.next_refresh_at);
      }
      if (inflows.length > 0) {
        const r = await sql<{ key: string; enabled: boolean; next_run_at: Date | null }>`
          select key, enabled, next_run_at from public.inflow_syncs where workspace_id = ${ws}::uuid and trigger = 'schedule' and key = any (${inflows}::text[]) order by key`.execute(tx);
        for (const x of r.rows) next(`inflow:${x.key}`, x.enabled, x.next_run_at);
      }
    });
    return out;
  }
}
