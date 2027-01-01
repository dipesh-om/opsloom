import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';

/** The time each shadow check may spend on one plan, and the cancel time of its reads. What is left when a budget ends is reported, never passed as safe. */
export const shadowBudget = { replayMs: 20_000, impactMs: 20_000, rerunMs: 30_000, readMs: 15_000 };
const DEFAULTS = { ...shadowBudget };

/** A shadow check's budget in ms, held to `budgetMs` of the input when it has one (the apply re-check holds the apply lock, so it spends less than a plan does). */
export const boundedBy = (i: { budgetMs?: number }, ms: number): number => Math.min(ms, i.budgetMs ?? ms);

/** For tests: change some budgets (a negative value is a budget that is already spent); `null` restores them all. */
export function setShadowBudget(over: Partial<typeof shadowBudget> | null): void {
  Object.assign(shadowBudget, DEFAULTS, over ?? {});
}

/** Runs `fn` with a statement timeout on the transaction (restored after, even when `fn` throws). */
export async function withStatementTimeout<T>(tx: Transaction<DB>, ms: number, fn: () => Promise<T>): Promise<T> {
  const before = (await sql<{ v: string }>`select current_setting('statement_timeout') v`.execute(tx)).rows[0]?.v ?? '0';
  await sql`select set_config('statement_timeout', ${String(ms)}, true)`.execute(tx);
  try {
    return await fn();
  } finally {
    await sql`select set_config('statement_timeout', ${before}, true)`.execute(tx).catch(() => undefined);
  }
}
