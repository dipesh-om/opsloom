// The RuleCallerCheck entry of the `workflow_version` consumer kind (Track R Task 56): a new version of a rule is checked
// against every published workflow version whose rule transforms and expressions follow it (no pin), as of the date it
// takes effect. Only problems the new version adds count; what the caller already had is not a break of this publish.
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { collectRuleCalls } from '@wb/logic';
import type { Problem, RuleDefinition } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { DB } from '../../db/schema.generated';
import { type CallerBreak, type FollowingUsage, type NewVersion, MAX_CALLERS_CHECKED, RuleCallerChecks } from '../rules/caller-checks';
import { TableCatalog } from '../tables/table-catalog';
import { type GraphSnapshot, GraphRepo } from './graph.repo';
import { expressionBinding, graphExprs, isRuleTransformDef, transformProblems } from './rule-binding';

const sig = (p: Problem): string => `${p.code}|${p.path ?? ''}|${p.message}`;

/** The problems the graph has with `next` that it did not have with the version it follows. Pure: `columns` are those of the bound table. */
export function graphCallerProblems(g: GraphSnapshot, next: NewVersion, columns: Parameters<typeof transformProblems>[3]): Problem[] {
  const out: Problem[] = [];
  const asDef = (d: RuleDefinition | null): RuleDefinition | null => d;
  for (const t of g.transitions) {
    for (const x of t.transforms) {
      if (!isRuleTransformDef(x) || x.rule !== next.key || typeof x.pin === 'number') continue;
      const path = `transitions.${t.key}.transforms.${x.key}`;
      const seen = new Set(transformProblems(x, asDef(next.previous), path, columns).map(sig));
      out.push(...transformProblems(x, next.definition, path, columns).filter((p) => !seen.has(sig(p))));
    }
  }
  for (const e of graphExprs(g)) {
    const follows = collectRuleCalls({ kind: 'expression', body: e.expr } as Pick<RuleDefinition, 'kind' | 'body'>).some((c) => c.key === next.key && c.version === undefined);
    if (!follows) continue;
    const seen = new Set((next.previous ? expressionBinding(e.expr, next.key, next.previous.inputs) : []).map(sig));
    out.push(...expressionBinding(e.expr, next.key, next.definition.inputs).filter((p) => !seen.has(sig(p))).map((p) => ({ ...p, path: `${e.path}${p.path ?? ''}` })));
  }
  return out;
}

/** The versions among `ids` still in use: the published one, or one with a running run (it keeps executing on its own version). Archived, retired and draft versions cannot break unless a run is still open on them. */
export async function liveVersionIds(tx: Transaction<DB>, ws: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .selectFrom('workflow_versions as v')
    .select('v.id')
    .where('v.workspace_id', '=', ws)
    .where('v.id', 'in', ids)
    .where((eb) => eb.or([eb('v.status', '=', 'published'), eb.exists(eb.selectFrom('workflow_runs as r').select('r.id').whereRef('r.version_id', '=', 'v.id').where('r.workspace_id', '=', ws).where('r.status', '=', 'running'))]))
    .execute();
  const live = new Set(rows.map((r) => r.id));
  return ids.filter((id) => live.has(id)); // a deleted version is skipped here too, as the graph load would have skipped it
}

@Injectable()
export class WorkflowCallerChecks implements OnModuleInit {
  constructor(
    private readonly callers: RuleCallerChecks,
    private readonly graph: GraphRepo,
    private readonly catalog: TableCatalog,
  ) {}

  onModuleInit(): void {
    this.callers.register('workflow_version', (tx, ws, usages, next) => this.versions(tx, ws, usages, next));
  }

  async versions(tx: Transaction<DB>, ws: string, usages: FollowingUsage[], next: NewVersion): Promise<CallerBreak[]> {
    const all = [...new Set(usages.map((u) => u.consumerId))];
    const ids = await liveVersionIds(tx, ws, all);
    if (ids.length > MAX_CALLERS_CHECKED) {
      return [{ kind: 'workflow_version', id: ids[0]!, path: '', problems: [{ level: 'error', code: 'limit', message: `More than ${MAX_CALLERS_CHECKED} workflow versions call this rule; they cannot all be re-checked.` }] }];
    }
    const out: CallerBreak[] = [];
    for (const id of ids) {
      let g: GraphSnapshot;
      try {
        g = await this.graph.load(tx, id, ws);
      } catch (e) {
        if (e instanceof PlatformError && e.code === 'not_found') continue; // a deleted version no longer uses the rule
        throw e;
      }
      const columns = g.binding ? (await this.catalog.load(tx, g.binding.tableId, { workspaceId: ws })).table.columns : null;
      const problems = graphCallerProblems(g, next, columns).filter((p) => p.level === 'error');
      if (problems.length > 0) out.push({ kind: 'workflow_version', id, path: usages.find((u) => u.consumerId === id)?.consumerPath ?? '', problems: problems.slice(0, 50) });
    }
    return out;
  }
}
