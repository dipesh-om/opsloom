// Which tables of the platform schemas a workspace move carries, and how. Every table of `public`, `private` and `identity` is on
// exactly one list; `catalog.ts` and the catalog integration test fail when the database has a table or a column that is not placed.
// Copied from the shape of the clone tool's list (draft wb#635), not imported from it.
//
// A table on INCLUDED lists only the columns that are NOT plainly copied: `drop` (not exported, the target takes the default; with a
// reason), `user` (holds a user id, mapped through the user map) and `generated` (never written). Every other column is `copy`.
// When in doubt a table is included: one table too many is harmless, one too few loses data.

import { MoveError } from './errors';

export type ColumnKind = 'copy' | 'drop' | 'user' | 'generated';

export interface IncludedTable {
  /** Columns not exported: the target takes the default. Value = the reason. */
  drop?: Record<string, string>;
  /** Columns that hold a user id (rewritten through the user map as rows load). */
  user?: string[];
  /** Generated columns: never written. */
  generated?: string[];
  /** Copied columns left out of the checksum: the database rewrites them on insert or update. */
  noChecksum?: string[];
  /**
   * Rows not exported (and not in the checksum, on both sides): those whose column holds one of the values. A row that is still to be
   * sent holds its recipient address and text, which would put personal data outside people.json.
   */
  skipRows?: { column: string; in: string[]; reason: string };
  /** The columns rows are exported and compared in when it is not the primary key (as the columns are, no cast): the order the import must keep. */
  orderBy?: string[];
}

export type ExcludedClass = 'secret' | 'identity' | 'platform' | 'derived' | 'runtime' | 'workspace_keys';
export const EXCLUDED_CLASSES: readonly ExcludedClass[] = ['secret', 'identity', 'platform', 'derived', 'runtime', 'workspace_keys'];

export interface ExcludedTable {
  class: ExcludedClass;
  reason: string;
}

const W = 'host- or moment-dependent: set at import';
const SECRET_REF = 'secret reference, blanked: imported disabled, the operator sets the secret up again';
const SECRET_HASH = 'webhook hash, blanked: the operator rotates it on the target';

