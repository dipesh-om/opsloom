import type { Change, PackageModel } from '@wb/config-format';
import type { RuleSource, RuleVersionLike } from '@wb/logic';
import type { RuleKind, RuleRef } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { engineRuleRefs } from '../../engine/engine.service';
import { definitionOf } from '../../rules/dto';
import { RuleResolver } from '../../rules/rule-resolver';

/** The rules a package would publish that are not what the workspace holds: an added, changed or renamed rule, as the version the package describes. */
export function ruleOverlay(desired: PackageModel, changes: readonly Change[]): Map<string, RuleVersionLike> {
  const out = new Map<string, RuleVersionLike>();
  for (const c of changes) {
    if (c.kind !== 'rule' || c.op === 'remove') continue;
    const r = desired.rules[c.key];
    if (!r) continue;
    const x = r.rule;
    out.set(c.key, {
      key: c.key,
      versionNo: null,
      definition: definitionOf(x.kind as RuleKind, { inputs: x.inputs, params: x.params, body: x.body, output: x.output, tests: r.tests.tests } as never),
    });
  }
  return out;
}

const resolver = new RuleResolver();

/**
 * The rules a replay evaluates against, as of one date: the ones the workspace holds, with the overlay in place of the rule it names (a call pinned to a version
 * still reads that version of the workspace: a pin is the old version on purpose). Nothing is written: the resolver only reads.
 */
export async function overlaySource(tx: Transaction<DB>, ws: string, overlay: Map<string, RuleVersionLike>, refs: readonly RuleRef[], asOf: string): Promise<RuleSource> {
  const roots = [...refs, ...engineRuleRefs([...overlay.values()].map((o) => o.definition.body))];
  const base = await resolver.sourceFor(tx, ws, roots.map((ref) => ({ ref, asOf })));
  return {
    resolve: (key, opts) => (opts.version === undefined ? (overlay.get(key) ?? base.resolve(key, opts)) : base.resolve(key, opts)),
    exists: (key) => overlay.has(key) || (base.exists?.(key) ?? false),
  };
}

/** The version of a rule the workspace holds that is in force on `asOf` (or the pinned one): null when there is none. */
export async function inForce(tx: Transaction<DB>, ws: string, key: string, pin: number | null | undefined, asOf: string): Promise<RuleVersionLike | null> {
  const r = await resolver.resolve(tx, ws, pin ? { key, version: pin } : { key }, asOf);
  return r ? { key: r.key, versionNo: r.versionNo, definition: r.definition } : null;
}
