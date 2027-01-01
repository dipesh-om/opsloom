import { createHash, randomBytes } from 'node:crypto';
import type { InvitationState } from '@wb/types';

/** Invitation tokens (spec §5.2 "Token hashing"): 32 random bytes as lower-case hex; only the sha256 is stored. */
const TOKEN_RE = /^[0-9a-f]{64}$/;

export const hashInviteToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** A fresh token and its sha256 hex. The plaintext is returned once (create/resend) and lives only in the link. */
export function newInviteToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('hex');
  return { token, hash: hashInviteToken(token) };
}

/** Whether `s` is shaped like a token (checked before any lookup; anything else is `not_found`). */
export const isInviteToken = (s: string): boolean => TOKEN_RE.test(s);

/** The fields of an invitation its state is computed from (timestamps as ISO strings or Dates). */
export interface InvitationTimes {
  acceptedAt: string | Date | null;
  revokedAt: string | Date | null;
  expiresAt: string | Date;
}

/** Computed state, precedence accepted > revoked > expired > pending; expired from `expiresAt` on (exclusive). */
export function invitationState(row: InvitationTimes, now: Date): InvitationState {
  if (row.acceptedAt) return 'accepted';
  if (row.revokedAt) return 'revoked';
  if (new Date(row.expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'pending';
}

const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `url` with the segment after every `/invitations/` replaced by `[redacted]` unless it is a UUID (an invitation id of
 * the workspace routes): the public preview/accept URLs carry the plaintext token, which must never reach the logs.
 */
export const redactInviteTokens = (url: string): string =>
  url.replace(/(\/invitations\/)([^/?#]+)/gi, (m, prefix: string, seg: string) => (UUID_SEGMENT_RE.test(seg) ? m : `${prefix}[redacted]`));
