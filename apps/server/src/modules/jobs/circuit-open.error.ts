import { RetryLaterError } from './retry-later.error';

/**
 * Thrown for a service-identity call on an open circuit breaker (02 §3 Jobs, Rev 7 H7; defined in N so the runner
 * does not depend on O). The runner retries after `retryAfterSeconds` — the breaker's remaining open window, still
 * max'd with the backoff — without consuming an attempt, and records `last_error = 'circuit_open: <operationKey>'`.
 */
export class CircuitOpenError extends RetryLaterError {
  readonly code = 'circuit_open' as const;
  readonly operationKey: string;

  constructor(retryAfterSeconds: number, operationKey: string) {
    super(retryAfterSeconds, `circuit_open: ${operationKey}`, { countsAsAttempt: false });
    this.name = 'CircuitOpenError';
    this.operationKey = operationKey;
  }
}
