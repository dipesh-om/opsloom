import { BlockedRequestError } from '../http/ssrf';

/** What a failed relay attempt is reported as: the only classes ever stored or shown (never the transport's text). */
export type MailErrorClass = 'auth_failed' | 'unreachable' | 'rejected';

const UNREACHABLE = new Set(['ECONNECTION', 'ETIMEDOUT', 'ETIMEOUT', 'ESOCKET', 'ECONNRESET', 'ECONNREFUSED', 'EDNS', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETLS', 'EREQUIRETLS']);
const AUTH_REPLIES = new Set([530, 534, 535, 538]);

/** The class of a nodemailer failure: bad credentials, a relay that could not be reached (or refused by the SSRF guard), or anything the relay answered. */
export function classifyMailError(err: unknown): MailErrorClass {
  if (err instanceof BlockedRequestError) return 'unreachable';
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown };
  if (e.code === 'EAUTH' || (typeof e.responseCode === 'number' && AUTH_REPLIES.has(e.responseCode))) return 'auth_failed';
  if (typeof e.code === 'string' && UNREACHABLE.has(e.code)) return 'unreachable';
  return 'rejected';
}
