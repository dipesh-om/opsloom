import { REPORT_LIMITS } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';

// Hidden-measure overrides as the build and the read path use them (design note docs/architecture/design/ce-l4-kmin.md §3.2).

/**
 * The one k a report's built groups are blanked at: the largest of the workspace floor and every override's k (design note §3.2,
 * "one pattern per report at the max k"), so a smaller-k reader never sees more than the pattern allows. `undefined` when the report
 * has no override that blanks (none at all, or every one is `null`, an owner's choice to switch blanking off).
 */
export function effectiveBlankBelow(overrideKs: readonly (number | null)[], floor: number = REPORT_LIMITS.kMinFloor): number | undefined {
  const ks = overrideKs.filter((k): k is number => k !== null);
  if (ks.length === 0) return undefined;
  return Math.min(REPORT_LIMITS.kMinMax, Math.max(floor, ...ks));
}

/** What a build needs: the blanking k and the measures with a blanking override (each is counted on its own contributors). */
export interface BlankingPlan {
  blankBelow: number;
  overridden: string[];
}

/** The workspace floor (`settings.reports.kMinFloor`, else the default). */
async function floorOf(tx: Transaction<DB>, workspaceId: string): Promise<number> {
  return (await sql<{ f: number | null }>`select (settings #>> '{reports,kMinFloor}')::int as f from public.workspaces where id = ${workspaceId}::uuid`.execute(tx)).rows[0]?.f ?? REPORT_LIMITS.kMinFloor;
}

function planOf(rows: readonly { k: number | null; m: string }[], floor: number): BlankingPlan | undefined {
  const blankBelow = effectiveBlankBelow(rows.map((r) => r.k), floor);
  if (blankBelow === undefined) return undefined;
  return { blankBelow, overridden: [...new Set(rows.filter((r) => r.k !== null).map((r) => r.m))] };
}

/** The stored overrides of a report and the workspace floor, then `effectiveBlankBelow`; undefined when the report does not blank. */
export async function blankingOf(tx: Transaction<DB>, workspaceId: string, reportId: string): Promise<BlankingPlan | undefined> {
  const rows = (await sql<{ k: number | null; m: string }>`select k_min as k, measure_key as m from public.report_measure_overrides where workspace_id = ${workspaceId}::uuid and report_id = ${reportId}::uuid`.execute(tx)).rows;
  if (rows.length === 0) return undefined;
  return planOf(rows, await floorOf(tx, workspaceId));
}

/** `blankingOf` for several reports in two queries (the list); reports that do not blank are absent from the map. */
export async function blankingOfMany(tx: Transaction<DB>, workspaceId: string, reportIds: readonly string[]): Promise<Map<string, BlankingPlan>> {
  const out = new Map<string, BlankingPlan>();
  if (reportIds.length === 0) return out;
  const rows = (await sql<{ id: string; k: number | null; m: string }>`select report_id as id, k_min as k, measure_key as m from public.report_measure_overrides where workspace_id = ${workspaceId}::uuid and report_id = any(${[...reportIds]}::uuid[])`.execute(tx)).rows;
  if (rows.length === 0) return out;
  const floor = await floorOf(tx, workspaceId);
  const by = new Map<string, { k: number | null; m: string }[]>();
  for (const r of rows) by.set(r.id, [...(by.get(r.id) ?? []), r]);
  for (const [id, rs] of by) {
    const plan = planOf(rs, floor);
    if (plan) out.set(id, plan);
  }
  return out;
}

/** The overridden-measure set as the build stores it (`__km`) and the read path compares it: sorted, comma-joined. */
export function overriddenTag(keys: readonly string[]): string {
  return [...new Set(keys)].sort().join(',');
}

/** What the live build was made with, as the swap stores it in `reports.built_blank`; null when it was built without blanking. */
export interface BuiltBlank {
  k: number;
  keys: string[];
}

/** True when the blanking now in force (`plan`) is not what the build was made with (`built`). The swap writes both columns in the build's own transaction. */
export function blankingStale(built: unknown, plan: BlankingPlan): boolean {
  const b = built as Partial<BuiltBlank> | null;
  return !b || b.k !== plan.blankBelow || !Array.isArray(b.keys) || overriddenTag(b.keys) !== overriddenTag(plan.overridden);
}

/**
 * `blankingStale` for a report that may have no blanking at all in force (`plan` undefined, no override left): a build that still
 * carries blanking (`built_blank` set) is then stale too, so removing the last override asks for a rebuild like any other change.
 */
export const rebuildNeeded = (built: unknown, plan: BlankingPlan | undefined): boolean => (plan === undefined ? built !== null && built !== undefined : blankingStale(built, plan));

/**
 * True when the report's live build was not made with the blanking now in force (`k`, `keys`). Compares the row's `built_blank`
 * (written by the swap with the view, in one transaction), not the view: no scan of the built rows. Used by the read path (fail
 * closed) and by the finish step of a build or refresh (re-queue).
 */
export async function builtMismatch(tx: Transaction<DB>, workspaceId: string, reportId: string, k: number, keys: readonly string[]): Promise<boolean> {
  const r = (await sql<{ built_blank: unknown }>`select built_blank from public.reports where workspace_id = ${workspaceId}::uuid and id = ${reportId}::uuid`.execute(tx)).rows[0];
  return blankingStale(r?.built_blank ?? null, { blankBelow: k, overridden: [...keys] });
}
