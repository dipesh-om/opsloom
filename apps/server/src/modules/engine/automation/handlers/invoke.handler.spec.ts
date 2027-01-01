import { ERROR_CODES } from '@wb/types';
import { PlatformError } from '../../../../common/errors';
import { JobFailure } from '../../jobs/engine-job-runner';
import { asJobFailure, PERMANENT_CODES, parentDepth, refusalSource } from './invoke.handler';

// Task 8 review (S1, B1): the retry classification of a failed start/signal, and the chain-depth floor. Pure.

const code = (c: keyof typeof ERROR_CODES) => new PlatformError(c, `msg ${c}`);

describe('[engine] asJobFailure', () => {
  test.each(['validation_failed', 'invalid_values', 'invalid_form', 'type_mismatch', 'cannot_start', 'not_found', 'run_exists', 'forbidden', 'row_scope', 'state_locked', 'invalid_config', 'transition_role', 'transition_condition', 'checks_failed'] as const)(
    '%s kills the job',
    (c) => {
      const f = asJobFailure(code(c));
      expect(f).toBeInstanceOf(JobFailure);
      expect((f as JobFailure).permanent).toBe(true);
    },
  );

  test.each([
    'conflict', 'row_changed', 'run_not_running', 'schema_changed', 'version_conflict', 'rate_limited', 'quota_exceeded', 'statement_timeout', 'function_timeout',
    'idempotency_in_progress', 'idempotency_mismatch', 'table_archived',
  ] as const)('%s retries (bounded by max_attempts)', (c) => {
    const f = asJobFailure(code(c));
    expect(f).toBeInstanceOf(JobFailure);
    expect((f as JobFailure).permanent).toBe(false);
  });

  test('a 5xx PlatformError and any other error go to the runner unchanged; a JobFailure is kept', () => {
    const internal = code('internal');
    expect(asJobFailure(internal)).toBe(internal);
    const plain = new Error('boom');
    expect(asJobFailure(plain)).toBe(plain);
    const jf = new JobFailure('x', { permanent: true });
    expect(asJobFailure(jf)).toBe(jf);
  });

  test('every permanent code is a real catalog code', () => {
    for (const c of PERMANENT_CODES) expect(Object.keys(ERROR_CODES)).toContain(c);
  });
});

describe('[engine] parentDepth (B1)', () => {
  test('a pure start chain is unchanged: the event is one deeper than its run', () => {
    expect(parentDepth(2, 3)).toBe(2);
    expect(parentDepth(0, 1)).toBe(0);
  });
  test('after a signal the chain floor wins over the parent run\'s own (small) depth', () => {
    expect(parentDepth(0, 5)).toBe(4);
    expect(parentDepth(1, 4)).toBe(3);
  });
  test('no parent run (schedule tick): max(0, job.depth - 1)', () => {
    expect(parentDepth(null, 0)).toBe(0);
    expect(parentDepth(null, 1)).toBe(0);
    expect(parentDepth(null, 4)).toBe(3);
  });
});

describe('[engine] refusalSource', () => {
  test.each([
    ['row_created', 'row'],
    ['row_updated', 'row'],
    ['inflow_event', 'inflow'],
    ['schedule', 'timer'],
    ['event', 'emitter'],
    ['webhook', 'webhook'],
    ['manual', 'webhook'],
  ] as const)('%s is source %s', (kind, source) => {
    expect(refusalSource(kind)).toBe(source);
  });
});
