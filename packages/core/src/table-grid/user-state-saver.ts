// The one writer of a table's per-user state (`PUT /v1/tables/:id/user-state`). The PUT replaces the whole record, and
// two writers exist (the view state: filters, sort, search, groupBy, viewId; the grid: columns), so every save goes
// through one queue per table: PUTs never overlap, and each body is the last saved state with only the patched fields
// changed. Nothing is ever taken from the URL state, which may be a shared link the user has not chosen to keep.
import type { QueryClient } from "@tanstack/react-query";
import { PlatformHttpError, type PutUserTableStateRequest, type SortSpec, type UserTableState } from "@wb/types";
import type { PlatformClient } from "../platform/client.ts";
import { tk } from "./keys.ts";

export type UserStatePatch = Partial<Omit<PutUserTableStateRequest, "sort">>;

interface Entry {
  /** The last state the server confirmed (or the GET's), kept while a save is running so a refetch cannot rewind it. */
  base: UserTableState | null;
  queued: UserStatePatch | null;
  inflight: UserStatePatch | null;
  running: Promise<void> | null;
  onViewGone: ((viewId: string) => void) | null;
}

const entries = new WeakMap<QueryClient, Map<string, Entry>>();

function entryOf(qc: QueryClient, tableId: string): Entry {
  let byTable = entries.get(qc);
  if (!byTable) entries.set(qc, (byTable = new Map()));
  let e = byTable.get(tableId);
  if (!e) byTable.set(tableId, (e = { base: null, queued: null, inflight: null, running: null, onViewGone: null }));
  return e;
}

/** A list sends `sorts`; no sort sends `sort: null` (a request carries exactly one of the two). */
function sortBody(sorts: SortSpec[]): { sorts: SortSpec[] } | { sort: null } {
  return sorts.length > 0 ? { sorts } : { sort: null };
}

/** The request body: the last saved state, with the patch on top. */
export function bodyFor(saved: UserTableState | null, patch: UserStatePatch): PutUserTableStateRequest {
  return {
    filters: patch.filters ?? saved?.filters ?? [],
    ...sortBody(patch.sorts ?? saved?.sorts ?? []),
    search: patch.search !== undefined ? patch.search : (saved?.search ?? null),
    columns: patch.columns ?? saved?.columns ?? [],
    groupBy: patch.groupBy !== undefined ? patch.groupBy : (saved?.groupBy ?? null),
    viewId: patch.viewId !== undefined ? patch.viewId : (saved?.viewId ?? null),
  };
}

/** The saved state with the saves still on their way applied, for a reader that starts before they land. */
export function withPendingSaves(qc: QueryClient, tableId: string, saved: UserTableState | null | undefined): UserTableState | null {
  const e = entries.get(qc)?.get(tableId);
  const patch = { ...e?.inflight, ...e?.queued };
  if (!e || (!e.inflight && !e.queued)) return saved ?? null;
  const body = bodyFor(saved ?? null, patch);
  const sorts = body.sorts ?? [];
  return { tableId, userId: saved?.userId ?? "", updatedAt: saved?.updatedAt ?? "", ...body, sort: sorts[0] ?? null, sorts };
}

/**
 * Queues a save of `patch`. Returns false (and saves nothing) until the state has been read once: a PUT built from a
 * state that never loaded would replace the stored one with defaults. A `not_found` (the saved view can no longer be
 * read) is retried once without the view reference; any other failure leaves the next change to try again.
 */
export function saveUserState(
  qc: QueryClient,
  platform: PlatformClient,
  tableId: string,
  patch: UserStatePatch,
  opts: { onViewGone?: (viewId: string) => void } = {},
): boolean {
  if (qc.getQueryState(tk.userState(tableId))?.status !== "success") return false;
  const e = entryOf(qc, tableId);
  e.queued = { ...e.queued, ...patch };
  if (opts.onViewGone) e.onViewGone = opts.onViewGone;
  if (!e.running) {
    e.base = qc.getQueryData<UserTableState | null>(tk.userState(tableId)) ?? null;
    e.running = drain(qc, platform, tableId, e).finally(() => {
      e.running = null;
      e.inflight = null;
    });
  }
  return true;
}

/** Resolves when every queued save has finished (tests, and a page that leaves). */
export function userStateSettled(qc: QueryClient, tableId: string): Promise<void> {
  return entries.get(qc)?.get(tableId)?.running ?? Promise.resolve();
}

async function drain(qc: QueryClient, platform: PlatformClient, tableId: string, e: Entry): Promise<void> {
  const path = `/v1/tables/${tableId}/user-state`;
  while (e.queued) {
    const patch = e.queued;
    e.queued = null;
    e.inflight = patch;
    const body = bodyFor(e.base, patch);
    try {
      const res = await platform.put<UserTableState>(path, body).catch((err: unknown) => {
        if (!(err instanceof PlatformHttpError) || err.code !== "not_found" || body.viewId === null) throw err;
        return platform.put<UserTableState>(path, { ...body, viewId: null }).then((r) => {
          e.onViewGone?.(body.viewId!);
          return r;
        });
      });
      e.base = res;
      // a newer patch may already be queued: the cache then shows the confirmed state until it lands
      qc.setQueryData(tk.userState(tableId), res);
    } catch {
      // the local state stays; the next change saves again
    }
    e.inflight = null;
  }
}
