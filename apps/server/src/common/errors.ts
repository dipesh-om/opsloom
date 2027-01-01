import { ERROR_CODES, type ErrorCode, type ErrorEnvelope } from '@wb/types';

/** 02-interfaces.md §4: the one error type services throw; `PlatformErrorFilter` renders it as an `ErrorEnvelope`. */
export class PlatformError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message?: string, details?: unknown) {
    super(message ?? code);
    this.name = 'PlatformError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }

  /** HTTP status from the catalog family (§6). */
  get status(): number {
    return ERROR_CODES[this.code].status;
  }

  toEnvelope(): ErrorEnvelope {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

export const isErrorCode = (v: unknown): v is ErrorCode => typeof v === 'string' && Object.hasOwn(ERROR_CODES, v);

/** The one 404 for a thing the caller cannot see or that does not exist (never says which). */
export const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');