export const INCLUDED: Record<string, IncludedTable> = {
  'public.audit_log': { user: ['actor_id'] },
  'public.column_access': {},
  'public.config_applied_objects': {},
  'public.config_deployments': { user: ['actor_id'] },
  'public.config_plans': { user: ['created_by'] },
  'public.config_rename_journal': {},
  'public.config_renames_applied': {},
  'public.connector_operations': {},
  'public.connectors': { drop: { secret_id: SECRET_REF, secret_name: SECRET_REF }, generated: ['has_secret'], user: ['created_by'] },
  'public.data_columns': {},
  'public.data_table_keys': { user: ['created_by'] },
  'public.data_tables': { user: ['created_by'] },
  'public.emitters': {},
  'public.event_deliveries': {},
  'public.event_types': {},
  'public.events': {},
  'public.form_versions': { user: ['created_by', 'published_by'] },
  'public.forms': { user: ['created_by'] },
  'public.function_results': { user: ['actor_id'] },
  'public.function_versions': { user: ['published_by'] },
  'public.functions': { user: ['created_by'] },
  'public.inflow_connections': { drop: { secret_id: SECRET_REF, secret_name: SECRET_REF }, user: ['created_by'] },
  'public.inflow_run_errors': {},
  'public.inflow_run_pages': {},
  'public.inflow_runs': { user: ['approved_by', 'started_by'] },
  'public.inflow_syncs': { drop: { webhook_secret_hash: SECRET_HASH }, user: ['created_by'] },
  'public.inflow_webhook_receipts': {},
  'public.integration_calls': { user: ['actor_id'] },
  'public.invokers': { drop: { secret_hash: SECRET_HASH }, user: ['created_by'] },
  'public.ledger_accounts': {},
  'public.ledger_buckets': {},
  'public.ledger_drift_reviews': { user: ['reviewed_by'] },
  'public.ledger_entries': { drop: { seq: 'assigned by ledger_entry_before; entries are exported in seq order', txid: 'assigned by ledger_entry_before' }, user: ['approved_by', 'posted_by'], orderBy: ['seq'] },
  'public.ledger_force_log': { user: ['actor'] },
  'public.ledger_lines': {},
  'public.ledger_manual_requests': { user: ['decided_by', 'requested_by'], noChecksum: ['created_at', 'decided_at'] }, // ledger_manual_guard sets both to now()
  'public.ledger_settings': {},
  'public.module_access': {},
  'public.modules': {},
  'public.notification_deliveries': {
    user: ['created_by'],
    drop: { message: 'the recipient address and the full text: only an unsent row holds one (the check constraint), and those rows are skipped; dropped as well in case the list drifts' },
    skipRows: { column: 'status', in: ['queued', 'sending', 'retrying'], reason: 'unsent: `message` holds the recipient address and the full text, and the check constraint requires it for exactly these statuses' },
  },
  'public.notification_preferences': { user: ['updated_by'] },
  'public.notification_template_versions': { user: ['created_by', 'published_by'] },
  'public.notification_templates': { user: ['created_by'] },
  'public.notification_user_preferences': { user: ['user_id'] },
  'public.notifications': { user: ['user_id'] },
  'public.payment_bindings': {},
  'public.payment_connectors': { drop: { webhook_secret_id: SECRET_REF, webhook_prev_secret_id: SECRET_REF, client_prev_secret_id: SECRET_REF, webhook_prev_expires_at: 'goes with its blanked secret (a table check)', client_prev_expires_at: 'goes with its blanked secret (a table check)' } },
  'public.payment_events': {},
  'public.payment_refunds': { user: ['actor_id'] },
  'public.payment_requests': {},
  'public.payment_terminals': {},
  'public.report_access': {},
  'public.report_measure_overrides': { user: ['created_by'] },
  'public.report_refreshes': { user: ['requested_by'] },
  'public.reports': { user: ['created_by'] },
  'public.row_assignees': { user: ['assigned_by', 'user_id'] },
  'public.row_attachments': { user: ['uploaded_by'] },
  'public.row_comments': { user: ['author_id', 'mentions'] },
  'public.row_file_uploads': {},
  'public.row_followers': { user: ['user_id'] },
  'public.row_history': { user: ['actor_id'] },
  'public.rule_compare_reports': { user: ['created_by', 'signed_off_by'] },
  'public.rule_usages': {},
  'public.rule_versions': { user: ['edited_by', 'editors', 'published_by'] },
  'public.rules': { user: ['created_by'] },
  'public.run_history': { user: ['actor_id'] },
  'public.run_timers': {},
  'public.state_column_locks': {},
  'public.state_timers': {},
  'public.states': {},
  'public.table_access': {},
  'public.table_user_state': { user: ['user_id'] },
  'public.table_views': { user: ['owner_id'] },
  'public.table_workflows': {},
  'public.trace_keys': {},
  'public.trace_links': {},
  'public.transitions': {},
  'public.vendor_connectors': {},
  'public.workflow_access': {},
  'public.workflow_runs': { user: ['started_by'] },
  'public.workflow_templates': { user: ['created_by'] },
  'public.workflow_test_samples': { user: ['created_by'] },
  'public.workflow_versions': { user: ['published_by'] },
  'public.workflows': { user: ['created_by'] },
  'public.workspace_attributes': {},
  'public.workspace_members': { user: ['invited_by', 'user_id'] },
  'public.workspace_quotas': {},
  'public.workspace_roles': {},
  'public.workspaces': {
    user: ['owner_id'],
    drop: {
      name: 'given at import', slug: 'given at import', key: 'given at import', allowed_email_domains: 'belongs to the host', status: 'always suspended on import',
      status_reason: W, status_changed_at: W, status_changed_by: W, purge_after: W, updated_at: W, branding_host_verified: 'custom host: reset', branding_host_checked_at: 'custom host: reset',
      branding_host_misses: 'custom host: reset', config_mode: 'reset to open', config_unlocked_until: 'reset to open', config_drift_items: 'reset to open',
      config_drift_checked_at: 'reset to open', config_drift_failed: 'reset to open',
    },
  },
};

