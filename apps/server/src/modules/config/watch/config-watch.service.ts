import { Injectable } from '@nestjs/common';
import { buildRefGraph } from '@wb/config-format';
import type { WatchDTO } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { notFound, PlatformError } from '../../../common/errors';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { DB } from '../../../db/schema.generated';
import { writeAuditEntry } from '../../workspace/audit.service';
import { configAuditEntry, configGate, configWriteContext } from '../config-auth';
import { ConfigExportService } from '../export/config-export.service';
import { FAILURE_SOURCES } from './failure-sources';
import { type ObjectCount, tieWindow } from './watch-logic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINUTE = 60_000;
const SYNC = 'inflow-sync:';

/**
 * Task 26: what failed before and after a deploy, tied to what the deploy changed. The two windows have the same length: `forMinutes`, or the time
 * since the deploy finished while that is shorter (a watch that polls gets a comparable count from the first minute). The answer is stored on the deployment
 * (`config_deployments.watch`) and holds object ids and counts only.
 */
@Injectable()
export class ConfigWatchService {
  constructor(
    private readonly db: DbService,
    private readonly exporter: ConfigExportService,
  ) {}

  async window(ctx: TenantContext, deploymentId: string, forMinutes: number): Promise<WatchDTO> {
    if (!UUID_RE.test(deploymentId)) throw notFound();
    const ws = ctx.workspaceId;
    return this.db.withTenant(ctx, async (tx) => {
      const actor = await configGate(tx, ctx, 'apply');
      const d = (
        await sql<{ finished_at: Date | null; plan_id: string | null; result: string | null }>`select finished_at, plan_id, result from public.config_deployments where workspace_id = ${ws}::uuid and id = ${deploymentId}::uuid`.execute(tx)
      ).rows[0];
      if (!d) throw notFound();
      if (!d.finished_at) throw new PlatformError('conflict', 'The deployment has not finished yet.', { reason: 'deployment_not_finished' });
      const finished = new Date(d.finished_at);
      const length = Math.min(forMinutes * MINUTE, Math.max(0, Date.now() - finished.getTime()));
      let rows: WatchDTO['rows'] = [];
      if (length > 0) {
        const before = await this.#count(tx, ws, new Date(finished.getTime() - length), finished);
        const after = await this.#count(tx, ws, finished, new Date(finished.getTime() + length));
        // the export (and so the graph) is only needed when something failed
        if (before.length + after.length > 0) {
          const state = await this.exporter.exportStateInTx(tx, ctx);
          const keyOf = new Map([...state.inflowIds].map(([key, v]) => [v.syncId, key]));
          const named = (list: ObjectCount[]): ObjectCount[] => list.map((c) => (c.objectId.startsWith(SYNC) ? { ...c, objectId: `inflow:${keyOf.get(c.objectId.slice(SYNC.length)) ?? 'unexported'}` } : c));
          rows = tieWindow({ before: named(before), after: named(after), changed: d.result === 'applied' ? await this.#changed(tx, ws, d.plan_id) : [], graph: buildRefGraph(state.model) });
        }
      }
      const watch: WatchDTO = { deploymentId, forMinutes, rows };
      await sql`update public.config_deployments set watch = ${JSON.stringify(watch)}::jsonb where workspace_id = ${ws}::uuid and id = ${deploymentId}::uuid`.execute(tx);
      await writeAuditEntry(tx, configWriteContext(ctx, actor), configAuditEntry(actor, { action: 'config.watch', targetType: 'workspace', targetId: ws, data: { deploymentId, forMinutes, rows: rows.length } }));
      return watch;
    });
  }

  /**
   * What the deployment changed: the ids of the changes of its plan. The ledger `config_applied_objects` is not that (it keeps the last hash of every object, so a
   * first deployment would own everything and a later one would take an object from an earlier one). Only an applied deployment changed anything (a failed one
   * rolled back, though it keeps its plan id). No plan, or one that cannot be read, gives nothing:
   * no failure is then claimed to come from the deploy.
   */
  async #changed(tx: Transaction<DB>, ws: string, planId: string | null): Promise<string[]> {
    if (planId === null) return [];
    const row = (await sql<{ result: { changes?: unknown } | null }>`select result from public.config_plans where workspace_id = ${ws}::uuid and id = ${planId}::uuid`.execute(tx)).rows[0];
    const changes = row?.result?.changes;
    if (!Array.isArray(changes)) return [];
    return changes.flatMap((c: unknown) => (c !== null && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string' ? [(c as { id: string }).id] : []));
  }

  async #count(tx: Transaction<DB>, ws: string, from: Date, to: Date): Promise<ObjectCount[]> {
    const out: ObjectCount[] = [];
    for (const s of FAILURE_SOURCES) out.push(...(await s.count(tx, ws, from, to)));
    return out;
  }
}
