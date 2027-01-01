"use client";

import * as React from "react";
import { keepPreviousData, replaceEqualDeep, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { keepNewerRows } from "./cell-save";
import {
  encodeFilters,
  encodeSorts,
  type FacetParams,
  type FacetResult,
  type ListRowsParams,
  type ListRowsResult,
  type MemberDTO,
  type RoleDTO,
  type MeDTO,
  type MyAccessDTO,
  type TableDTO,
  type UserTableState,
  type ViewDTO,
} from "@wb/types";
import { usePlatform } from "../platform/react";
import { mergeRefetchedPages, type PendingCells } from "./changes";
import { tk } from "./keys";
import { createSequenceGuard } from "./sequence";
import type { TableViewState } from "./state";
import { readQuery, rowIdsParam } from "./waiting";

/** Rows per page (Global Constraints). */
export const PAGE_SIZE = 100;

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Only these rows (the ops "Waiting on me" filter): never part of the saved view state, only of the data requests. */
export interface RowSubset {
  rowIds?: readonly string[];
}

/** The HTTP query of `GET /v1/tables/:id/rows` for a view state (`after` is added per page). */
export function rowsParams(state: Pick<TableViewState, "filters" | "sorts" | "search"> & RowSubset, extra: { viewAs?: string } = {}): ListRowsParams {
  const params: ListRowsParams = { limit: String(PAGE_SIZE), tz: browserZone() };
  if (state.filters.length) params.filters = encodeFilters(state.filters);
  if (state.sorts.length) params.sort = encodeSorts(state.sorts);
  if (state.search) params.search = state.search;
  if (state.rowIds) params.rowIds = rowIdsParam(state.rowIds);
  if (extra.viewAs) params.viewAs = extra.viewAs;
  return params;
}

/** The table and its columns (`TableDTO`). */
export function useTableMeta(tableId: string) {
  const platform = usePlatform();
  return useQuery({ queryKey: tk.table(tableId), enabled: !!tableId, queryFn: () => platform.get<TableDTO>(`/v1/tables/${tableId}`) });
}

/** What the caller may do on the table, per action and per column (`hidden`/`read`/`edit`). */
export function useMyAccess(tableId: string) {
  const platform = usePlatform();
  return useQuery({ queryKey: tk.myAccess(tableId), queryFn: () => platform.get<MyAccessDTO>(`/v1/tables/${tableId}/my-access`) });
}

/**
 * The rows for a view state, 100 per page with keyset paging (`nextCursor` → `after`). Server-side filter and sort;
 * `enabled: false` waits for the state (and access) to be known so no request goes out for a state about to change.
 */
export function useRows(tableId: string, state: Pick<TableViewState, "filters" | "sorts" | "search"> & RowSubset, opts: { enabled?: boolean; viewAs?: string } = {}) {
  const platform = usePlatform();
  const params = rowsParams(state, opts);
  return useInfiniteQuery({
    queryKey: tk.rows(tableId, params),
    enabled: opts.enabled ?? true,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      readQuery<ListRowsResult>(platform, `/v1/tables/${tableId}/rows`, { ...params, ...(pageParam ? { after: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
    // A save can finish while a list request is in flight: keep the newer row rather than roll it back
    structuralSharing: (old, next) => replaceEqualDeep(old, keepNewerRows(old as InfiniteData<ListRowsResult> | undefined, next as InfiniteData<ListRowsResult>)),
  });
}

/**
 * Refetches the loaded pages of the rows list after a realtime change and merges them into the cache: the local values
 * of `pending()` cells survive. Each refresh takes a ticket; a response that is no longer the latest is dropped, so a
 * slow older answer never shows older data. Pages are fetched one after the other (keyset cursors), as many as are loaded.
 */
export function useRefreshRows(tableId: string, state: Pick<TableViewState, "filters" | "sorts" | "search"> & RowSubset, opts: { viewAs?: string; pending: () => PendingCells }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const params = rowsParams(state, opts);
  const key = tk.rows(tableId, params);
  const guard = React.useRef(createSequenceGuard());
  const pendingRef = React.useRef(opts.pending);
  pendingRef.current = opts.pending;
  return React.useCallback(async (): Promise<void> => {
    const before = queryClient.getQueryData<InfiniteData<ListRowsResult>>(key);
    if (!before) return void queryClient.invalidateQueries({ queryKey: key }); // not loaded yet: its first fetch may predate the change
    const ticket = guard.current.next();
    const pages: ListRowsResult[] = [];
    const pageParams: Array<string | null> = [];
    let after: string | null = null;
    for (let i = 0; i < before.pages.length; i++) {
      const page: ListRowsResult = await readQuery<ListRowsResult>(platform, `/v1/tables/${tableId}/rows`, { ...params, ...(after ? { after } : {}) });
      if (!guard.current.isLatest(ticket)) return;
      pages.push(page);
      pageParams.push(after);
      after = page.nextCursor;
      if (!after) break;
    }
    const now = queryClient.getQueryData<InfiniteData<ListRowsResult>>(key);
    // The user scrolled to another page meanwhile: a plain refetch covers every loaded page
    if (now && now.pages.length !== before.pages.length) return void queryClient.invalidateQueries({ queryKey: key });
    queryClient.setQueryData<InfiniteData<ListRowsResult>>(key, (old) => (old ? mergeRefetchedPages(old, { pages, pageParams }, pendingRef.current()) : old));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform, queryClient, tableId, JSON.stringify(key)]);
}

/**
 * The cascading facet of one column (`GET /v1/tables/:id/facets/:columnId`): `filters` are ALL the active filters (the
 * server leaves out the column's own), `search` is the table search, `within` narrows the values (the popover's search
 * box, already debounced by the caller). The previous list stays on screen while the next one loads.
 */
export function useFacets(
  tableId: string,
  columnId: string,
  state: Pick<TableViewState, "filters" | "search"> & RowSubset,
  opts: { within?: string; enabled?: boolean; viewAs?: string } = {},
) {
  const platform = usePlatform();
  const params: FacetParams = { tz: browserZone() };
  if (state.filters.length) params.filters = encodeFilters(state.filters);
  if (state.search) params.search = state.search;
  if (state.rowIds) params.rowIds = rowIdsParam(state.rowIds);
  if (opts.within) params.q = opts.within;
  if (opts.viewAs) params.viewAs = opts.viewAs;
  return useQuery({
    queryKey: tk.facets(tableId, columnId, params),
    enabled: opts.enabled ?? true,
    placeholderData: keepPreviousData,
    queryFn: () => readQuery<FacetResult>(platform, `/v1/tables/${tableId}/facets/${columnId}`, params),
  });
}

/**
 * The groups of one column (`GET /v1/tables/:id/group-counts/:columnId`) with their row counts, in the order the server
 * returns them. Unlike facets EVERY active filter applies (the grouped column's own too), so the counts are those of the
 * rows the grid would list. The previous groups stay on screen while the next ones load.
 */
export function useGroupCounts(
  tableId: string,
  columnId: string,
  state: Pick<TableViewState, "filters" | "search"> & RowSubset,
  opts: { enabled?: boolean; viewAs?: string } = {},
) {
  const platform = usePlatform();
  const params: FacetParams = { tz: browserZone() };
  if (state.filters.length) params.filters = encodeFilters(state.filters);
  if (state.search) params.search = state.search;
  if (state.rowIds) params.rowIds = rowIdsParam(state.rowIds);
  if (opts.viewAs) params.viewAs = opts.viewAs;
  return useQuery({
    queryKey: tk.groups(tableId, columnId, params),
    enabled: opts.enabled ?? true,
    placeholderData: keepPreviousData,
    queryFn: () => readQuery<FacetResult>(platform, `/v1/tables/${tableId}/group-counts/${columnId}`, params),
  });
}

/** The total of the rows the filters and search match, without any row subset (the "of 4" in "2 of 4 rows"); one row is fetched. */
export function useRowsTotal(tableId: string, state: Pick<TableViewState, "filters" | "search">, opts: { enabled?: boolean; viewAs?: string } = {}) {
  const platform = usePlatform();
  const params = { ...rowsParams({ ...state, sorts: [] }, opts), limit: "1" };
  return useQuery({
    queryKey: tk.rows(tableId, { ...params, totalOnly: true }),
    enabled: opts.enabled ?? true,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const page = await readQuery<ListRowsResult>(platform, `/v1/tables/${tableId}/rows`, params);
      return { total: page.total, estimate: page.totalIsEstimate };
    },
  });
}

/** The caller's saved state for a table (`null` when there is none). */
export function useUserState(tableId: string) {
  const platform = usePlatform();
  return useQuery({ queryKey: tk.userState(tableId), queryFn: () => platform.get<UserTableState | null>(`/v1/tables/${tableId}/user-state`) });
}

/** The saved views of a table the caller can read: shared ones and their own personal ones. */
export function useViews(tableId: string) {
  const platform = usePlatform();
  return useQuery({ queryKey: tk.views(tableId), queryFn: () => platform.get<ViewDTO[]>(`/v1/tables/${tableId}/views`) });
}

/** The caller's membership in a workspace (user id, permission keys). */
export function useMe(workspaceId: string | undefined) {
  const platform = usePlatform();
  return useQuery({
    queryKey: tk.me(workspaceId ?? ""),
    enabled: !!workspaceId,
    queryFn: () => platform.get<MeDTO>(`/v1/workspaces/${workspaceId}/me`),
  });
}

/** What a caller may tune on the workspace lookups: hold the fetch back (a screen the caller may not use) or stop retrying a refusal. */
export type LookupOptions = { enabled?: boolean; retry?: boolean | number };

/** Workspace members (all statuses). A caller who cannot list them gets an error; cells then fall back to the id. */
export function useMembers(workspaceId: string | undefined, options?: LookupOptions) {
  const platform = usePlatform();
  return useQuery({
    queryKey: tk.members(workspaceId ?? ""),
    enabled: !!workspaceId && (options?.enabled ?? true),
    ...(options?.retry === undefined ? {} : { retry: options.retry }),
    queryFn: () => platform.get<MemberDTO[]>(`/v1/workspaces/${workspaceId}/members`),
  });
}

/** The workspace's roles (system and custom). */
export function useRoles(workspaceId: string | undefined, options?: LookupOptions) {
  const platform = usePlatform();
  return useQuery({
    queryKey: tk.roles(workspaceId ?? ""),
    enabled: !!workspaceId && (options?.enabled ?? true),
    ...(options?.retry === undefined ? {} : { retry: options.retry }),
    queryFn: () => platform.get<RoleDTO[]>(`/v1/workspaces/${workspaceId}/roles`),
  });
}

/** user id → display name, for member cells. */
export function useMemberNames(workspaceId: string | undefined) {
  const members = useMembers(workspaceId);
  const data = members.data;
  return React.useMemo(() => (data ? new Map(data.map((m) => [m.userId, m.fullName || m.email])) : undefined), [data]);
}
