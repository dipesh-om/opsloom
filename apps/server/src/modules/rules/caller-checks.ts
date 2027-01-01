import { Injectable } from '@nestjs/common';
import { collectRuleCalls, validateRule, type RuleSource, type RuleVersionLike } from '@wb/logic';
import type { Problem, RuleDefinition, RuleKind } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { definitionOf, type DraftContent } from './dto';
import { RuleRunner } from './rule-runner';
import type { ConsumerKind } from './usages';

/** A consumer whose use of the rule no longer type-checks with the new version. */
export interface CallerBreak {
  kind: ConsumerKind;
  id: string;
  path: string;
  problems: Problem[];
}

/** One `follows` usage of the rule being published. */
export interface FollowingUsage {
  consumerId: string;
  consumerPath: string;
}

/** The version about to be published, as the callers will see it. */
export interface NewVersion {
  ruleId: string;
  key: string;
  versionNo: number;
  definition: RuleDefinition;
  /** The date it takes effect: callers are checked as of this date. */
  asOf: string;
  /** The published version it follows (a problem the callers already had with that one is not a new break); null for the first. */
  previous: RuleDefinition | null;
}

export type RuleCallerCheck = (tx: Transaction<DB>, workspaceId: string, usages: FollowingUsage[], next: NewVersion) => Promise<CallerBreak[]>;

/** The most distinct callers one publish re-checks; more is refused as a break (a check that cannot finish is not a pass). */
export const MAX_CALLERS_CHECKED = 200;

/**
 * Who re-checks their use of a rule when a new version of it is published (spec §6.4 check 5), by consumer kind. Starts
 * with `rule`; Track A (columns, checks), E (syncs), D (workflows) and O (forms) register theirs in step 4. A kind
 * without a check fails closed: its following usages block the publish.
 */
@Injectable()
export class RuleCallerChecks {
  readonly #checks = new Map<ConsumerKind, RuleCallerCheck>();

