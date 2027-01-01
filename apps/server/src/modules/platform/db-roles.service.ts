import { Injectable, Logger } from '@nestjs/common';
import {
  type DbRoleActionResultDTO,
  type DbRoleProblem,
  type DbRolesQuery,
  type Page,
  type PlatformAuditEntryDTO,
  PlatformAuditEntryDTOSchema,
  type WorkspaceDbRoleDetailDTO,
  type WorkspaceDbRoleHealthDTO,
  WorkspaceDbRoleHealthDTOSchema,
} from '@wb/types';
import { CompiledQuery, sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import { DdlPool } from '../../db/ddl-pool';
import type { DB } from '../../db/schema.generated';
import { WorkspaceSchemas } from '../tables/workspace-schemas';
import { loadFacts, type RunQuery } from './db-roles.facts';
import { evaluate, repairPlan, roleName, type Verdict } from './db-roles.logic';
import { PlatformAuditService } from './platform-audit.service';
import type { PlatformContext } from './platform-context';

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | Date).toISOString());
/** The facts read is keyed by the role's own pg_shdepend rows; the timeout bounds it anyway. */
const CHECK_STATEMENT_TIMEOUT = '20s';

interface HealthRow {
  workspace_id: string;
  workspace_slug: string;
  role_name: string;
  schema_name: string;
  table_count: number;
  status: string;
  problems: DbRoleProblem[];
  checked_at: unknown;
  repaired_at: unknown;
}

const toHealth = (r: HealthRow): WorkspaceDbRoleHealthDTO =>
  WorkspaceDbRoleHealthDTOSchema.parse({
    workspaceId: r.workspace_id,
    workspaceSlug: r.workspace_slug,
    roleName: r.role_name,
    schemaName: r.schema_name,
    tableCount: r.table_count,
    status: r.status,
    problems: r.problems,
    checkedAt: iso(r.checked_at),
    repairedAt: iso(r.repaired_at),
  });

/** A parameterised read on a Kysely transaction. */
const txRunner = (tx: Transaction<DB>): RunQuery => async (text, params) => (await tx.executeQuery(CompiledQuery.raw(text, params))).rows as Record<string, unknown>[];

/**
 * Per-workspace database roles (Track X2, D7): list, detail and the three actions. Isolation (D9): every identifier is derived
 * from ONE workspace id taken from the route or the job row (`roleName(ws)`, `WorkspaceSchemas.of`); no method takes a second
 * workspace or any name from the request. Reads and the health row run in `withPlatformWorker(ctx, ws, …)` (worker claims for
 * exactly that workspace); every create, grant and revoke runs through `DdlPool` as wb_ddl, in one transaction per action
 * under a per-workspace advisory lock; every action, failed ones included, writes its audit row.
 */
@Injectable()
export class DbRolesService {
  readonly #logger = new Logger(DbRolesService.name);

  constructor(
    private readonly db: DbService,
    private readonly ddl: DdlPool,
    private readonly audit: PlatformAuditService,
  ) {}

