// One query-key factory for both apps (spec §2, §10). Keys are arrays whose prefix identifies the resource,
// so `invalidateQueries({ queryKey: qk.records(moduleId) })` also matches every `qk.records(moduleId, params)`.
// Params objects must be JSON-serialisable (TanStack Query hashes them structurally).

type Params = Record<string, unknown> | undefined;

function withParams<const K extends readonly unknown[]>(key: K, params: Params) {
  return params === undefined ? key : ([...key, params] as const);
}

export const qk = {
  // Session / tenancy
  me: () => ["me"] as const,
  workspaces: () => ["workspaces"] as const,
  joinableWorkspaces: () => ["workspaces", "joinable"] as const,
  workspace: (ws: string) => ["workspace", ws] as const,
  myPermissions: (ws: string) => ["workspace", ws, "my-permissions"] as const,
  members: (ws: string) => ["workspace", ws, "members"] as const,
  roles: (ws: string) => ["workspace", ws, "roles"] as const,
  invitations: (ws: string) => ["workspace", ws, "invitations"] as const,
  invitation: (token: string) => ["invitation", token] as const,
  auditLog: (ws: string, params?: Params) => withParams(["workspace", ws, "audit-log"] as const, params),
  notifications: (userId: string) => ["notifications", userId] as const,

  // Ops
  navigation: (ws: string) => ["workspace", ws, "navigation"] as const,
  tasks: (ws: string) => ["workspace", ws, "tasks"] as const,
  search: (ws: string, q: string) => ["workspace", ws, "search", q] as const,
  records: (moduleId: string, params?: Params) => withParams(["records", moduleId] as const, params),
  tabCounts: (moduleId: string, params?: Params) => withParams(["tab-counts", moduleId] as const, params),
  record: (runId: string) => ["record", runId] as const,
  activity: (runId: string, params?: Params) => withParams(["activity", runId] as const, params),
  moduleViews: (moduleId: string) => ["module-views", moduleId] as const,
  moduleByKey: (ws: string, key: string) => ["workspace", ws, "module-by-key", key] as const,
  recordSearch: (ws: string, moduleId: string | null, q: string) => ["workspace", ws, "record-search", moduleId, q] as const,
  recordLabels: (moduleId: string, ids: string[]) => ["record-labels", moduleId, [...ids].sort()] as const,

  // Builder
  workflows: (ws: string) => ["workspace", ws, "workflows"] as const,
  workflow: (id: string) => ["workflow", id] as const,
  workflowVersion: (versionId: string) => ["workflow-version", versionId] as const,
  forms: (ws: string) => ["workspace", ws, "forms"] as const,
  form: (id: string) => ["form", id] as const,
  modules: (ws: string) => ["workspace", ws, "modules"] as const,
  module: (id: string) => ["module", id] as const,
  moduleAccess: (moduleId: string) => ["module", moduleId, "access"] as const,
  runs: (ws: string, params?: Params) => withParams(["workspace", ws, "runs"] as const, params),
  run: (runId: string) => ["run", runId] as const,
  eventTypes: (ws: string) => ["workspace", ws, "event-types"] as const,
  events: (ws: string, params?: Params) => withParams(["workspace", ws, "events"] as const, params),
  jobs: (ws: string, params?: Params) => withParams(["workspace", ws, "jobs"] as const, params),
  connectors: (ws: string) => ["workspace", ws, "connectors"] as const,
  connector: (id: string) => ["connector", id] as const,
  operations: (connectorId: string) => ["connector", connectorId, "operations"] as const,
} as const;

export type QueryKeyFactory = typeof qk;
