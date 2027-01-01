// User-facing copy for platform errors (02-interfaces.md §6). One title per catalog code (a full Record, so a new
// code is a compile error until it has copy), plus the structured details the screens render inline. The server's
// `message` is never shown as the title, and anything that is not a platform error reads "Something went wrong".
import { ERROR_CODES, PlatformHttpError, type ErrorCode, type TypeIssue, isRecord } from "@wb/types";

export type ErrorDescription = {
  title: string;
  /** Per-field (column key / form field) messages: `invalid_values`, `invalid_form`. */
  fieldErrors?: Record<string, string>;
  /** Type issues: `type_mismatch`, `validation_failed`. */
  issues?: TypeIssue[];
  /** Publish-check problems: `invalid_definition`, `invalid_calc` (path "" when the problem has none). */
  problems?: { path: string; message: string; code?: string }[];
};

const UNKNOWN_ERROR_TITLE = "Something went wrong";

export const ERROR_TITLES: Record<ErrorCode, string> = {
  // PT400
  bad_request: "The request was not understood",
  invalid_cursor: "This list is out of date; reload it",
  // PT401
  unauthenticated: "Your session has expired; sign in again",
  invalid_signature: "The webhook signature is invalid",
  invalid_secret: "The webhook secret is invalid",
  // PT403
  forbidden: "You don't have access to do that",
  report_scope_unsupported: "Your row scope is not covered by this report",
  not_member: "You are not a member of this workspace",
  suspended: "Your membership is suspended",
  missing_permission: "You don't have permission to do that",
  not_grantable: "You can't grant access you don't hold",
  owner_protected: "The owner can't be changed this way",
  self_edit: "You can't change your own access",
  self_grant_forbidden: "You can't give your own role the unmask permission",
  domain_not_allowed: "That email domain isn't allowed in this workspace",
  email_mismatch: "This invitation was sent to a different email",
  not_author: "Only the author can do that",
  not_uploader: "Only the uploader can do that",
  row_scope: "That record is outside your access",
  column_read_only: "That column is read-only for you",
  column_hidden: "That column is hidden from you",
  state_locked: "This record is locked in its current state",
  cannot_start: "You can't start this workflow",
  transition_role: "Your role can't take this action",
  transition_condition: "This action's conditions aren't met",
  transition_hub_scope: "This action is limited by a hub scope that this row or your profile does not meet",
  not_assignee: "Only the assignee can do that",
  four_eyes: "Someone else must take this action",
  system_role: "Built-in roles can't be changed",
  invalid_state: "The sign-in link is invalid or has expired",
  not_platform_member: "You don't have platform access",
  mfa_required: "Confirm with a second factor to continue",
  workspace_suspended: "This workspace is suspended",
  break_glass_read_only: "Break-glass access is read-only",
  break_glass_expired: "Your break-glass access has ended",
  // PT404
  not_found: "Not found, or you don't have access",
  // PT409
  conflict: "That conflicts with the current state; reload and try again",
  version_conflict: "Someone else changed this; reload to see the latest",
  payment_reference_conflict: "That reference was already used for a different payment request",
  terminal_not_active: "This payment request is already finished and cannot be changed",
  last_platform_owner: "A platform needs at least one owner",
  invalid_workspace_transition: "That change isn't allowed for the workspace's current state",
  workspace_not_suspended: "Suspend the workspace before deleting it",
  purge_started: "This workspace is already being purged and can't be restored",
  grant_active: "You already have active access to this workspace",
  workspace_deleting: "This workspace is being deleted",
  report_not_ready: "This report has not been built yet",
  in_use_by_report: "A report uses this; remove it from the report first",
  row_changed: "The record changed while this ran; try again",
  schema_changed: "The table's columns changed; reload and try again",
  workflow_locked: "Published versions can't be edited; create a draft",
  not_draft: "Only a draft can be edited",
  run_not_running: "This run is no longer running",
  run_exists: "A run is already in progress for this record",
  already_member: "That person is already a member",
  not_pending: "This is no longer pending",
  invitation_accepted: "This invitation has already been accepted",
  invitation_revoked: "This invitation was revoked",
  invitation_expired: "This invitation has expired",
  role_in_use: "This role is still assigned",
  attribute_in_use: "This attribute is still in use",
  module_not_empty: "Remove its tables first",
  column_in_use: "This column is still in use",
  options_in_use: "Some records still use these options",
  table_archived: "This table is archived",
  table_not_archived: "This table isn't archived",
  connection_in_use: "This connection is still used by a sync",
  sync_running: "A sync is already running",
  job_not_retryable: "This job can't be retried",
  payload_expired: "This job's details have expired (older than 90 days), so it can't be retried",
  record_prefix_taken: "Another table in this workspace already uses that record prefix",
  duplicate_key: "That key is already taken",
  slug_taken: "That address is already taken",
  host_taken: "That login host is already used by another workspace",
  host_unverified: "We could not find the verification record in DNS yet",
  workspace_immutable: "This workspace setting can't be changed",
  idempotency_in_progress: "This request is still being processed",
  upsert_key_not_ready: "The upsert key column must be unique and indexed first",
  // PT413
  payload_too_large: "That's too much data for one request",
  file_too_large: "That file is too large",
  // PT415
  unsupported_media_type: "That content type isn't supported",
  mime_not_allowed: "That file type isn't allowed",
  // PT422
  validation_failed: "Some fields are invalid",
  invalid_values: "Some values are invalid",
  invalid_form: "Some form fields are invalid",
  checks_failed: "Some checks failed",
  warnings_unconfirmed: "Confirm the warnings to continue",
  precheck_failed: "A pre-check failed",
  type_mismatch: "The data doesn't match the expected type",
  invalid_filter: "That filter is invalid",
  unknown_column: "That column doesn't exist",
  hidden_column: "That column is hidden from you",
  k_min_fixed_view: "This report is shown as saved for your role: you cannot regroup, filter or compare it",
  cell_too_small: "This group has too few entries to be shown",
  report_rebuilt: "The report was updated while you were reading it. Start again from the first page",
  invalid_key: "That key is invalid",
  invalid_options: "The options are invalid",
  invalid_url: "That URL isn't allowed",
  unsupported_currency: "Only INR payments are supported",
  rule_error: "The rule could not be evaluated",
  rule_callers_break: "Other rules would stop working with this change",
  invalid_effective_date: "That effective date is not allowed",
  invalid_calc: "The calculation is invalid",
  column_calculated: "This column is calculated and cannot be edited",
  confirmation_mismatch: "The text you typed does not match",
  report_too_large: "This report would hold too many rows; narrow it with a filter or a shorter window",
  derived_list_unresolved: "Something went wrong applying this access rule; try again or contact support",
  invalid_config: "The configuration is invalid",
  match_column_not_ready: "The column used to match rows is not ready: its unique index is still building or was dropped",
  invalid_definition: "Fix the problems before publishing",
  tests_failed: "Some tests failed",
  conversion_failed: "Some values can't be converted",
  constraint_violators: "Some records break this constraint",
  scope_not_compilable: "This row scope can't be applied",
  unknown_attribute: "That attribute doesn't exist",
  not_masked: "That value isn't masked for you, so there is nothing to reveal",
  source_required: "Say which legacy source to read: this table has none or several",
  invalid_reason: "Give a reason of 10 to 500 characters that does not contain the value",
  mask_not_supported: "This column can't be masked",
  calc_reads_masked: "This calculation reads a masked column",
  for_each_source: "The list this step repeats over is not a list of objects",
  for_each_too_many: "The list has more items than this step allows",
  unknown_role: "That role doesn't exist",
  unknown_permission: "That permission doesn't exist",
  unknown_table: "That table doesn't exist",
  unknown_state: "That workflow has no such state",
  bad_attributes: "The attribute values are invalid",
  not_active_member: "Some people aren't active members",
  owner_role: "The owner role can't be assigned this way",
  system_column: "System columns can't be changed",
  status_column: "Status columns are changed by workflows",
  empty_body: "Write something first",
  too_long: "That's too long",
  bad_path: "That path is invalid",
  not_uploaded: "The file hasn't finished uploading",
  binding_limit: "Too many query bindings",
  function_error: "The function failed",
  function_timeout: "The function took too long",
  reference_missing: "A referenced item no longer exists",
  statement_timeout: "That took too long; narrow the filters",
  idempotency_mismatch: "This request was already sent with different content",
  // PT429
  rate_limited: "Too many requests; wait a moment and try again",
  quota_exceeded: "The workspace quota is used up",
  // PT500
  internal: UNKNOWN_ERROR_TITLE,
  // PT503
  not_ready: "The platform isn't ready yet; try again shortly",
  ddl_lock_timeout: "The table is busy; try again shortly",
  circuit_open: "The integration is paused after repeated failures",
  queue_backpressure: "The platform is busy; try again shortly",
  // PT504
  pipeline_timeout: "This took too long and was stopped",
  invalid_inputs: "A value for the automatic step could not be prepared, so the move was not made",
};

