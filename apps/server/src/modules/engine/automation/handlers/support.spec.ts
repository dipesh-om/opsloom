import { PlatformError } from '../../../../common/errors';
import { JobFailure } from '../../jobs/engine-job-runner';
import { failureOf, PERMANENT_CODES } from './support';

describe('[engine] failureOf', () => {
  test('a permanent code becomes a permanent JobFailure that leads with the code and carries the field errors', () => {
    const f = failureOf(new PlatformError('invalid_values', 'Some values are invalid', { errors: { qty: 'Expected number' } }));
    expect(f).toBeInstanceOf(JobFailure);
    expect((f as JobFailure).permanent).toBe(true);
    expect((f as JobFailure).message).toBe('invalid_values: Some values are invalid {"qty":"Expected number"}');
  });
  test('a retryable code stays retryable; 5xx and other errors pass through', () => {
    const c = failureOf(new PlatformError('version_conflict', 'moved'));
    expect((c as JobFailure).permanent).toBe(false);
    const internal = new PlatformError('internal', 'boom');
    expect(failureOf(internal)).toBe(internal);
    const plain = new Error('x');
    expect(failureOf(plain)).toBe(plain);
  });
  test('a webhook transform: function_error is permanent (and leads with the code), function_timeout retries', () => {
    const e = failureOf(new PlatformError('function_error', 'boom')) as JobFailure;
    expect(e.permanent).toBe(true);
    expect(e.message).toMatch(/^function_error: boom/);
    const t = failureOf(new PlatformError('function_timeout', 'slow')) as JobFailure;
    expect(t).toBeInstanceOf(JobFailure);
    expect(t.permanent).toBe(false);
    expect(t.message).toMatch(/^function_timeout: slow/);
  });
  test('a JobFailure is kept as is', () => {
    const jf = new JobFailure('x', { permanent: true });
    expect(failureOf(jf)).toBe(jf);
  });
});

describe('[engine] PERMANENT_CODES', () => {
  test('invalid_inputs (a connector snapshot that cannot be rendered) is permanent', () => {
    expect(PERMANENT_CODES.has('invalid_inputs')).toBe(true);
    expect((failureOf(new PlatformError('invalid_inputs', 'bad')) as JobFailure).permanent).toBe(true);
  });
});

describe('[engine] a switched-off connector (SP-CB-02)', () => {
  it('is permanent for a job even though conflict is retryable elsewhere', () => {
    const off = new PlatformError('conflict', 'This connector is turned off', { reason: 'connector_disabled' });
    expect(failureOf(off)).toMatchObject({ permanent: true });
    expect(failureOf(new PlatformError('conflict', 'other'))).toMatchObject({ permanent: false });
  });
});
