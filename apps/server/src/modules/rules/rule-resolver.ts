import { Injectable } from '@nestjs/common';
import type { RuleSource, RuleVersionLike } from '@wb/logic';
import type { RuleDefinition, RuleKind, RuleRef } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { definitionOf, type DraftContent } from './dto';

/** A rule version ready to run: the definition plus where it came from. */
export interface ResolvedRule {
  ruleId: string;
  key: string;
  versionNo: number;
  effectiveFrom: string;
  definition: RuleDefinition;
}

interface VersionStub {
  versionNo: number;
  effectiveFrom: string;
  status: string;
}

/**
 * The version in force on D: published (not retired, not draft), the greatest `effective_from <= D`, ties to the
 * higher `version_no`. Null when none is.
 */
export function pickInForce<T extends VersionStub>(rows: readonly T[], asOf: string): T | null {
  let best: T | null = null;
  for (const r of rows) {
    if (r.status !== 'published' || r.effectiveFrom > asOf) continue;
    if (best === null || r.effectiveFrom > best.effectiveFrom || (r.effectiveFrom === best.effectiveFrom && r.versionNo > best.versionNo)) best = r;
  }
  return best;
}

/**
 * Every `{rule: [key, inputs, {version?}]}` call anywhere in a body (expression, table cells, term-list lines),
 * including calls nested in the input expressions of other calls. Pinned calls carry their version.
 */
export function calleesOf(body: unknown): { key: string; version?: number }[] {
  const out: { key: string; version?: number }[] = [];
  const stack: unknown[] = [body];
  let guard = 0;
  while (stack.length > 0 && guard++ < 1_000_000) {
    const v = stack.pop();
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
      continue;
    }
    if (v === null || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === 'rule' && Array.isArray(o.rule) && typeof o.rule[0] === 'string') {
      const pin = o.rule[2] as { version?: unknown } | undefined;
      out.push({ key: o.rule[0], ...(pin && typeof pin === 'object' && typeof pin.version === 'number' ? { version: pin.version } : {}) });
    }
    for (const k of keys) {
      if (k === 'var') continue; // a default is data
      stack.push(o[k]);
    }
  }
  return out;
}

/** A small least-recently-used map. */
export class Lru<K, V> {
  readonly #m = new Map<K, V>();
  constructor(readonly capacity: number) {}
  get(k: K): V | undefined {
    const v = this.#m.get(k);
    if (v === undefined) return undefined;
    this.#m.delete(k);
    this.#m.set(k, v);
    return v;
  }
  set(k: K, v: V): void {
    this.#m.delete(k);
    this.#m.set(k, v);
    if (this.#m.size > this.capacity) this.#m.delete(this.#m.keys().next().value as K);
  }
}

type Tx = Transaction<DB>;
const dayOf = (d: unknown): string => (typeof d === 'string' ? d : new Date(d as Date).toISOString()).slice(0, 10);

/**
 * Finds the rule version to run (spec §5.6, Track R Task 23). Every query carries `workspace_id` and runs in the
 * caller's tenant transaction, so the wall applies too. Published versions are immutable, so a body is cached
 * process-wide by `(rule_id, version_no)`; the choice of version (which can change) is cached only per transaction.
 */
@Injectable()
export class RuleResolver {
  readonly #bodies = new Lru<string, ResolvedRule>(1000);
  readonly #perTx = new WeakMap<object, Map<string, Promise<ResolvedRule | null>>>();
  readonly #stubs = new WeakMap<object, Map<string, Promise<(VersionStub & { ruleId: string })[]>>>();

  #memo(tx: Tx, key: string, load: () => Promise<ResolvedRule | null>): Promise<ResolvedRule | null> {
    let m = this.#perTx.get(tx);
    if (!m) this.#perTx.set(tx, (m = new Map()));
    let p = m.get(key);
    if (!p) m.set(key, (p = load()));
    return p;
  }

