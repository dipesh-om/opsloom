import { Inject, Injectable } from '@nestjs/common';
import { uuidv7, type QueueMessage } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { JOBS_PORT, type JobsPort } from '../../common/jobs/jobs.port';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DB } from '../../db/schema.generated';

const RECOMPUTE_JOB_KIND = 'calc_recompute';
/** A publish enqueues at most this many column recomputes; more is a 409 `conflict` (reason `too_many_columns`), never a flood. */
const MAX_RECOMPUTE_COLUMNS = 1000;
/** The walk visits at most this many rules (a usage graph is a DAG in practice; this bounds a hostile one). */
const MAX_RECOMPUTE_RULES = 5000;
/**
 * One step of the walk reads at most this many distinct followers. A level with more has more than 1,000 columns or
 * more than 5,000 rules, so it is refused like either cap (409, reason `too_many_rules`) instead of being cut short,
 * which would silently leave columns stale.
 */
export const MAX_FOLLOWERS_PER_LEVEL = MAX_RECOMPUTE_RULES + MAX_RECOMPUTE_COLUMNS;

/** A `follows = true` usage row of a rule: who follows it. */
export interface Follower {
  kind: string;
  consumerId: string;
}

/**
 * The columns that follow `ruleId` directly or, transitively, through rules that follow it (spec §6.6): a breadth-first
 * walk over `consumer_kind = 'rule'` usages, cycle-safe (a rule is visited once). `followersOf` returns the following
 * usages of a batch of rules (distinct, at most `MAX_FOLLOWERS_PER_LEVEL + 1`); pinned usages are never returned by it.
 * Returns column ids in first-found order.
 */
export async function followingColumns(ruleId: string, followersOf: (ruleIds: string[]) => Promise<Follower[]>): Promise<string[]> {
  const seen = new Set<string>([ruleId]);
  const columns = new Set<string>();
  let level = [ruleId];
  while (level.length > 0) {
    const next: string[] = [];
    const followers = await followersOf(level);
    if (followers.length > MAX_FOLLOWERS_PER_LEVEL) throw new PlatformError('conflict', 'Too many rules and columns follow this one to recompute their columns', { reason: 'too_many_rules' });
    for (const f of followers) {
      if (f.kind === 'column') columns.add(f.consumerId);
      else if (f.kind === 'rule' && !seen.has(f.consumerId)) {
        if (seen.size >= MAX_RECOMPUTE_RULES) throw new PlatformError('conflict', 'Too many rules follow this one to recompute their columns', { reason: 'too_many_rules' });
        seen.add(f.consumerId);
        next.push(f.consumerId);
      }
    }
    level = next;
  }
  return [...columns];
}

/**
 * After a publish (Track R Task 30): enqueues one `calc_recompute` per calculated column that follows the rule, directly
 * or through rules that follow it. Columns that pin a version are skipped. In the publisher's transaction, so a failed
 * publish enqueues nothing. The consumer is `CalcRecomputeConsumer` (Task 50); `calcHash` is the column's calc at publish time, so a message for a column whose calc changed since ends quietly (the calc's own backfill fills it).
 */
@Injectable()
export class RuleRecomputeService {
  constructor(@Inject(JOBS_PORT) private readonly jobs: JobsPort) {}

  async afterPublish(tx: Transaction<DB>, ctx: TenantContext, p: { ruleId: string; key: string; versionNo: number; effectiveFrom: string }): Promise<number> {
    return this.#enqueue(tx, ctx, p, `${p.versionNo}`);
  }

  /**
   * After a retire (hardening 2): the same jobs as a publish, from the date the retired version would have taken effect,
   * naming the version that is in force from then on (`p.versionNo`). The idempotency key carries the retired number
   * (`...:<versionNo>:retire:<retiredNo>`), so it can never collide with the publish that made `versionNo` in force.
   */
  async afterRetire(tx: Transaction<DB>, ctx: TenantContext, p: { ruleId: string; key: string; versionNo: number; effectiveFrom: string; retiredNo: number }): Promise<number> {
    return this.#enqueue(tx, ctx, p, `${p.versionNo}:retire:${p.retiredNo}`);
  }

  async #enqueue(tx: Transaction<DB>, ctx: TenantContext, p: { ruleId: string; key: string; versionNo: number; effectiveFrom: string }, keyTail: string): Promise<number> {
    const ws = ctx.workspaceId;
    const ids = await followingColumns(p.ruleId, async (ruleIds) => {
      const rows = await tx
        .selectFrom('rule_usages')
        .select(['consumer_kind', 'consumer_id'])
        .distinct()
        .where('workspace_id', '=', ws)
        .where('rule_id', 'in', ruleIds)
        .where('follows', '=', true)
        .where('consumer_kind', 'in', ['column', 'rule'])
        .limit(MAX_FOLLOWERS_PER_LEVEL + 1)
        .execute();
      return rows.map((r) => ({ kind: r.consumer_kind, consumerId: r.consumer_id }));
    });
    if (ids.length === 0) return 0;
    if (ids.length > MAX_RECOMPUTE_COLUMNS) {
      throw new PlatformError('conflict', `More than ${MAX_RECOMPUTE_COLUMNS} calculated columns follow this rule`, { reason: 'too_many_columns', limit: MAX_RECOMPUTE_COLUMNS });
    }
    const cols = await tx.selectFrom('data_columns').select(['id', 'table_id', 'key', sql<string | null>`md5(calc::text)`.as('calc_hash')]).where('workspace_id', '=', ws).where('id', 'in', ids).where('deleted_at', 'is', null).orderBy('table_id').orderBy('key').execute();
    for (const c of cols) {
      const msg: QueueMessage = {
        workspaceId: ws,
        kind: RECOMPUTE_JOB_KIND,
        jobId: uuidv7(),
        idempotencyKey: `${RECOMPUTE_JOB_KIND}:${c.table_id}:${c.key}:${p.ruleId}:${keyTail}`,
        depth: 0,
        rootRunId: null,
        payload: { tableId: c.table_id, columnKey: c.key, fromDate: p.effectiveFrom, ruleKey: p.key, versionNo: p.versionNo, calcHash: c.calc_hash, afterId: null },
      };
      await this.jobs.enqueue(tx, msg);
    }
    return cols.length;
  }
}
