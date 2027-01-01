import { Injectable, Optional } from '@nestjs/common';
import { WorkflowSampleExpectedSchema, type WorkflowSampleRunRequest, type WorkflowSampleRunResult } from '@wb/types';
import type { Selectable } from 'kysely';
import type { TenantContext } from '../../../common/request-context';
import { DbService } from '../../../db/db.service';
import type { WorkflowTestSamples } from '../../../db/schema.generated';
import { RuleResolver } from '../../rules/rule-resolver';
import { RulesService } from '../../rules/rules.service';
import { GraphRepo } from '../graph.repo';
import { makeRuleEnvLoader, type EngineRuleEnv, type RuleEnvLoader, transitionExprs, engineRuleRefs } from '../rule-support';
import { WorkflowSamplesService } from '../samples/samples.service';
import { WorkflowsService } from '../workflows.service';
import type { TransitionRow } from './run-move';
import { evaluateSample, type SampleStageOutcome } from './sample-eval';

/**
 * SP2-02 slice 3: `POST /v1/workflows/:id/samples/run`. Design rights, rate limited, audited (counts and ids). Runs the
 * samples against the workflow's NEWEST version (the draft being edited, else the published one) through `evaluateSample`.
 * A from-run sample the reader may not read in full (not its creator, no `manage_access`) is reported `restricted` and NOT run:
 * a pass or fail over a snapshot is itself a bit of what the reader may not see. A result carries statuses and keys only.
 */
/** A whole suite gets this long; a sample not started by then is `skipped` (each sample has its own 5 s budget on top). */
const SUITE_BUDGET_MS = 60_000;

@Injectable()
export class SampleRunService {
  readonly #loader: RuleEnvLoader | undefined;
  readonly #resolver: RuleResolver | undefined;

  constructor(
    private readonly db: DbService,
    private readonly samples: WorkflowSamplesService,
    private readonly workflows: WorkflowsService,
    private readonly graphs: GraphRepo,
    @Optional() ruleResolver?: RuleResolver,
    @Optional() rulesService?: RulesService,
  ) {
    this.#loader = ruleResolver && rulesService ? makeRuleEnvLoader(ruleResolver, rulesService) : undefined;
    this.#resolver = ruleResolver;
  }

  /** `designChecked`: the caller already passed a gate that replaces the design-rights check (the config gate); snapshots stay restricted by the actor's own access. */
  async run(ctx: TenantContext, workflowId: string, req: WorkflowSampleRunRequest, opts: { designChecked?: boolean; budgetMs?: number } = {}): Promise<WorkflowSampleRunResult[]> {
    const covered = await this.samples.forRun(ctx, workflowId, req.sampleIds, opts); // design rights
    await this.samples.takeRunToken(ctx, workflowId);
    const loaded = await this.db.withTenantRead(ctx, async (tx) => {
      const v = await tx.selectFrom('workflow_versions').select('id').where('workspace_id', '=', ctx.workspaceId).where('workflow_id', '=', workflowId).orderBy('version', 'desc').limit(1).executeTakeFirst();
      if (!v) return null;
      const [version, rows] = await Promise.all([this.graphs.load(tx, v.id, ctx.workspaceId), this.graphs.rows(tx, ctx.workspaceId, v.id)]);
      return { version, transitions: new Map(rows.transitions.map((t) => [t.key, t])) };
    });

    const results: WorkflowSampleRunResult[] = [];
    const envs = new Map<string, Promise<EngineRuleEnv | undefined>>(); // one rule env per transition, not per sample
    const deadline = Date.now() + Math.min(SUITE_BUDGET_MS, opts.budgetMs ?? SUITE_BUDGET_MS); // `budgetMs`: what is left of a wider (config) request's deadline
    for (const { sample, full } of covered) {
      const base = { sampleId: sample.id, name: sample.name, transitionKey: sample.transition_key };
      if (sample.from_run && !full) {
        results.push({ ...base, outcome: 'restricted', committed: null, stages: [] });
        continue;
      }
      if (Date.now() > deadline) {
        results.push({ ...base, outcome: 'skipped', committed: null, stages: [] }); // the suite ran out of time: not run, never a failure
        continue;
      }
      const transition = loaded?.transitions.get(sample.transition_key);
      if (!loaded || !transition) {
        results.push({ ...base, outcome: 'stale', committed: null, stages: [] });
        continue;
      }
      const actor = (sample.actor ?? {}) as { id?: string; roles?: string[]; attributes?: Record<string, unknown> };
      const ev = await evaluateSample({
        workspaceId: ctx.workspaceId,
        version: loaded.version,
        transition,
        rowSnapshot: (sample.row_snapshot ?? null) as Record<string, unknown> | null,
        input: (sample.input ?? {}) as Record<string, unknown>,
        actor: { ...(typeof actor.id === 'string' ? { id: actor.id } : {}), roles: actor.roles ?? [], attributes: actor.attributes ?? {} },
        recordedCalls: (sample.recorded_calls ?? {}) as Record<string, unknown>,
        ...(await this.#envOf(envs, ctx, transition)),
      });
      results.push({ ...base, ...compare(sample, ev.stages, ev.committed) });
    }
    await this.samples.auditRun(ctx, workflowId, {
      requested: req.sampleIds?.length ?? null,
      sampleIds: results.map((r) => r.sampleId),
      outcomes: Object.fromEntries(['pass', 'fail', 'stale', 'restricted', 'skipped'].map((o) => [o, results.filter((r) => r.outcome === o).length])),
    });
    return results;
  }

  async #envOf(envs: Map<string, Promise<EngineRuleEnv | undefined>>, ctx: TenantContext, transition: TransitionRow): Promise<{ ruleEnv?: EngineRuleEnv }> {
    const exprs = transitionExprs(transition);
    if (engineRuleRefs(exprs).length === 0) return {}; // no rule called: no read
    let env = envs.get(transition.key);
    if (!env) envs.set(transition.key, (env = this.#ruleEnv(ctx, exprs)));
    const ruleEnv = await env;
    return ruleEnv ? { ruleEnv } : {};
  }

  async #ruleEnv(ctx: TenantContext, exprs: readonly unknown[]): Promise<EngineRuleEnv | undefined> {
    const load = this.#loader;
    if (!load) return undefined;
    const env = await this.db.withTenantRead(ctx, (tx) => load(tx, ctx.workspaceId, exprs, { trace: false }));
    const resolver = this.#resolver;
    if (env && resolver) env.sourceAt = (refs, asOf) => this.db.withTenantRead(ctx, (tx) => resolver.sourceFor(tx, ctx.workspaceId, refs.map((ref) => ({ ref, asOf }))));
    return env;
  }
}

/** The stages against what the sample expects (only what it states is compared). */
export function compare(sample: Pick<Selectable<WorkflowTestSamples>, 'expected'>, stages: SampleStageOutcome[], committed: boolean): Pick<WorkflowSampleRunResult, 'outcome' | 'committed' | 'stages'> {
  const expected = WorkflowSampleExpectedSchema.safeParse(sample.expected).data ?? {};
  const rows = stages.map((s) => {
    const want = expected.stages?.[s.stage] ?? null;
    return { stage: s.stage, expected: want, actual: s.actual, keys: s.keys, ok: want === null || want === s.actual };
  });
  const ok = rows.every((r) => r.ok) && (expected.committed === undefined || expected.committed === committed);
  return { outcome: ok ? 'pass' : 'fail', committed, stages: rows };
}

