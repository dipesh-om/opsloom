import { policyRetry, policyRetryIn } from './retry-policy';

describe('[engine] retry policy', () => {
  afterEach(() => jest.restoreAllMocks());

  test('default policy defers to N: RetryLaterError(Retry-After ?? 0) without replaceBackoff', () => {
    expect(policyRetry(3, null, null)).toMatchObject({ delaySeconds: 0, replaceBackoff: false });
    expect(policyRetry(3, 120, null)).toMatchObject({ delaySeconds: 120, replaceBackoff: false });
  });

  test('exponential uses backoffSeconds with baseSeconds and replaces the backoff; capped at 3600', () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.9999);
    const e = policyRetry(20, null, { max: 3, backoff: 'exponential', baseSeconds: 10 });
    expect(e.delaySeconds).toBeLessThanOrEqual(3600);
    expect(e.delaySeconds).toBe(3599);
    expect(e.replaceBackoff).toBe(true);
    // base 10, failure 2: floor(0.9999 × 40) = 39; Retry-After wins when larger
    expect(policyRetry(2, null, { max: 3, backoff: 'exponential', baseSeconds: 10 }).delaySeconds).toBe(39);
    expect(policyRetry(2, 100, { max: 3, backoff: 'exponential', baseSeconds: 10 }).delaySeconds).toBe(100);
  });

  test('fixed uses baseSeconds; Retry-After wins when larger', () => {
    expect(policyRetry(4, null, { max: 3, backoff: 'fixed', baseSeconds: 5 })).toMatchObject({ delaySeconds: 5, replaceBackoff: true });
    expect(policyRetry(4, 120, { max: 3, backoff: 'fixed', baseSeconds: 5 }).delaySeconds).toBe(120);
  });

  test('the message becomes the error message', () => {
    expect(policyRetry(1, null, null, 'upstream 503').message).toBe('upstream 503');
  });

  test('Rev 7b F2: policyRetryIn mirrors policyRetry as FinishRetry', () => {
    expect(policyRetryIn(4, 120, { max: 3, backoff: 'fixed', baseSeconds: 5 })).toEqual({ retryInSeconds: 120 });
    expect(policyRetryIn(4, null, { max: 3, backoff: 'fixed', baseSeconds: 5 })).toEqual({ retryInSeconds: 5 });
    expect(policyRetryIn(4, null, null)).toEqual({ retryInSeconds: 0 });
    expect(policyRetryIn(4, 30, null)).toEqual({ retryInSeconds: 30 });
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(policyRetryIn(2, null, { max: 3, backoff: 'exponential', baseSeconds: 10 })).toEqual({ retryInSeconds: 20 });
  });
});