  constructor(private readonly runner: RuleRunner) {
    this.register('rule', (tx, ws, usages, next) => this.#ruleCallers(tx, ws, usages, next));
  }

  /** Registers the re-check of a consumer kind (Track A, E, D and O in step 4); returns a function that removes it again. */
  register(kind: ConsumerKind, check: RuleCallerCheck): () => void {
    this.#checks.set(kind, check);
    return () => {
      if (this.#checks.get(kind) === check) this.#checks.delete(kind);
    };
  }

  kinds(): ConsumerKind[] {
    return [...this.#checks.keys()];
  }

  /**
   * The breaks found by every registered check for the usages given by kind. A kind that follows the rule but has no
   * registered check fails closed (one `unchecked` break per usage, up to 100): a use nobody can re-check is not a pass.
   */
  async check(tx: Transaction<DB>, workspaceId: string, byKind: Map<ConsumerKind, FollowingUsage[]>, next: NewVersion): Promise<CallerBreak[]> {
    const out: CallerBreak[] = [];
    for (const [kind, usages] of byKind) {
      const fn = this.#checks.get(kind);
      if (fn) out.push(...(await fn(tx, workspaceId, usages, next)));
      else {
        for (const u of usages.slice(0, 100)) {
          out.push({ kind, id: u.consumerId, path: u.consumerPath, problems: [{ level: 'error', code: 'unchecked', message: `Uses of rules by a ${kind} cannot be re-checked yet, so a new version of "${next.key}" cannot be published while one follows it.` }] });
        }
      }
    }
    return out;
  }

  async #ruleCallers(tx: Transaction<DB>, ws: string, usages: FollowingUsage[], next: NewVersion): Promise<CallerBreak[]> {
    const byCaller = new Map<string, FollowingUsage[]>();
    for (const u of usages) byCaller.set(u.consumerId, [...(byCaller.get(u.consumerId) ?? []), u]);
    if (byCaller.size > MAX_CALLERS_CHECKED) {
      return [...byCaller.keys()].slice(0, 1).map((id) => ({
        kind: 'rule' as const,
        id,
        path: '',
        problems: [{ level: 'error' as const, code: 'limit', message: `More than ${MAX_CALLERS_CHECKED} rules call this rule; they cannot all be re-checked.` }],
      }));
    }
    const out: CallerBreak[] = [];
    for (const [callerId, rows] of byCaller) {
      const caller = await tx.selectFrom('rules').select(['id', 'key', 'kind']).where('workspace_id', '=', ws).where('id', '=', callerId).executeTakeFirst();
      if (!caller) continue;
      // the usage path is `v<no>:<pointer>`: the version of the caller whose body holds the call
      const versions = new Set(rows.map((r) => Number(/^v(\d+):/.exec(r.consumerPath)?.[1])).filter((n) => Number.isInteger(n)));
      if (versions.size === 0) continue;
      const found = await tx
        .selectFrom('rule_versions')
        .select(['version_no', 'status', 'inputs', 'params', 'body', 'output', 'tests'])
        .where('workspace_id', '=', ws)
        .where('rule_id', '=', callerId)
        .where('status', '=', 'published')
        .where('version_no', 'in', [...versions])
        .execute();
      for (const v of found) {
        const def = definitionOf(caller.kind as RuleKind, v as unknown as DraftContent);
        const like: RuleVersionLike = { key: caller.key, versionNo: v.version_no, definition: def };
        const current = await this.runner.source(tx, ws, like, next.asOf);
        const after = overlay(current, next);
        const before = validateRule(def, { rules: current, key: caller.key, asOf: next.asOf });
        const seen = new Set(before.map(sig));
        const seenBinding = new Set((next.previous ? bindingProblems(def, next.key, next.previous.inputs) : []).map(sig));
        const problems = [
          ...validateRule(def, { rules: after, key: caller.key, asOf: next.asOf }).filter((p) => p.level === 'error' && !seen.has(sig(p))),
          ...bindingProblems(def, next.key, next.definition.inputs).filter((p) => !seenBinding.has(sig(p))),
        ];
        if (problems.length > 0) out.push({ kind: 'rule', id: callerId, path: `v${v.version_no}`, problems: problems.slice(0, 50) });
      }
    }
    return out;
  }
}

const sig = (p: Problem): string => `${p.code}|${p.path ?? ''}|${p.message}`;

/** `source` where the rule being published answers (to a call that follows) with its new version. */
export function overlay(source: RuleSource, next: NewVersion): RuleSource {
  const like: RuleVersionLike = { key: next.key, versionNo: next.versionNo, definition: next.definition };
  return {
    resolve: (key, opts) => (key === next.key && opts.version === undefined ? like : source.resolve(key, opts)),
    exists: (key) => key === next.key || (source.exists?.(key) ?? false),
  };
}

/** The value at a JSON pointer, or undefined. */
export function pointerGet(root: unknown, pointer: string): unknown {
  let cur = root;
  if (pointer === '') return cur;
  for (const raw of pointer.slice(1).split('/')) {
    const seg = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = Array.isArray(cur) ? cur[Number(seg)] : Object.hasOwn(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
  }
  return cur;
}

/**
 * Calls to the new version that bind its inputs wrongly: a required input (no default) that the call does not give, or
 * an input name it no longer has. The type checker covers the types of the inputs given; these two it cannot see.
 */
export function bindingProblems(caller: RuleDefinition, key: string, decls: RuleDefinition['inputs']): Problem[] {
  const out: Problem[] = [];
  for (const call of collectRuleCalls(caller)) {
    if (call.key !== key || call.version !== undefined) continue;
    const node = pointerGet(caller.body, call.path);
    const args = Array.isArray(node) ? node : [node];
    const bound = args[1] !== null && typeof args[1] === 'object' && !Array.isArray(args[1]) ? (args[1] as Record<string, unknown>) : {};
    for (const [name, d] of Object.entries(decls)) {
      if (d.required && (d.default === undefined || d.default === null) && !Object.hasOwn(bound, name)) {
        out.push({ level: 'error', code: 'missing_input', message: `Rule "${key}" now needs the input "${name}", and this call does not give it.`, path: call.path });
      }
    }
    for (const name of Object.keys(bound)) {
      if (!Object.hasOwn(decls, name)) {
        out.push({ level: 'error', code: 'unknown_input', message: `Rule "${key}" no longer has the input "${name}".`, path: call.path });
      }
    }
  }
  return out;
}
