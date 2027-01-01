/**
 * Config as code, Task 29 (pure part): the two runtime rules of an environment file that need no database.
 * `writeHostAllowed` decides `settings.config.allowedWriteHosts`; `mockFor` decides `settings.config.mocks`. The executor wiring that reads the
 * workspace settings and calls these is a separate slice.
 */

const PRODUCTION = /^(prod|production)$/i;

/** Lower case, no spaces, no port, no trailing dot. */
function normalizeHost(raw: string): string {
  let h = raw.trim().toLowerCase();
  const colon = h.lastIndexOf(':');
  if (colon > -1 && !h.includes(']') && h.indexOf(':') === colon) h = h.slice(0, colon); // `host:port` (a bare IPv6 literal has several colons and is left alone)
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/**
 * Is a call of an operation allowed by the environment's write-host allow-list? `null`/`undefined` = no list, everything is allowed. A read-only
 * operation is always allowed. Any other operation needs its resolved host to be listed: exactly, or under a `*.domain` entry (subdomains only, never
 * the bare domain). An empty list, a missing host or a bare `*` refuse (fail closed).
 */
export function writeHostAllowed(allowed: readonly string[] | null | undefined, host: string | null | undefined, readOnly: boolean): boolean {
  if (allowed === null || allowed === undefined) return true;
  if (readOnly) return true;
  if (typeof host !== 'string') return false;
  const h = normalizeHost(host);
  if (h === '') return false;
  return allowed.some((entry) => {
    const e = normalizeHost(entry);
    if (e.startsWith('*.')) {
      const suffix = e.slice(1); // ".domain"
      return suffix.length > 1 && h.length > suffix.length && h.endsWith(suffix);
    }
    return e !== '' && e !== '*' && e === h;
  });
}

export type MockDecision = { mocked: false } | { mocked: true; response: unknown };

/**
 * The canned response for a `connector.op` key, if mocks apply. Mocks are honoured only outside production, or when the workspace `config_mode` is
 * `open`. A missing or empty environment name counts as production (fail closed). The response is a copy.
 */
export function mockFor(
  mocks: Readonly<Record<string, unknown>> | null | undefined,
  operationKey: string,
  ctx: { environment: string | null | undefined; configMode: string | null | undefined },
): MockDecision {
  if (!mocks) return { mocked: false };
  const env = (ctx.environment ?? '').trim();
  const production = env === '' || PRODUCTION.test(env);
  if (production && ctx.configMode !== 'open') return { mocked: false };
  if (!Object.prototype.hasOwnProperty.call(mocks, operationKey)) return { mocked: false };
  const response = mocks[operationKey];
  return { mocked: true, response: response === undefined ? null : structuredClone(response) };
}
