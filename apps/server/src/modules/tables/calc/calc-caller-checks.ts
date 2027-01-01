// RuleCallerCheck entries for the `column` and `row_check` consumer kinds (Track R Task 26 step 5, Task 46): a new version
// of a rule is checked against every calculated column and row check that follows it, as of the date it takes effect.
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { collectRuleCalls } from '@wb/logic';
import type { Problem, RowCheck, RuleDefinition } from '@wb/types';
import type { Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { bindingProblems, type CallerBreak, type FollowingUsage, type NewVersion, overlay, RuleCallerChecks } from '../../rules/caller-checks';
import { RuleResolver, type ResolvedRule } from '../../rules/rule-resolver';
import { TableCatalog } from '../table-catalog';
import { type CalcResolver, validateCalc, validateChecks } from './calc-spec';

const sig = (p: Problem): string => `${p.code}|${p.path ?? ''}|${p.message}`;

/** Does this inline expression call `key` without a pin (so it follows the rule)? */
const followsInExpression = (expression: unknown, key: string): boolean =>
  collectRuleCalls({ kind: 'expression', body: expression } as Pick<RuleDefinition, 'kind' | 'body'>).some((c) => c.key === key && c.version === undefined);

/** Calls to the new version from an inline expression that bind its inputs wrongly (missing required input, unknown input name). */
const expressionBinding = (expression: unknown, next: NewVersion): Problem[] =>
  bindingProblems({ kind: 'expression', body: expression } as unknown as RuleDefinition, next.key, next.definition.inputs);

const bindingBefore = (expression: unknown, next: NewVersion): Set<string> =>
  new Set((next.previous ? bindingProblems({ kind: 'expression', body: expression } as unknown as RuleDefinition, next.key, next.previous.inputs) : []).map(sig));

const isNotFound = (e: unknown): boolean => e instanceof PlatformError && e.code === 'not_found';

/** `base` where a call that follows the rule being published (no pin) answers with its new version. */
function overlayResolver(base: CalcResolver, next: NewVersion): CalcResolver {
  const resolved: ResolvedRule = { ruleId: next.ruleId, key: next.key, versionNo: next.versionNo, effectiveFrom: next.asOf, definition: next.definition };
  return {
    resolve: (tx, ws, ref, asOf) => (ref.key === next.key && ref.version === undefined ? Promise.resolve(resolved) : base.resolve(tx, ws, ref, asOf)),
    sourceFor: async (tx, ws, roots) => overlay(await base.sourceFor(tx, ws, roots), next),
  };
}

@Injectable()
export class CalcCallerChecks implements OnModuleInit {
  constructor(
    private readonly callers: RuleCallerChecks,
    private readonly resolver: RuleResolver,
    private readonly catalog: TableCatalog,
  ) {}

  onModuleInit(): void {
    this.callers.register('column', (tx, ws, usages, next) => this.columns(tx, ws, usages, next));
    this.callers.register('row_check', (tx, ws, usages, next) => this.rowChecks(tx, ws, usages, next));
  }

  /** New problems only: what the calc already had with the version in force is not a break caused by this publish. */
  async columns(tx: Transaction<DB>, ws: string, usages: FollowingUsage[], next: NewVersion): Promise<CallerBreak[]> {
    const out: CallerBreak[] = [];
    const after = overlayResolver(this.resolver, next);
    for (const columnId of new Set(usages.map((u) => u.consumerId))) {
      let found;
      try {
        found = await this.catalog.loadByColumn(tx, columnId, { workspaceId: ws });
      } catch (e) {
        if (isNotFound(e)) continue; // a deleted column no longer uses the rule
        throw e;
      }
      const { meta, column } = found;
      const calc = column.calc;
      if (!calc) continue;
      const byRule = calc.rule === next.key && calc.pin === null;
      const byExpression = calc.expression !== undefined && followsInExpression(calc.expression, next.key);
      if (!byRule && !byExpression) continue;
      const before = new Set((await validateCalc(tx, meta, column.key, calc, this.resolver)).map(sig));
      const problems = (await validateCalc(tx, meta, column.key, calc, after)).filter((p) => p.level === 'error' && !before.has(sig(p)));
      if (byExpression) {
        const seen = bindingBefore(calc.expression, next);
        problems.push(...expressionBinding(calc.expression, next).filter((p) => !seen.has(sig(p))).map((p) => ({ ...p, path: `/calc/expression${p.path ?? ''}` })));
      }
      // the break points at the usage that follows the rule (the rule itself, or the call inside the expression)
      const path = usages.find((u) => u.consumerId === columnId)?.consumerPath ?? (byRule ? '/calc/rule' : '/calc/expression');
      if (problems.length > 0) out.push({ kind: 'column', id: columnId, path, problems: problems.slice(0, 50) });
    }
    return out;
  }

  async rowChecks(tx: Transaction<DB>, ws: string, usages: FollowingUsage[], next: NewVersion): Promise<CallerBreak[]> {
    const out: CallerBreak[] = [];
    const after = overlayResolver(this.resolver, next);
    for (const tableId of new Set(usages.map((u) => u.consumerId))) {
      let meta;
      try {
        meta = await this.catalog.load(tx, tableId, { workspaceId: ws });
      } catch (e) {
        if (isNotFound(e)) continue;
        throw e;
      }
      const following: RowCheck[] = meta.table.checks.filter(
        (c) => (c.rule === next.key && (c.pin ?? null) === null) || (c.expression !== undefined && followsInExpression(c.expression, next.key)),
      );
      if (following.length === 0) continue;
      const before = new Set((await validateChecks(tx, meta, following, this.resolver)).map(sig));
      const problems = (await validateChecks(tx, meta, following, after)).filter((p) => p.level === 'error' && !before.has(sig(p)));
      for (const c of following) {
        if (c.expression === undefined) continue;
        const seen = bindingBefore(c.expression, next);
        problems.push(...expressionBinding(c.expression, next).filter((p) => !seen.has(sig(p))));
      }
      const path = usages.find((u) => u.consumerId === tableId)?.consumerPath ?? '/checks';
      if (problems.length > 0) out.push({ kind: 'row_check', id: tableId, path, problems: problems.slice(0, 50) });
    }
    return out;
  }
}
