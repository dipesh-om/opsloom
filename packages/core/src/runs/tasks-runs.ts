// Pure helpers for My tasks / Recent runs (track-g Task 15): URL filter codecs, run links and realtime invalidation.
import { opsRowLink, opsRunLink, RunStatusEnum } from "@wb/types";
import type { MyTasksQuery, RecentRunsQuery, RunChangedPayload, RunSummaryDTO } from "@wb/types";
import { tk } from "../table-grid/keys.ts";

export type TaskFilters = Pick<MyTasksQuery, "module" | "table" | "workflow">;
export type RunFilters = Pick<RecentRunsQuery, "status" | "workflow" | "table">;

const TASK_KEYS = ["module", "table", "workflow"] as const;
const RUN_KEYS = ["status", "workflow", "table"] as const;

function withKeys(keys: readonly string[], filters: Record<string, string | undefined>, base: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(base);
  for (const k of keys) out.delete(k);
  for (const k of keys) {
    const v = filters[k];
    if (v) out.set(k, v);
  }
  return out;
}

export function parseTaskFilters(sp: URLSearchParams): TaskFilters {
  const out: TaskFilters = {};
  for (const k of TASK_KEYS) {
    const v = sp.get(k);
    if (v) out[k] = v;
  }
  return out;
}

/** `base` keeps the params that are not filters. */
export function toTaskSearchParams(filters: TaskFilters, base: URLSearchParams): URLSearchParams {
  return withKeys(TASK_KEYS, filters, base);
}

export function parseRunFilters(sp: URLSearchParams): RunFilters {
  const out: RunFilters = {};
  const status = RunStatusEnum.safeParse(sp.get("status"));
  if (status.success) out.status = status.data;
  for (const k of ["workflow", "table"] as const) {
    const v = sp.get(k);
    if (v) out[k] = v;
  }
  return out;
}

export function toRunSearchParams(filters: RunFilters, base: URLSearchParams): URLSearchParams {
  return withKeys(RUN_KEYS, filters, base);
}

/** Bound runs open the record page, standalone runs the run view. */
export function runHref(ws: string, run: Pick<RunSummaryDTO, "id" | "tableId" | "rowId">): string {
  return run.tableId && run.rowId ? opsRowLink(ws, run.tableId, run.rowId) : opsRunLink(ws, run.id);
}

/** Query keys to invalidate on `ws:<ws>:runs` `run_changed`. */
export function runChangedKeys(ws: string, payload: Partial<RunChangedPayload> | null | undefined) {
  const keys: (readonly unknown[])[] = [tk.myTasks(ws), tk.recentRuns(ws), tk.slaRuns(ws)];
  if (payload?.run_id) keys.push(tk.run(payload.run_id));
  return keys;
}