export const EXCLUDED: Record<string, ExcludedTable> = {
  'identity.accounts': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.jwks': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.phone_otps': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.rate_limits': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.security_events': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.sessions': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.two_factor_used_codes': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.two_factors': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.users': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'identity.verifications': { class: 'identity', reason: 'users, sessions, passwords, codes and two-factor are global' },
  'private.metadata_versions': { class: 'platform', reason: 'cache version, maintained by triggers' },
  'private.secrets': { class: 'secret', reason: 'secret values' },
  'private.workspace_keys': { class: 'workspace_keys', reason: 'the data key: re-wrapped, see \'Data key\'' },
  'public.api_key_signatures': { class: 'secret', reason: 'api key credentials' },
  'public.api_keys': { class: 'secret', reason: 'api keys: an old key does not follow the workspace' },
  'public.audit_export_files': { class: 'runtime', reason: 'audit export artifacts, rebuilt on request' },
  'public.audit_export_jobs': { class: 'runtime', reason: 'audit export jobs' },
  'public.circuit_breakers': { class: 'runtime', reason: 'circuit breaker state' },
  'public.config_secret_names': { class: 'secret', reason: 'secret names' },
  'public.dead_letters': { class: 'runtime', reason: 'dead letters' },
  'public.inflow_dry_run_keys': { class: 'runtime', reason: 'dry-run keys of a live run' },
  'public.inflow_usage': { class: 'runtime', reason: 'usage counters' },
  'public.integration_rate': { class: 'runtime', reason: 'rate counters' },
  'public.jobs': { class: 'runtime', reason: 'job queue' },
  'public.ledger_balances': { class: 'derived', reason: 'rebuilt by the ledger triggers from the lines; compared against the source' },
  'public.ledger_counters': { class: 'derived', reason: 'rebuilt by the ledger triggers; compared against the source' },
  'public.migration_adoptions': { class: 'runtime', reason: "bound to the source's migration window and API key, which do not move (foreign keys to excluded tables); re-run the migration on the target" },
  'public.migration_batches': { class: 'runtime', reason: "bound to the source's migration window and API key, which do not move (foreign keys to excluded tables); re-run the migration on the target" },
  'public.migration_legacy_ids': { class: 'runtime', reason: "bound to the source's migration window and API key, which do not move (foreign keys to excluded tables); re-run the migration on the target" },
  'public.migration_member_ids': { class: 'runtime', reason: "bound to the source's migration window and API key, which do not move (foreign keys to excluded tables); re-run the migration on the target" },
  'public.migration_principals': { class: 'runtime', reason: 'migration window state of the source workspace' },
  'public.migration_windows': { class: 'runtime', reason: 'migration window state of the source workspace' },
  'public.permission_catalog': { class: 'platform', reason: 'platform-wide' },
  'public.platform_access_grants': { class: 'platform', reason: 'platform support grants' },
  'public.platform_audit_export_files': { class: 'platform', reason: 'platform-wide' },
  'public.platform_audit_export_jobs': { class: 'platform', reason: 'platform-wide' },
  'public.platform_audit_log': { class: 'platform', reason: 'platform-wide' },
  'public.platform_members': { class: 'platform', reason: 'platform-wide' },
  'public.platform_ticks': { class: 'platform', reason: 'scheduler state' },
  'public.profiles': { class: 'identity', reason: 'created by the trigger on identity.users' },
  'public.queue_outbox': { class: 'runtime', reason: 'queue' },
  'public.rate_buckets': { class: 'runtime', reason: 'rate counters' },
  'public.request_idempotency': { class: 'runtime', reason: 'request replay cache' },
  'public.scheduler_runs': { class: 'platform', reason: 'scheduler state' },
  'public.workspace_db_role_health': { class: 'runtime', reason: 'health check state, re-checked by the platform' },
  'public.workspace_email_settings': { class: 'secret', reason: 'left empty: the target sets its own relay (the revision trigger then never fires)' },
  'public.workspace_host_challenges': { class: 'secret', reason: 'a host-verification token' },
  'public.workspace_invitations': { class: 'secret', reason: 'an old invitation (token hash) does not follow the workspace' },
};

/**
 * The derived tables the target rebuilds by its own triggers, and the columns of each that are compared: the counter's memo columns hold the
 * transaction id and the entry of the LAST posting (for a replay inside one transaction), so they are left out.
 */
export const DERIVED: Record<string, string[]> = {
  'public.ledger_balances': [],
  'public.ledger_counters': ['memo_txid', 'memo_entry', 'memo_lines'],
};

/** The columns the checksum of an included table leaves out: the ones the database rewrites, the ones not exported, and generated ones. */
export function checksumSkip(table: string): string[] {
  const t = INCLUDED[table];
  if (!t) throw new MoveError('table_not_included', `table ${table} is not an included table`);
  return [...new Set([...(t.noChecksum ?? []), ...Object.keys(t.drop ?? {}), ...(t.generated ?? [])])];
}
