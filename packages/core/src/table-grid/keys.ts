// Query keys for the v3 table surface (ops and the builder's Data tab). Keys are readonly tuples whose prefix
// names the resource, so one invalidation covers every variant:
//   ['table', id]            -> the table, its access, rows (every page/filter), facets, groups, rows, views, state
//   ['table', id, 'row', r]  -> one row and its activity / comments
//   ['ws', ws]               -> workspace-scoped lists
//   ['run', id]              -> a run and its available transitions
// Params objects are appended last and must be JSON-serialisable (TanStack Query hashes them structurally).

export type KeyParams = Readonly<Record<string, unknown>>;

function withParams<const K extends readonly unknown[], P extends KeyParams>(
  key: K,
  params: P | undefined,
): K | readonly [...K, P] {
  return params === undefined ? key : ([...key, params] as const);
}

export const tk = {
  // Workspace-scoped
  modules: (ws: string) => ["ws", ws, "modules"] as const,
  members: (ws: string) => ["ws", ws, "members"] as const,
  me: (ws: string) => ["ws", ws, "me"] as const,
  roles: (ws: string) => ["ws", ws, "roles"] as const,
  myTasks: <P extends KeyParams>(ws: string, q?: P) => withParams(["ws", ws, "my-tasks"] as const, q),
  recentRuns: <P extends KeyParams>(ws: string, q?: P) => withParams(["ws", ws, "recent-runs"] as const, q),
  slaRuns: <P extends KeyParams>(ws: string, q?: P) => withParams(["ws", ws, "runs-sla"] as const, q),
  notifications: (ws: string) => ["ws", ws, "notifications"] as const,
  search: (ws: string, q: string) => ["ws", ws, "search", q] as const,

  // Table-scoped (all start with ['table', id])
  table: (id: string) => ["table", id] as const,
  myAccess: (id: string) => ["table", id, "my-access"] as const,
  rows: <P extends KeyParams>(id: string, params?: P) => withParams(["table", id, "rows"] as const, params),
  facets: <P extends KeyParams>(id: string, col: string, params?: P) =>
    withParams(["table", id, "facets", col] as const, params),
  groups: <P extends KeyParams>(id: string, col: string, params?: P) =>
    withParams(["table", id, "groups", col] as const, params),
  // Not under `rows`: the link picker's lists are plain results, and the grid's cell saves patch every `rows` query
  linkPicker: (id: string, term: string) => ["table", id, "link-picker", term] as const,
  views: (id: string) => ["table", id, "views"] as const,
  userState: (id: string) => ["table", id, "user-state"] as const,

  // Row-scoped (all start with ['table', tableId, 'row', rowId])
  row: (tableId: string, rowId: string) => ["table", tableId, "row", rowId] as const,
  activity: <P extends KeyParams>(tableId: string, rowId: string, params?: P) =>
    withParams(["table", tableId, "row", rowId, "activity"] as const, params),
  comments: (tableId: string, rowId: string, kind: string) =>
    ["table", tableId, "row", rowId, "comments", kind] as const,

  // Runs
  run: (id: string) => ["run", id] as const,
  available: (runId: string) => ["run", runId, "available-transitions"] as const,
} as const;

export type TableKeyFactory = typeof tk;
