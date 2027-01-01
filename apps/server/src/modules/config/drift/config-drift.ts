import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { objectHash, objectId, renderPackage } from '@wb/config-format';
import type { DriftItem, StatusDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { SystemSchedulers } from '../../jobs/system-schedulers';
import { configGate } from '../config-auth';
import { appliedIds } from '../apply/apply-plan';
import { ConfigExportService } from '../export/config-export.service';
import { snapshotReader } from '../export/export-rows';
import { ConfigPlanService } from '../plan/config-plan.service';

/** Workspaces checked per hourly tick; the oldest check goes first, so a larger fleet is covered over several ticks. */
const SWEEP_BATCH = 200;

/**
 * Drift of a locked workspace (spec 2026-10-16 §9): an object whose files no longer hash to what the last apply recorded in `config_applied_objects`
 * (a break-glass unlock or a direct write changed it outside a deploy). Only locked workspaces with at least one deployment are checked. Only object ids
 * and hashes leave: never a value of the edit.
 *
 * Limit (the same as the `drift` plan check): the hash is of the object's FILE, and several objects share one (a table and its columns, the settings and
 * attributes), so an edit to one reports every object of that file. An object deleted outside a deploy is reported with a null current hash. An object ADDED by hand
 * has no recorded hash and is not reported (the next plan shows it as a removal).
 */
@Injectable()
export class ConfigDriftService implements OnModuleInit {
  readonly #log = new Logger('ConfigDrift');

  constructor(
    private readonly db: DbService,
    private readonly exporter: ConfigExportService,
    private readonly plans: ConfigPlanService,
    private readonly schedulers: SystemSchedulers,
  ) {}

  onModuleInit(): void {
    this.schedulers.registerHandler('wb_config_drift', async () => void (await this.sweep()));
  }

  /** The drifted objects of workspace `ctx.workspaceId`, in `tx` (a tenant transaction of `ctx`). Empty for an open workspace or one never deployed. */
  async computeDrift(tx: Transaction<DB>, ctx: TenantContext, rowsReader?: Parameters<ConfigExportService['exportStateInTx']>[2]): Promise<DriftItem[]> {
    const ws = ctx.workspaceId;
    const w = (
      await sql<{ locked: boolean; deployed: boolean }>`
        select w.config_mode = 'locked' as locked, exists (select 1 from public.config_deployments d where d.workspace_id = w.id) as deployed
          from public.workspaces w where w.id = ${ws}::uuid`.execute(tx)
    ).rows[0];
    if (!w) throw new PlatformError('not_found', 'Not found');
    if (!w.locked || !w.deployed) return [];
    const recorded = (await sql<{ object_id: string; hash: string }>`select object_id, hash from public.config_applied_objects where workspace_id = ${ws}::uuid order by object_id`.execute(tx)).rows;
    if (recorded.length === 0) return [];
    const state = await this.exporter.exportStateInTx(tx, ctx, rowsReader);
    const files = renderPackage(state.model);
    const present = new Set(appliedIds(state.model));
    const left = new Set(state.omitted.map((o) => objectId(o.kind as never, o.key)));
    const out: DriftItem[] = [];
    for (const r of recorded) {
      // gone: recorded by the last apply, and neither exported nor left out of the export on purpose (an unpublished object is not a deletion)
      if (!present.has(r.object_id) && !left.has(r.object_id)) {
        out.push({ objectId: r.object_id, appliedHash: r.hash, currentHash: null });
        continue;
      }
      let now: string;
      try {
        now = objectHash(files, r.object_id);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('no files hold ')) continue; // an object with no file of its own
        throw err;
      }
      if (now !== r.hash) out.push({ objectId: r.object_id, appliedHash: r.hash, currentHash: now });
    }
    return out;
  }

  /** `GET config/status`: the lock, the last deployment and the drift, in one read of the primary. */
  async status(ctx: TenantContext): Promise<StatusDTO> {
    const row = await this.db.withTenantRead(
      ctx,
      async (tx) => {
        await configGate(tx, ctx, 'read');
        const w = (
          await sql<{ mode: 'open' | 'locked'; until: Date | null; last: string | null }>`
            select w.config_mode as mode, w.config_unlocked_until as until,
                   (select d.id from public.config_deployments d where d.workspace_id = w.id order by d.started_at desc, d.id desc limit 1) as last
              from public.workspaces w where w.id = ${ctx.workspaceId}::uuid`.execute(tx)
        ).rows[0];
        if (!w) throw new PlatformError('not_found', 'Not found');
        return { ...w, drift: await this.computeDrift(tx, ctx, snapshotReader(this.db, tx, ctx, { primary: true })) };
      },
      { snapshot: true, primary: true },
    );
    return { mode: row.mode, unlockedUntil: row.until ? new Date(row.until).toISOString() : null, lastDeployment: row.last ? await this.plans.getDeployment(ctx, row.last) : null, drift: row.drift };
  }

  /**
   * `wb_config_drift` tick: checks the locked workspaces with a deployment (the owner reads, like the plan of a person would) and stores the count of each; a
   * workspace that is no longer locked or active is cleared. A workspace whose check fails is logged (the class of the failure only), recorded as failed (it counts
   * in the gauge and the signal) and the others are still checked; the tick then throws so the scheduler run is recorded as an error.
   */
  async sweep(): Promise<{ checked: number; drifted: number }> {
    const due = await this.db.withQueue('config-drift', async (tx) => (await sql<{ workspace_id: string; owner_id: string }>`select workspace_id, owner_id from private.config_drift_candidates(${SWEEP_BATCH}::int)`.execute(tx)).rows);
    let drifted = 0;
    let failed = 0;
    for (const c of due) {
      const ctx: TenantContext = { workspaceId: c.workspace_id, actor: { kind: 'user', userId: c.owner_id, roles: ['owner'], attributes: {} }, requestId: `config-drift-${c.workspace_id}` };
      let items = 0;
      let broke = false;
      try {
        items = (await this.db.withTenantRead(ctx, (tx) => this.computeDrift(tx, ctx, snapshotReader(this.db, tx, ctx, { primary: true })), { snapshot: true, primary: true })).length;
      } catch (err) {
        broke = true;
        this.#log.warn(`config drift check of ${c.workspace_id} failed (${err instanceof PlatformError ? err.code : err instanceof Error ? err.constructor.name : typeof err})`);
      }
      // a check that could not run is recorded too (counted by the gauge and the signal, and moved to the back of the line), never read as "no drift"
      await this.db.withQueue('config-drift', (tx) => sql`select private.config_drift_record(${c.workspace_id}::uuid, ${items}::int, ${broke}::boolean)`.execute(tx));
      if (broke) failed++;
      else if (items > 0) drifted++;
    }
    await this.db.withQueue('config-drift', (tx) => sql`select private.config_drift_clear_stale()`.execute(tx));
    if (failed > 0) throw new Error(`${failed} of ${due.length} config drift checks could not run`);
    return { checked: due.length, drifted };
  }
}
