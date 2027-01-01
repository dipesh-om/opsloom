import { z } from 'zod';

// SP1-01: the signed-in user's own security surface (second factor status, sessions, security events). Per user, never per workspace.

/** One of the caller's sessions. Never the session token: the list is safe to hand to a UI. */
export const UserSessionDTOSchema = z.object({
  id: z.string().uuid(),
  /** True for the session that made this request. */
  current: z.boolean(),
  /** True when the session was made by a second-factor verification. */
  aal2: z.boolean(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: z.string(),
  /** Last time the session was used or refreshed (Better Auth refreshes it at most once a day). */
  lastSeenAt: z.string(),
  expiresAt: z.string(),
});
export type UserSessionDTO = z.infer<typeof UserSessionDTOSchema>;

export const RevokeOtherSessionsResultSchema = z.object({ revoked: z.number().int().min(0) });
export type RevokeOtherSessionsResult = z.infer<typeof RevokeOtherSessionsResultSchema>;

/** Where the caller stands on the second factor. `recoveryCodesLeft` is a count; the codes are shown once, when made. */
export const SecurityStatusDTOSchema = z.object({
  twoFactorEnabled: z.boolean(),
  /** The assurance level of this session. An enrolled user on `aal1` must verify a code to reveal masked values (`mfa_required`). */
  aal: z.enum(['aal1', 'aal2']),
  recoveryCodesLeft: z.number().int().min(0),
  sessionCount: z.number().int().min(0),
  /** SP1-01d: true when a workspace of the caller (or the platform) requires a second factor of them, so it cannot be switched off (`mfa_required_by_policy`). Never says which. */
  mfaRequiredByPolicy: z.boolean(),
});
export type SecurityStatusDTO = z.infer<typeof SecurityStatusDTOSchema>;

export const SECURITY_EVENT_KINDS = [
  'mfa_enabled',
  'mfa_disabled',
  'recovery_codes_regenerated',
  'recovery_code_used',
  'mfa_failed',
  'session_revoked',
  'other_sessions_revoked',
  'created_by_gate',
] as const;
export const SecurityEventKindEnum = z.enum(SECURITY_EVENT_KINDS);
export type SecurityEventKind = z.infer<typeof SecurityEventKindEnum>;

export const SecurityEventDTOSchema = z.object({
  id: z.string().uuid(),
  kind: SecurityEventKindEnum,
  sessionId: z.string().uuid().nullable(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: z.string(),
});
export type SecurityEventDTO = z.infer<typeof SecurityEventDTOSchema>;
