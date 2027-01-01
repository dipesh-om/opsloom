// The runs list's filters (workflow, bound table, status) and their round trip through the URL. Pure: the page reads
// them from `searchParams`, the table writes them back, and the query key is built from the result, so a filter change
// is a different cache entry and never shows the previous filter's rows.
import { isUuid, type RunsQuery, type RunStatus } from "@wb/types";

export const RUN_STATUSES = ["running", "completed", "failed", "cancelled"] as const satisfies readonly RunStatus[];

export type RunFilters = Pick<RunsQuery, "workflow" | "table" | "status">;
export type RawParams = Record<string, string | string[] | undefined>;

const RUNS_PAGE_SIZE = 50;

/** The first non-empty value of a URL parameter. */
export function firstParam(v: string | string[] | undefined | null): string | undefined {
  const list = Array.isArray(v) ? v : [v];
  return list.find((x): x is string => typeof x === "string" && x.trim() !== "")?.trim();
}

const isStatus = (v: string | undefined): v is RunStatus => !!v && (RUN_STATUSES as readonly string[]).includes(v);

/** Filters from the URL; anything the server would refuse (a status it doesn't have, an id that isn't one) is dropped. */
export function runFiltersFromParams(p: RawParams): RunFilters {
  const workflow = firstParam(p.workflow);
  const table = firstParam(p.table);
  const status = firstParam(p.status);
  return {
    ...(isUuid(workflow) ? { workflow } : {}),
    ...(isUuid(table) ? { table } : {}),
    ...(isStatus(status) ? { status } : {}),
  };
}

/** The canonical query string (`?workflow=…&table=…&status=…`, empty when there are no filters). */
export function runFiltersToSearch(f: RunFilters): string {
  const q = new URLSearchParams();
  if (f.workflow) q.set("workflow", f.workflow);
  if (f.table) q.set("table", f.table);
  if (f.status) q.set("status", f.status);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** `f` with one filter set (or cleared with undefined); a value the URL parser would drop is dropped here too. */
export function setRunFilter<K extends keyof RunFilters>(f: RunFilters, key: K, value: string | undefined): RunFilters {
  const next = runFiltersFromParams({ ...f, [key]: value });
  return next;
}

/** The list query: filters plus a page size, never a cursor (the cursor is the page parameter, not part of the cache key). */
export function runsQuery(f: RunFilters, limit = RUNS_PAGE_SIZE): RunsQuery {
  return { ...f, limit };
}
