export const KIT_ERROR_CODES = [
  'field_mismatch',
  'not_masked',
  'not_denied',
  'denied_ui_only',
  'state_mismatch',
  'unknown_workspace',
  'unknown_row',
  'unknown_role',
  'transition_refused',
  'http_error',
  'host_refused',
  'prod_refused',
  'wb_failed',
] as const;
export type KitErrorCode = (typeof KIT_ERROR_CODES)[number];

/** Carries a code and short identifying keys, never a record value. */
export class KitAssertionError extends Error {
  readonly code: KitErrorCode;
  readonly keys: Record<string, string | number>;
  /** `cause` may hold the raw (value-bearing) error; reporters read only `code`, so it is never printed. */
  constructor(code: KitErrorCode, keys: Record<string, string | number> = {}, cause?: unknown) {
    super([code, ...Object.entries(keys).map(([k, v]) => `${k}=${String(v).replace(/[^\w./:-]/g, '?').slice(0, 80)}`)].join(' '), cause === undefined ? undefined : { cause });
    this.name = 'KitAssertionError';
    this.code = code;
    this.keys = keys;
  }
}

/** A message that is safe to log: no Expected/Received text, no record values. */
export function safeMessage(e: unknown): string {
  if (e instanceof KitAssertionError) return e.message;
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    return typeof code === 'string' ? `${e.name} ${code}` : e.name;
  }
  return e === null ? 'null' : typeof e;
}
