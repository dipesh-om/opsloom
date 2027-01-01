import { Injectable } from '@nestjs/common';
import type { ConfigSamplesRunDTO, ConfigSamplesRunRequest } from '@wb/types';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { EngineService } from '../engine/engine.service';
import { configGate, configWriteContext, keyCreatorCanDesign } from './config-auth';

/**
 * Cost bounds of one request. The deadline (20 s, plus at most one sample's own 5 s budget) stays under the CLI's 30 s request timeout;
 * a workflow not started by then, one past the cap, or one whose run rate limit is spent is reported `skipped` (`deadline`, `cap`,
 * `rate_limited`), never silently passed; a run that fails for any other reason is reported `skipped: 'error'` with its error code only. A test seam: tests change
 * `now` and `maxWorkflows`, and `beforeRun` runs just before each workflow's run (a throw there stands for a failing run).
 */
export const configSamplesLimits: { maxWorkflows: number; deadlineMs: number; now: () => number; beforeRun?: (key: string) => void } = { maxWorkflows: 50, deadlineMs: 20_000, now: (): number => Date.now() };

/**
 * `POST /config/samples/run`: the plan gate, then the existing sample run (through the engine façade) for each workflow of THIS workspace, found by key.
 * A key has no roles, so its creator's workspace-wide `design_workflows` is checked once up front (`manage_tables` alone is refused, 403 `key_creator_unavailable`); a SESSION still needs design rights per workflow (`manage_tables` alone is refused, 403). The run acts as the gate's actor (for a key, its creator, with no roles): a sample the creator made from a real run runs in full, any other
 * from-run sample stays `restricted`. A key's transaction has no `auth.uid()`, so `manage_access` (checked with `has_permission`) never widens that.
 */
@Injectable()
export class ConfigSamplesService {
  constructor(
    private readonly db: DbService,
    private readonly engine: EngineService,
  ) {}

  async run(ctx: TenantContext, req: ConfigSamplesRunRequest): Promise<ConfigSamplesRunDTO> {
    const { actor, rows } = await this.db.withTenant(ctx, async (tx) => {
      const actor = await configGate(tx, ctx, 'plan');
      if (actor.kind === 'key' && !(await keyCreatorCanDesign(tx, ctx.workspaceId, actor.userId))) {
        throw new PlatformError('forbidden', 'The creator of this API key is no longer able to act in this workspace', { reason: 'key_creator_unavailable' });
      }
      let q = tx.selectFrom('workflows').select(['id', 'key']).where('workspace_id', '=', ctx.workspaceId).orderBy('key');
      if (req.workflows !== undefined) q = q.where('key', 'in', req.workflows.length > 0 ? req.workflows : ['']);
      return { actor, rows: await q.execute() };
    });
    const byKey = new Map(rows.map((r) => [r.key, r.id]));
    const keys = req.workflows !== undefined ? [...new Set(req.workflows)] : rows.map((r) => r.key);
    const as = configWriteContext(ctx, actor);
    const { maxWorkflows, deadlineMs, now } = configSamplesLimits;
    const deadlineAt = now() + deadlineMs;
    const workflows: ConfigSamplesRunDTO['workflows'] = [];
    let ran = 0;
    for (const key of keys) {
      const id = byKey.get(key);
      if (id === undefined) {
        workflows.push({ key, found: false, results: [] });
        continue;
      }
      if (ran >= maxWorkflows) {
        workflows.push({ key, found: true, results: [], skipped: 'cap' });
        continue;
      }
      const left = deadlineAt - now();
      if (left <= 0) {
        workflows.push({ key, found: true, results: [], skipped: 'deadline' });
        continue;
      }
      ran++;
      try {
        configSamplesLimits.beforeRun?.(key);
        workflows.push({ key, found: true, results: await this.engine.runSamples(as, id, {}, { designChecked: actor.kind === 'key', budgetMs: left }) });
      } catch (e) {
        // the run rate limit is per workflow and actor (a key's actor is its creator, shared by the keys that person made): the others still run
        if (e instanceof PlatformError && e.code === 'rate_limited') workflows.push({ key, found: true, results: [], skipped: 'rate_limited' });
        else if (e instanceof PlatformError && e.status >= 401 && e.status <= 403) throw e; // a refused session is refused, not a per-workflow finding
        else workflows.push({ key, found: true, results: [], skipped: 'error', error: { code: e instanceof PlatformError ? e.code : 'internal' } });
      }
    }
    return { workflows };
  }
}