  /**
   * Every published version of `key` (number, effective date, rule id), read once per transaction: the version in force
   * on any date is then picked in memory, so a page of records with many distinct dates costs one read per rule.
   */
  #published(tx: Tx, workspaceId: string, key: string): Promise<(VersionStub & { ruleId: string })[]> {
    let m = this.#stubs.get(tx);
    if (!m) this.#stubs.set(tx, (m = new Map()));
    const k = `${workspaceId}|${key}`;
    let p = m.get(k);
    if (!p) {
      m.set(
        k,
        (p = tx
          .selectFrom('rule_versions as v')
          .innerJoin('rules as r', (j) => j.onRef('r.workspace_id', '=', 'v.workspace_id').onRef('r.id', '=', 'v.rule_id'))
          .select(['v.version_no', 'v.effective_from', 'v.status', 'r.id as rule_id'])
          .where('v.workspace_id', '=', workspaceId)
          .where('r.key', '=', key)
          .where('v.status', '=', 'published')
          .execute()
          .then((rows) => rows.map((r) => ({ versionNo: r.version_no as number, effectiveFrom: dayOf(r.effective_from), status: r.status, ruleId: r.rule_id })))),
      );
    }
    return p;
  }

  /** The version of `key` in force on `asOf`; an archived rule still resolves. */
  versionInForce(tx: Tx, workspaceId: string, key: string, asOf: string): Promise<ResolvedRule | null> {
    return this.#memo(tx, `${workspaceId}|${key}|${asOf}`, async () => {
      const best = pickInForce(await this.#published(tx, workspaceId, key), asOf);
      if (!best) return null;
      // dates that land on the same version share one load
      return this.#memo(tx, `${workspaceId}|#${best.ruleId}|${best.versionNo}`, () => this.#load(tx, workspaceId, best.ruleId, best.versionNo));
    });
  }

  /** The published version `versionNo` of `key` (later versions do not matter). */
  pinned(tx: Tx, workspaceId: string, key: string, versionNo: number): Promise<ResolvedRule | null> {
    return this.#memo(tx, `${workspaceId}|${key}|@${versionNo}`, async () => {
      const r = await tx
        .selectFrom('rules')
        .select('id')
        .where('workspace_id', '=', workspaceId)
        .where('key', '=', key)
        .executeTakeFirst();
      return r ? this.#load(tx, workspaceId, r.id, versionNo) : null;
    });
  }

  resolve(tx: Tx, workspaceId: string, ref: RuleRef, asOf: string): Promise<ResolvedRule | null> {
    return ref.version === undefined ? this.versionInForce(tx, workspaceId, ref.key, asOf) : this.pinned(tx, workspaceId, ref.key, ref.version);
  }

  /**
   * Preloads the roots and, transitively, every rule they call (pinned calls by version, the rest by `asOf`) and
   * returns the synchronous source `@wb/logic` evaluates against. Cycles are fine: each (key, version/date) loads once.
   */
  async sourceFor(tx: Tx, workspaceId: string, roots: { ref: RuleRef; asOf: string }[]): Promise<RuleSource> {
    const loaded = new Map<string, ResolvedRule | null>();
    const known = new Set<string>();
    const queue = roots.map((r) => ({ ref: r.ref, asOf: r.asOf }));
    while (queue.length > 0) {
      const { ref, asOf } = queue.shift()!;
      const id = ref.version === undefined ? `${ref.key}|${asOf}` : `${ref.key}|@${ref.version}`;
      if (loaded.has(id)) continue;
      const rule = await this.resolve(tx, workspaceId, ref, asOf);
      loaded.set(id, rule);
      if (!rule) continue;
      known.add(ref.key);
      for (const c of calleesOf(rule.definition.body)) queue.push({ ref: c.version === undefined ? { key: c.key } : { key: c.key, version: c.version }, asOf });
    }
    // keys that were asked for but did not resolve: do they exist at all (not_in_force vs unknown_rule)?
    const missing = [...loaded.entries()].filter(([, v]) => v === null).map(([id]) => id.split('|')[0]);
    if (missing.length > 0) {
      const rows = await tx.selectFrom('rules').select('key').where('workspace_id', '=', workspaceId).where('key', 'in', [...new Set(missing)]).execute();
      for (const r of rows) known.add(r.key);
    }
    const like = (r: ResolvedRule): RuleVersionLike => ({ key: r.key, versionNo: r.versionNo, definition: r.definition });
    return {
      resolve(key, opts) {
        const r = loaded.get(opts.version === undefined ? `${key}|${opts.asOf}` : `${key}|@${opts.version}`);
        return r ? like(r) : null;
      },
      exists: (key) => known.has(key),
    };
  }

  async #load(tx: Tx, workspaceId: string, ruleId: string, versionNo: number): Promise<ResolvedRule | null> {
    const ck = `${workspaceId}|${ruleId}|${versionNo}`;
    const hit = this.#bodies.get(ck);
    // the cache is checked only after the database confirmed the version is still published (a retirement must win)
    const row = await tx
      .selectFrom('rule_versions as v')
      .innerJoin('rules as r', (j) => j.onRef('r.workspace_id', '=', 'v.workspace_id').onRef('r.id', '=', 'v.rule_id'))
      .select(['v.status', 'v.effective_from', 'r.key', 'r.kind', ...(hit ? [] : (['v.inputs', 'v.params', 'v.body', 'v.output', 'v.tests'] as const))])
      .where('v.workspace_id', '=', workspaceId)
      .where('v.rule_id', '=', ruleId)
      .where('v.version_no', '=', versionNo)
      .executeTakeFirst();
    if (!row || row.status !== 'published') return null;
    if (hit) return hit;
    const c = row as unknown as DraftContent;
    const resolved: ResolvedRule = {
      ruleId,
      key: row.key,
      versionNo,
      effectiveFrom: dayOf(row.effective_from),
      definition: definitionOf(row.kind as RuleKind, { inputs: c.inputs, params: c.params, body: c.body, output: c.output, tests: c.tests }),
    };
    this.#bodies.set(ck, resolved);
    return resolved;
  }
}
