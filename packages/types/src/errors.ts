import { z } from 'zod';

// 02-interfaces.md §6: the error code catalog, grouped by family. The HTTP status is the family's numeric part.
const CODES_BY_FAMILY = {
  PT400: ['bad_request', 'invalid_cursor', 'not_masked', 'source_required'],
  PT401: ['unauthenticated', 'invalid_signature', 'invalid_secret'],
  PT403: [
    'forbidden', 'not_member', 'suspended', 'missing_permission', 'not_grantable', 'owner_protected', 'self_edit', 'self_grant_forbidden',
    'domain_not_allowed', 'email_mismatch', 'not_author', 'not_uploader', 'row_scope', 'column_read_only',
    'column_hidden', 'state_locked', 'cannot_start', 'transition_role', 'transition_condition', 'transition_hub_scope', 'not_assignee',
    'four_eyes', 'system_role', 'invalid_state', 'not_platform_member', 'mfa_required', 'workspace_suspended',
    'break_glass_read_only', 'break_glass_expired',
    'report_scope_unsupported',
  ],
  PT404: ['not_found'],
  PT409: [
    'conflict', 'version_conflict', 'row_changed', 'schema_changed', 'workflow_locked', 'not_draft', 'run_not_running',
    'run_exists', 'already_member', 'not_pending', 'invitation_accepted', 'invitation_revoked', 'invitation_expired',
    'role_in_use', 'attribute_in_use', 'module_not_empty', 'column_in_use', 'options_in_use', 'table_archived',
    'table_not_archived', 'connection_in_use', 'sync_running', 'job_not_retryable', 'duplicate_key', 'slug_taken', 'host_taken',
    'workspace_immutable', 'idempotency_in_progress', 'upsert_key_not_ready', 'match_column_not_ready', 'payment_reference_conflict', 'terminal_not_active',
    'last_platform_owner', 'invalid_workspace_transition', 'workspace_not_suspended', 'purge_started', 'grant_active',
    'workspace_deleting',
    'report_not_ready', 'report_rebuilt', 'in_use_by_report',
    'payload_expired', 'record_prefix_taken',
  ],
  PT413: ['payload_too_large', 'file_too_large'],
  PT415: ['unsupported_media_type', 'mime_not_allowed'],
  PT422: [
    'validation_failed', 'invalid_values', 'invalid_form', 'checks_failed', 'warnings_unconfirmed', 'precheck_failed',
    'type_mismatch', 'invalid_filter', 'unknown_column', 'hidden_column', 'k_min_fixed_view', 'cell_too_small', 'invalid_key', 'invalid_options',
    'invalid_url', 'invalid_config', 'invalid_inputs', 'invalid_definition', 'tests_failed', 'conversion_failed', 'constraint_violators',
    'scope_not_compilable', 'unknown_attribute', 'unknown_role', 'unknown_permission', 'unknown_table', 'unknown_state',
    'bad_attributes', 'not_active_member', 'owner_role', 'system_column', 'status_column', 'empty_body', 'too_long',
    'bad_path', 'not_uploaded', 'binding_limit', 'function_error', 'function_timeout', 'reference_missing',
    'statement_timeout', 'idempotency_mismatch', 'unsupported_currency',
    'for_each_source', 'for_each_too_many', 'rule_error', 'rule_callers_break', 'invalid_effective_date', 'invalid_calc', 'column_calculated',
    'confirmation_mismatch', 'report_too_large', 'host_unverified', 'mask_not_supported', 'calc_reads_masked', 'invalid_reason',
  ],
  PT429: ['rate_limited', 'quota_exceeded'],
  PT500: ['internal', 'derived_list_unresolved'],
  PT503: ['not_ready', 'ddl_lock_timeout', 'circuit_open', 'queue_backpressure'],
  PT504: ['pipeline_timeout'],
} as const;

export type ErrorFamily = keyof typeof CODES_BY_FAMILY;
export type ErrorCode = (typeof CODES_BY_FAMILY)[ErrorFamily][number];

export const ERROR_CODES: Readonly<Record<ErrorCode, { family: ErrorFamily; status: number }>> = Object.freeze(
  Object.fromEntries(
    (Object.entries(CODES_BY_FAMILY) as [ErrorFamily, readonly ErrorCode[]][]).flatMap(([family, codes]) =>
      codes.map((code) => [code, Object.freeze({ family, status: Number(family.slice(2)) })]),
    ),
  ) as Record<ErrorCode, { family: ErrorFamily; status: number }>,
);

export const ErrorCodeEnum = z.enum(Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]]);

export const ErrorEnvelopeSchema = z.object({
  code: ErrorCodeEnum,
  message: z.string(),
  details: z.unknown().optional(),
});
export interface ErrorEnvelope {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

/** Thrown by the platform client for every non-2xx response. */
export class PlatformHttpError extends Error {
  status: number;
  code: ErrorCode;
  details?: unknown;

  constructor(status: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'PlatformHttpError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
