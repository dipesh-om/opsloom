import { PlatformHttpError, type ErrorCode } from "@wb/types";

// 02-interfaces §12.5: the codes a platform route can return, in plain words for the console.
const MESSAGES: Partial<Record<ErrorCode, string>> = {
  unauthenticated: "Your session has ended. Sign in again.",
  not_platform_member: "You are not a member of the platform team.",
  mfa_required: "This action needs a second factor. Sign in with MFA and try again.",
  missing_permission: "Your platform role does not allow this action.",
  forbidden: "You are not allowed to do this.",
  validation_failed: "Some of the values are not valid. Check the form and try again.",
  confirmation_mismatch: "The text you typed does not match the workspace slug.",
  rate_limited: "Too many requests. Wait a moment and try again.",
  not_found: "That item no longer exists.",
  last_platform_owner: "This is the last platform owner. Make someone else an owner first.",
  invalid_workspace_transition: "The workspace is not in a state that allows this change. Reload and check its status.",
  workspace_not_suspended: "Suspend the workspace first, then delete it.",
  purge_started: "The purge has already started, so the workspace can no longer be restored.",
  grant_active: "You already have an active break-glass grant on this workspace.",
  workspace_deleting: "The workspace is being deleted, so access cannot be granted.",
  break_glass_expired: "The break-glass grant has expired.",
  not_pending: "That request is no longer pending.",
  job_not_retryable: "That job cannot be retried in its current state.",
  payload_expired: "The job's payload expired (older than 90 days); it can no longer be retried or replayed.",
  record_prefix_taken: "That record prefix is already used by another table.",
  ddl_lock_timeout: "The database was busy. Try again in a moment.",
  conflict: "Someone else changed this at the same time. Reload and try again.",
  internal: "The platform hit an unexpected error. Try again, and report it if it keeps happening.",
  not_ready: "The platform is not ready yet. Try again shortly.",
};

export const PLATFORM_ERROR_CODES = Object.keys(MESSAGES) as ErrorCode[];

const FALLBACK = "Something went wrong. Try again.";

export function describePlatformError(code: string): string {
  return (MESSAGES as Record<string, string | undefined>)[code] ?? FALLBACK;
}

/** Toast and dialog text for a caught value. */
export function errorMessage(e: unknown): string {
  if (e instanceof PlatformHttpError) return describePlatformError(e.code);
  if (e instanceof Error && e.message) return e.message;
  return FALLBACK;
}
