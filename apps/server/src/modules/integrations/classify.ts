import { InputError } from '../../common/http/render';
import { BlockedRequestError } from '../../common/http/ssrf';
import type { HttpResult } from '../../common/http/transport';

// Track O Task 16c (Rev 7b F2; frozen in 02 §3 IntegrationsModule, Rev 7b): what a non-success outcome means for a retry.
//   retryable: the upstream told us to come back (429, 502, 503, 504) or never saw the request (transport error, sent = false)
//   unknown:   the request was sent and the outcome is not known (timeout, reset, abort with sent = true; HTTP 500 and other 5xx)
//   permanent: retrying cannot help (other 4xx, a 2xx/3xx that is not a success, an SSRF block, an input/render error)

export type ResponseClass = 'retryable' | 'unknown' | 'permanent';

const RETRYABLE_STATUS: ReadonlySet<number> = new Set([429, 502, 503, 504]);

/**
 * Pure. Only called for a non-success outcome: a response that got here with a status below 400 is a 2xx/3xx whose
 * `success_condition` (or output mapping/schema) failed, which is permanent. `sent` is whether the request may have reached
 * the upstream (see `sentFromError` in the service: conservative, true unless we know it was never written).
 */
export function classifyResponse(res: HttpResult | Error, sent: boolean): ResponseClass {
  if (res instanceof Error) {
    if (res instanceof BlockedRequestError || res instanceof InputError) return 'permanent';
    return sent ? 'unknown' : 'retryable';
  }
  if (RETRYABLE_STATUS.has(res.status)) return 'retryable';
  if (res.status >= 500) return 'unknown';
  return 'permanent';
}

/** Codes that can only happen before any byte of the request reached the upstream (the connect or the lookup failed). */
const UNSENT_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
/** Network-level codes that are "never sent" only when raised by the connect or the lookup; mid-stream (read/write) the request was sent. */
const UNSENT_IF_CONNECT: ReadonlySet<string> = new Set(['ENETUNREACH', 'EHOSTUNREACH']);
const CONNECT_SYSCALLS: ReadonlySet<string> = new Set(['connect', 'getaddrinfo']);

/**
 * Whether the request may have been written to the socket, judged from the transport's error. N's transport reports no
 * such flag, so this is conservative: only a refused connection, a DNS failure or an unreachable network counts as "never
 * sent"; a reset, a timeout (the transport's timeout covers connect and read and cannot tell them apart), a size cap, a
 * redirect failure and anything unrecognised count as sent. A blocked/input error never reached the wire.
 * ENETUNREACH / EHOSTUNREACH count as unsent only with `err.syscall` `connect` or `getaddrinfo`.
 *
 * RESIDUAL RISK (N's transport is not ours to change): the transport follows same-host redirects internally and reports
 * only the final error, so a refused/unreachable connection on a LATER hop looks like "never sent" although an earlier hop
 * (a POST that redirected) was sent. It needs the same host to accept one connection and refuse the next, which is rare;
 * the fix is for `performRequest` to expose how many hops were sent (proposal to Track N). A redirected RESPONSE is handled:
 * see `CallOutcome.redirected`.
 */
export function sentFromError(err: unknown): boolean {
  if (err instanceof BlockedRequestError || err instanceof InputError) return false;
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return true;
  if (UNSENT_CODES.has(code)) return false;
  const syscall = (err as { syscall?: unknown }).syscall;
  return !(UNSENT_IF_CONNECT.has(code) && typeof syscall === 'string' && CONNECT_SYSCALLS.has(syscall));
}