  /** GET /v1/platform/db-roles: the workspaces with their last stored health (never checked = unknown). Keyset by workspace id. */
  async list(ctx: PlatformContext, q: DbRolesQuery): Promise<Page<WorkspaceDbRoleHealthDTO>> {
    const limit = q.limit ?? 50;
    const before = q.before !== undefined && /^[0-9a-f-]{36}$/i.test(q.before) ? q.before : null;
    if (q.before !== undefined && before === null) throw new PlatformError('invalid_cursor', 'Invalid cursor');
    return this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<HealthRow>`
        select workspace_id::text as workspace_id, workspace_slug, role_name, schema_name, table_count, status, problems, checked_at, repaired_at
        from private.platform_db_roles(${q.status ?? null}, ${before}::uuid, ${limit}::int, null::uuid)`.execute(tx);
      const items = r.rows.map(toHealth);
      return { items, nextCursor: r.rows.length >= limit ? r.rows[r.rows.length - 1].workspace_id : null };
    });
  }

  /** GET /v1/platform/db-roles/:id: the live grants per table against the expected ones, and the last 20 role audit entries. */
  async detail(ctx: PlatformContext, ws: string): Promise<WorkspaceDbRoleDetailDTO> {
    return this.db.withPlatform(ctx, async (tx) => {
      const row = (
        await sql<HealthRow>`
          select workspace_id::text as workspace_id, workspace_slug, role_name, schema_name, table_count, status, problems, checked_at, repaired_at
          from private.platform_db_roles(null, null, 1, ${ws}::uuid)`.execute(tx)
      ).rows[0];
      if (!row) throw new PlatformError('not_found', 'Not found');
      await sql`select set_config('statement_timeout', ${CHECK_STATEMENT_TIMEOUT}, true)`.execute(tx);
      const verdict = evaluate(await loadFacts(txRunner(tx), roleName(ws), row.schema_name));
      const audit = await sql<{ dto: unknown }>`select dto from private.platform_audit_list('platform.db_roles.', null, ${ws}, null, 20)`.execute(tx);
      return {
        ...toHealth({ ...row, status: verdict.status, problems: verdict.problems, table_count: verdict.tableCount }),
        grants: verdict.grants,
        recentAudit: audit.rows.map((x): PlatformAuditEntryDTO => PlatformAuditEntryDTOSchema.parse(x.dto)),
      };
    });
  }

  /** POST …/check: reads the catalog now, stores the verdict, audits. Changes nothing in the database roles. */
  async check(ctx: PlatformContext, ws: string, reason: string): Promise<DbRoleActionResultDTO> {
    return this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      const { health, verdict } = await this.checkInTx(tx, ws, { repaired: false });
      await this.audit.writeBoth(tx, ctx, ws, {
        action: 'platform.db_roles.checked',
        targetType: 'workspace',
        targetId: ws,
        reason,
        data: { reason, status: verdict.status, problems: verdict.problems.length },
      });
      return { health, changed: [] };
    });
  }

  /** POST …/resync: re-grants exactly the expected privileges and revokes the stray ones. A missing role is a 409 (use recreate-role). */
  resync(ctx: PlatformContext, ws: string, reason: string): Promise<DbRoleActionResultDTO> {
    return this.#repair(ctx, ws, reason, { createMissing: false, action: 'platform.db_roles.resynced' });
  }

  /** POST …/recreate-role: creates the missing role (a present one is left alone), then resyncs. The route requires the typed role name. */
  recreate(ctx: PlatformContext, ws: string, reason: string): Promise<DbRoleActionResultDTO> {
    return this.#repair(ctx, ws, reason, { createMissing: true, action: 'platform.db_roles.recreated' });
  }

  /**
   * Reads the facts of `ws` in `tx` (a platform worker or wb_worker transaction for `ws`), stores the verdict in the health row
   * and returns it. `repaired` also stamps `repaired_at`. The scheduled check and the check action both come through here.
   */
  async checkInTx(tx: Transaction<DB>, ws: string, opts: { repaired: boolean }): Promise<{ health: WorkspaceDbRoleHealthDTO; verdict: Verdict; previous: string | null }> {
    const w = (await sql<{ slug: string }>`select slug from public.workspaces where id = ${ws}::uuid and status in ('active', 'suspended')`.execute(tx)).rows[0];
    if (!w) throw new PlatformError('not_found', 'Not found');
    const schema = await WorkspaceSchemas.of(tx, ws);
    await sql`select set_config('statement_timeout', ${CHECK_STATEMENT_TIMEOUT}, true)`.execute(tx);
    const verdict = evaluate(await loadFacts(txRunner(tx), roleName(ws), schema));
    const previous = (await sql<{ status: string }>`select status from public.workspace_db_role_health where workspace_id = ${ws}::uuid`.execute(tx)).rows[0]?.status ?? null;
    const row = (
      await sql<HealthRow>`
        insert into public.workspace_db_role_health as h (workspace_id, role_name, schema_name, table_count, status, problems, checked_at, repaired_at)
        values (${ws}::uuid, ${roleName(ws)}, ${schema}, ${verdict.tableCount}, ${verdict.status}, ${JSON.stringify(verdict.problems)}::jsonb, now(), ${opts.repaired ? sql`now()` : sql`null`})
        on conflict (workspace_id) do update
          set role_name = excluded.role_name, schema_name = excluded.schema_name, table_count = excluded.table_count,
              status = excluded.status, problems = excluded.problems, checked_at = excluded.checked_at,
              repaired_at = case when ${opts.repaired} then excluded.checked_at else h.repaired_at end
        returning h.workspace_id::text as workspace_id, ${w.slug}::text as workspace_slug, h.role_name, h.schema_name, h.table_count, h.status, h.problems, h.checked_at, h.repaired_at`.execute(tx)
    ).rows[0];
    return { health: toHealth(row), verdict, previous };
  }

  async #repair(ctx: PlatformContext, ws: string, reason: string, o: { createMissing: boolean; action: string }): Promise<DbRoleActionResultDTO> {
    const role = roleName(ws);
    // 1. the workspace must exist and be live; its schema comes from the key (never from the request)
    const schema = await this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      const w = (await sql<{ status: string }>`select status from public.workspaces where id = ${ws}::uuid for share`.execute(tx)).rows[0];
      if (!w) throw new PlatformError('not_found', 'Not found');
      if (w.status === 'deleting') throw new PlatformError('workspace_deleting', 'The workspace is scheduled for deletion');
      return WorkspaceSchemas.of(tx, ws);
    });
    // 2. DDL as wb_ddl on a session-mode connection: facts, plan and statements in one transaction under a per-workspace lock
    let outcome: { changed: string[]; unrepairable: string[]; missingRole: boolean };
    try {
      outcome = await this.#runDdl(ctx.requestId, ws, role, schema, o.createMissing);
    } catch (err) {
      const code = errorCode(err);
      await this.db.withPlatformWorker(ctx, ws, 'platform_admin', (tx) =>
        this.audit.writeBoth(tx, ctx, ws, { action: `${o.action}_failed`, targetType: 'workspace', targetId: ws, reason, data: { reason, error: code } }),
      );
      if (code === '55P03') throw new PlatformError('ddl_lock_timeout', 'The database is busy; try again');
      this.#logger.warn(`db role ${role}: ${err instanceof Error ? err.message : String(err)}`);
      throw new PlatformError('internal', 'The role change failed');
    }
    if (outcome.missingRole) throw new PlatformError('conflict', 'The role is missing: use recreate-role');
    // 3. store the new verdict and audit, together
    return this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      const { health, verdict } = await this.checkInTx(tx, ws, { repaired: outcome.changed.length > 0 });
      await this.audit.writeBoth(tx, ctx, ws, {
        action: o.action,
        targetType: 'workspace',
        targetId: ws,
        reason,
        data: { reason, changed: outcome.changed.slice(0, 100), unrepairable: outcome.unrepairable.slice(0, 20), status: verdict.status, problems: verdict.problems.length },
      });
      return { health, changed: outcome.changed };
    });
  }

  async #runDdl(requestId: string, ws: string, role: string, schema: string, createMissing: boolean): Promise<{ changed: string[]; unrepairable: string[]; missingRole: boolean }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.ddl.withSession({ requestId, lockTimeout: '10s', statementTimeout: '60s' }, async (s) => {
          await s.exec('begin');
          try {
            await s.exec('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`wb_ws_role:${ws}`]);
            const facts = await loadFacts((t, p) => s.exec(t, p), role, schema);
            const plan = repairPlan(facts, { createMissing });
            if (!facts.role.exists && !createMissing) {
              await s.exec('rollback');
              return { changed: [], unrepairable: plan.unrepairable, missingRole: true };
            }
            for (const step of plan.steps) await s.exec(step.sql);
            await s.exec('commit');
            return { changed: plan.steps.map((x) => x.label), unrepairable: plan.unrepairable, missingRole: false };
          } catch (e) {
            await s.exec('rollback').catch(() => undefined);
            throw e;
          }
        });
      } catch (err) {
        // concurrent GRANT/REVOKE on one object fail with "tuple concurrently updated": another statement won, run again
        if (attempt < 3 && err instanceof Error && /tuple concurrently updated/.test(err.message)) {
          await new Promise((r) => setTimeout(r, 25 * attempt));
          continue;
        }
        throw err;
      }
    }
  }
}

function errorCode(err: unknown): string {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : 'unknown';
}