type PlatformErrorLike = { status: number; code: ErrorCode; details?: unknown };


const isErrorCode = (v: unknown): v is ErrorCode => typeof v === "string" && Object.prototype.hasOwnProperty.call(ERROR_CODES, v);

/**
 * The platform error in `e`, if any: a `PlatformHttpError`, or a duck-typed one (the class can load twice across
 * bundles, so `instanceof` alone is not enough) whose `code` is a catalog code.
 */
export function asPlatformError(e: unknown): PlatformErrorLike | null {
  if (e instanceof PlatformHttpError) return e;
  if (!isRecord(e) || !isErrorCode(e.code)) return null;
  if (e.name !== "PlatformHttpError" && typeof e.status !== "number") return null;
  return {
    status: typeof e.status === "number" ? e.status : ERROR_CODES[e.code].status,
    code: e.code,
    details: e.details,
  };
}

function fieldErrors(details: unknown): Record<string, string> | undefined {
  if (!isRecord(details) || !isRecord(details.errors)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(details.errors)) if (typeof v === "string") out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

function issuePath(p: unknown): string | null {
  if (typeof p === "string") return p;
  if (Array.isArray(p) && p.every((s) => typeof s === "string" || typeof s === "number")) return p.join(".");
  return null;
}

function issues(details: unknown): TypeIssue[] | undefined {
  if (!isRecord(details) || !Array.isArray(details.issues)) return undefined;
  const out: TypeIssue[] = [];
  for (const i of details.issues) {
    if (!isRecord(i) || typeof i.message !== "string") continue;
    const path = issuePath(i.path);
    if (path === null) continue;
    out.push({ path, expected: typeof i.expected === "string" ? i.expected : "", message: i.message });
  }
  return out.length ? out : undefined;
}

/** A problem with no `path` (one about the whole change, e.g. `calc_exposes_hidden_inputs`) keeps its message, with path "". */
function problems(details: unknown): { path: string; message: string; code?: string }[] | undefined {
  if (!isRecord(details) || !Array.isArray(details.problems)) return undefined;
  const out = details.problems
    .filter((p): p is { path?: string; message: string; code?: unknown } => isRecord(p) && (p.path === undefined || typeof p.path === "string") && typeof p.message === "string")
    .map((p) => ({ path: p.path ?? "", message: p.message, ...(typeof p.code === "string" ? { code: p.code } : {}) }));
  return out.length ? out : undefined;
}

/** A title plus the structured details (field errors, type issues, publish problems) for any thrown value. */
export function describeError(e: unknown): ErrorDescription {
  const err = asPlatformError(e);
  if (!err) return { title: UNKNOWN_ERROR_TITLE };
  const out: ErrorDescription = { title: ERROR_TITLES[err.code] ?? UNKNOWN_ERROR_TITLE };
  switch (err.code) {
    case "invalid_values":
    case "invalid_form": {
      const f = fieldErrors(err.details);
      if (f) out.fieldErrors = f;
      break;
    }
    case "type_mismatch":
    case "validation_failed":
    // Inflow connections: `details.issues` are TypeIssues against the connector's configSchema (E).
    case "invalid_config": {
      const i = issues(err.details);
      if (i) out.issues = i;
      break;
    }
    case "invalid_definition":
    case "invalid_calc": {
      const p = problems(err.details);
      if (p) out.problems = p;
      break;
    }
  }
  return out;
}
