// TanStack Query keys for the builder. Every key is a readonly array starting with its entity name, so a whole
// entity can be invalidated by prefix (`queryClient.invalidateQueries({ queryKey: ['modules'] })`).
import type { LedgerQuery, RuleKind, RunsQuery, SlaQuery } from "@wb/types";

export const qk = {
  modules: (ws: string) => ["modules", ws] as const,
  table: (id: string) => ["table", id] as const,
  row: (tableId: string, rowId: string) => ["row", tableId, rowId] as const,
  tableAccess: (id: string) => ["tableAccess", id] as const,
  /** Every table's access view: the prefix a module default change invalidates. */
  tableAccessAll: () => ["tableAccess"] as const,
  /** A module's default access (`GET /v1/modules/:id/access`). */
  moduleAccess: (id: string) => ["moduleAccess", id] as const,
  /** A view-as explanation (`POST /v1/tables/:id/explain`, a read): per table, subject (`role:<key>`/`user:<id>`) and optional row. */
  explain: (tableId: string, subject: string, rowId?: string) => ["explain", tableId, subject, rowId ?? null] as const,
  /** The rows of a table-sourced attribute's table, as id -> label (`GET /v1/tables/:id/rows`, paged). */
  sourceRows: (tableId: string, labelColumn: string) => ["sourceRows", tableId, labelColumn] as const,
  workflows: (ws: string) => ["workflows", ws] as const,
  templates: (ws: string) => ["workflow-templates", ws] as const,
  workflow: (id: string) => ["workflow", id] as const,
  graph: (versionId: string) => ["graph", versionId] as const,
  workflowAccess: (workflowId: string) => ["workflowAccess", workflowId] as const,
  invokers: (workflowId: string) => ["invokers", workflowId] as const,
  eventTypes: (ws: string) => ["eventTypes", ws] as const,
  forms: (ws: string) => ["forms", ws] as const,
  form: (id: string) => ["form", id] as const,
  formVersion: (id: string) => ["formVersion", id] as const,
  functions: (ws: string) => ["functions", ws] as const,
  functionDetail: (id: string) => ["functionDetail", id] as const,
  /** The generated declarations of a function version (`GET /v1/function-versions/:id/types`); `rev` changes when the saved schemas or the bindings change, so they are fetched again. */
  functionTypes: (versionId: string, rev: string) => ["functionTypes", versionId, rev] as const,
  /** The reports list (`GET /v1/workspaces/:ws/reports?q=&status=`); `reportsAll` is the prefix every report change invalidates. */
  reports: (ws: string, f: { q?: string; status?: string } = {}) => ["reports", ws, f] as const,
  reportsAll: (ws: string) => ["reports", ws] as const,
  /** One report (`GET /v1/reports/:id`). */
  report: (id: string) => ["report", id] as const,
  reportAccess: (id: string) => ["reportAccess", id] as const,
  reportRefreshes: (id: string) => ["reportRefreshes", id] as const,
  /** The generated SQL of a report (`GET /v1/reports/:id/sql`). */
  reportSql: (id: string) => ["reportSql", id] as const,
  /** The rules list (`GET /v1/workspaces/:ws/rules?kind=&q=`); `rulesAll` is the prefix every rule change invalidates. */
  rules: (ws: string, f: { kind?: RuleKind; q?: string } = {}) => ["rules", ws, f] as const,
  rulesAll: (ws: string) => ["rules", ws] as const,
  /** One rule with its versions and draft (`GET /v1/workspaces/:ws/rules/:ruleId`). */
  rule: (ws: string, ruleId: string) => ["rule", ws, ruleId] as const,
  ruleUsages: (ws: string, ruleId: string) => ["ruleUsages", ws, ruleId] as const,
  /** A diff between two versions (a number or `draft`). */
  ruleDiff: (ws: string, ruleId: string, a: string, b: string) => ["ruleDiff", ws, ruleId, a, b] as const,
  /** The published rules a table's calculated columns and checks use (`GET /v1/tables/:id/rules`). */
  tableRules: (tableId: string) => ["tableRules", tableId] as const,
  compareList: (ws: string, tableId: string) => ["compareList", ws, tableId] as const,
  compareReport: (ws: string, reportId: string) => ["compareReport", ws, reportId] as const,
  connectors: (ws: string) => ["connectors", ws] as const,
  /** The workspace's payment connectors (`GET /v1/workspaces/:ws/payments/connectors`); never a secret. A webhook secret only lives in the dialog that rotated it. */
  paymentConnectors: (ws: string) => ["payment-connectors", ws] as const,
  /** Notification templates (`GET /v1/workspaces/:ws/notification-templates`) and one template with its versions. */
  notificationTemplates: (ws: string) => ["notification-templates", ws] as const,
  notificationTemplate: (ws: string, id: string) => ["notification-templates", ws, id] as const,
  /** The workspace's outgoing mail server (`GET .../email-settings`). */
  emailSettings: (ws: string) => ["email-settings", ws] as const,
  /** Which notification channels can send (`GET .../notification-channels`) and the polled test-send delivery. */
  notificationChannels: (ws: string) => ["notification-channels", ws] as const,
  notificationDelivery: (ws: string, id: string) => ["notification-deliveries", ws, "one", id] as const,
  /** The delivery log under a filter (`GET .../notification-deliveries`), paged by cursor. */
  notificationDeliveries: (ws: string, q: { status?: string; channel?: string }) => ["notification-deliveries", ws, q] as const,
  /** Per-role notification defaults (`GET .../notification-preferences`). */
  notificationPreferences: (ws: string) => ["notification-preferences", ws] as const,
  /** Every module, table and workflow grant of a workspace in one read (`GET .../access-overview`). */
  accessOverview: (ws: string) => ["access-overview", ws] as const,
  /** A payment connector's latest webhook deliveries (`GET .../payments/connectors/:id/events`). */
  paymentEvents: (ws: string, id: string) => ["payment-connectors", ws, id, "events"] as const,
  /** One connector (`GET /v1/connectors/:id`). */
  connector: (id: string) => ["connector", id] as const,
  operations: (connectorId: string) => ["operations", connectorId] as const,
  /** A connector's call ledger (`GET /v1/connectors/:id/calls`, keyset pages). */
  connectorCalls: (connectorId: string) => ["connectorCalls", connectorId] as const,
  connections: (ws: string) => ["connections", ws] as const,
  syncs: (tableId: string) => ["syncs", tableId] as const,
  /** The Inflow connector manifests (`GET /v1/inflow/connector-types`): global, not per workspace. */
  inflowConnectorTypes: () => ["inflowConnectorTypes"] as const,
  /** A sync's newest run (`GET /v1/inflow/syncs/:id/runs?limit=1`), for the sync list. */
  syncLastRun: (syncId: string) => ["syncLastRun", syncId] as const,
  /** A sync's run history (`GET /v1/inflow/syncs/:id/runs?limit=`): keyed by sync and limit, so a slower answer for another key never lands here. */
  syncRuns: (syncId: string, limit: number) => ["syncRuns", syncId, limit] as const,
  /** Every sync's run history: the prefix an `inflow_run_changed` event invalidates (the payload has a run id, not a sync id). */
  syncRunsAll: () => ["syncRuns"] as const,
  /** Every sync's newest-run badge. */
  syncLastRunAll: () => ["syncLastRun"] as const,
  /** One Inflow run with its errors (`GET /v1/inflow/runs/:id`); not a workflow run (`qk.run`). */
  inflowRun: (id: string) => ["inflowRun", id] as const,
  inflowRunDetails: () => ["inflowRun"] as const,
  runs: (ws: string, q: RunsQuery) => ["runs", ws, q] as const,
  /** The SLA view of a workspace (`GET /v1/workspaces/:ws/runs/sla`); under the runs prefix, so run events refresh it too. */
  runsSla: (ws: string, q: SlaQuery) => ["runs", ws, "sla", q] as const,
  /** Every runs list of the workspace (any filter): the prefix realtime invalidates. */
  runsAll: (ws: string) => ["runs", ws] as const,
  /** One run's detail (`GET /v1/runs/:id`, with its events and jobs). */
  run: (id: string) => ["run", id] as const,
  /** Every cached run detail: the prefix a job change invalidates. */
  runDetails: () => ["run"] as const,
  events: (ws: string, q: LedgerQuery) => ["events", ws, q] as const,
  eventsAll: (ws: string) => ["events", ws] as const,
  jobs: (ws: string, q: LedgerQuery) => ["jobs", ws, q] as const,
  jobsAll: (ws: string) => ["jobs", ws] as const,
  /** The workspace itself (`GET /v1/workspaces/:ws`). */
  workspace: (ws: string) => ["workspace", ws] as const,
  /** Who the workspace second-factor policy covers and how many enrolled (`GET /v1/workspaces/:ws/mfa-policy`); counts and user ids only. */
  mfaPolicy: (ws: string) => ["mfa-policy", ws] as const,
  /** Pending, expired, accepted and revoked invitations (`GET /v1/workspaces/:ws/invitations`); no link is ever cached here. */
  invitations: (ws: string) => ["invitations", ws] as const,
  /** The workspace's API keys (`GET /v1/workspaces/:ws/api-keys`); a key's secret is never cached here, it only lives in the dialog that created it. */
  apiKeys: (ws: string) => ["api-keys", ws] as const,
  /** The workspace quotas, read-only (`GET /v1/workspaces/:ws/quotas`). */
  quotas: (ws: string) => ["quotas", ws] as const,
  attributes: (ws: string) => ["attributes", ws] as const,
  /** The global permission catalog (`GET /v1/permissions`). */
  permissions: () => ["permissions"] as const,
  /** The audit log under a filter (`GET /v1/workspaces/:ws/audit`), paged by cursor. */
  audit: (ws: string, q: { action?: string; actor?: string; target?: string }) => ["audit", ws, q] as const,
  auditAll: (ws: string) => ["audit", ws] as const,
};
