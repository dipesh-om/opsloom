/**
 * Thrown by a queue handler to dead-letter the message immediately, whatever attempts remain (02 §3 Jobs): e.g. a
 * missing or disabled initiator, or the depth limit. The handler's `onDead` then runs.
 */
export class DeadJobError extends Error {
  constructor(message = 'dead_job') {
    super(message);
    this.name = 'DeadJobError';
  }
}
