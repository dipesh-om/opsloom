import { afterCallRetries, assertJobBinding, assertRowRef, decideFinish, parseResponseBody, retryAfterOf, setContextPath, writeBackValue } from './connector.handler';
import { parseOnFailure } from './on-failure';
import { JobFailure } from '../../jobs/engine-job-runner';

describe('[engine] writeBackValue', () => {
  test('reads dotted paths of the {status, body} source, with or without $.', () => {
    const src = { status: 201, body: { erp_id: 'ERP-1', nested: { a: [1, 2] } } };
    expect(writeBackValue(src, 'body.erp_id')).toBe('ERP-1');
    expect(writeBackValue(src, '$.status')).toBe(201);
    expect(writeBackValue(src, 'body.missing')).toBeUndefined();
  });
});

describe('[engine] setContextPath', () => {
  test('sets a nested value without mutating the input', () => {
    const ctx = { a: { b: 1 }, keep: true };
    const out = setContextPath(ctx, 'a.c.d', 5);
    expect(out).toEqual({ a: { b: 1, c: { d: 5 } }, keep: true });
    expect(ctx).toEqual({ a: { b: 1 }, keep: true });
  });
  test('refuses prototype-polluting segments and empty paths', () => {
    expect(() => setContextPath({}, '__proto__.x', 1)).toThrow();
    expect(() => setContextPath({}, 'a.constructor', 1)).toThrow();
    expect(() => setContextPath({}, '', 1)).toThrow();
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('[engine] parseOnFailure', () => {
  test('reads notify and fireTransition defensively', () => {
    expect(parseOnFailure({ notify: ['ops', 3, ''], fireTransition: 'erp_failed' })).toEqual({ notify: ['ops'], fireTransition: 'erp_failed' });
    expect(parseOnFailure({ notify: [] })).toBeNull();
    expect(parseOnFailure(null)).toBeNull();
    expect(parseOnFailure('x')).toBeNull();
  });
});

describe('[engine] assertJobBinding', () => {
  const ok = { versionId: 'v1', target: 'connector', enabled: true };
  const code = (fn: () => void): unknown => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    return undefined;
  };
  test('the enabled connector emitter of the run\'s version, for the job\'s own run, passes', () => {
    expect(() => assertJobBinding(ok, 'v1', 'r1', 'r1')).not.toThrow();
  });
  test('an emitter of another version, or none, is a permanent invalid_config', () => {
    for (const e of [code(() => assertJobBinding(ok, 'v2', 'r1', 'r1')), code(() => assertJobBinding(undefined, 'v1', 'r1', 'r1')), code(() => assertJobBinding(ok, null, 'r1', 'r1'))]) {
      expect(e).toMatchObject({ permanent: true });
      expect(String((e as Error).message)).toMatch(/^invalid_config: .*version/);
    }
  });
  test('a non-connector emitter is refused', () => {
    const e = code(() => assertJobBinding({ ...ok, target: 'webhook' }, 'v1', 'r1', 'r1'));
    expect(e).toMatchObject({ permanent: true });
    expect(String((e as Error).message)).toMatch(/^invalid_config: .*not 'connector'/);
  });
  test('a disabled emitter is refused', () => {
    const e = code(() => assertJobBinding({ ...ok, enabled: false }, 'v1', 'r1', 'r1'));
    expect(e).toMatchObject({ permanent: true });
    expect(String((e as Error).message)).toMatch(/^invalid_config: .*disabled/);
  });
  test('a payload run that is not the job\'s run is a permanent bad_request', () => {
    for (const jobRun of ['r2', null]) {
      const e = code(() => assertJobBinding(ok, 'v1', 'r1', jobRun));
      expect(e).toMatchObject({ permanent: true });
      expect(String((e as Error).message)).toMatch(/^bad_request: /);
    }
  });
});

describe('[engine] assertRowRef', () => {
  const ref = { tableId: 't1', rowId: 'w1' };
  test('the run\'s own row passes', () => {
    expect(() => assertRowRef(ref, { tableId: 't1', rowId: 'w1' })).not.toThrow();
  });
  test('another row or table, an unbound run, or a missing run is refused permanently', () => {
    for (const run of [{ tableId: 't1', rowId: 'w2' }, { tableId: 't2', rowId: 'w1' }, { tableId: null, rowId: null }, null]) {
      expect(() => assertRowRef(ref, run)).toThrow(expect.objectContaining({ permanent: true }));
    }
    expect(() => assertRowRef(ref, { tableId: 't1', rowId: 'w2' })).toThrow(/^bad_request: /);
  });
});

describe('[engine] decideFinish (Rev 7b F2: what finishCall returned decides, nothing is thrown for an upstream failure)', () => {
  const base = { call_id: 'c1', output: null, error: null, ok: true, status: 200 };
  test('a FinishRetry is a retry', () => {
    expect(decideFinish({ retryInSeconds: 30 })).toBe('retry');
  });
  test('ok is ok, whatever the class field says', () => {
    expect(decideFinish({ ...base })).toBe('ok');
  });
  test('a failed result follows its responseClass: retryable retries, unknown reconciles, permanent is permanent', () => {
    expect(decideFinish({ ...base, ok: false, status: 503, responseClass: 'retryable' })).toBe('retry');
    expect(decideFinish({ ...base, ok: false, status: null, responseClass: 'unknown' })).toBe('reconcile');
    expect(decideFinish({ ...base, ok: false, status: 400, responseClass: 'permanent' })).toBe('permanent');
  });
  test('a failed result without a class falls back to the status: none, 408, 425, 429 and 5xx retry; other statuses are permanent', () => {
    expect(decideFinish({ ...base, ok: false, status: null })).toBe('retry');
    for (const status of [408, 425, 429, 500, 503]) expect(decideFinish({ ...base, ok: false, status })).toBe('retry');
    for (const status of [400, 401, 404, 422]) expect(decideFinish({ ...base, ok: false, status })).toBe('permanent');
  });
  test('without a class a NON-idempotent call is never blindly re-sent: no status or a retryable one reconciles, others stay permanent', () => {
    expect(decideFinish({ ...base, ok: false, status: null }, false)).toBe('reconcile');
    for (const status of [408, 429, 500, 503]) expect(decideFinish({ ...base, ok: false, status }, false)).toBe('reconcile');
    expect(decideFinish({ ...base, ok: false, status: 404 }, false)).toBe('permanent');
    expect(decideFinish({ ...base, ok: false, status: 503, responseClass: 'retryable' }, false)).toBe('retry');
  });
});

describe('[engine] retryAfterOf', () => {
  test('a response carries it in the Retry-After header (delta seconds), an error in retryAfterSeconds', () => {
    expect(retryAfterOf({ kind: 'response', result: { status: 429, headers: { 'retry-after': '120' }, text: '', url: 'http://x/' }, durationMs: 1, retryAfterSeconds: null })).toBe(120);
    expect(retryAfterOf({ kind: 'response', result: { status: 503, headers: {}, text: '', url: 'http://x/' }, durationMs: 1, retryAfterSeconds: null })).toBeNull();
    expect(retryAfterOf({ kind: 'error', error: 'refused', blocked: false, retryAfterSeconds: 7, durationMs: 1, sent: false })).toBe(7);
    expect(retryAfterOf({ kind: 'error', error: 'refused', blocked: false, retryAfterSeconds: null, durationMs: 1, sent: false })).toBeNull();
  });
});

describe('[engine] parseResponseBody', () => {
  test('JSON text is parsed, anything else stays text', () => {
    expect(parseResponseBody('{"a":1}')).toEqual({ a: 1 });
    expect(parseResponseBody('nope')).toBe('nope');
    expect(parseResponseBody('')).toBeNull();
  });
});

describe('[engine] afterCallRetries (a write-back failure after upstream success)', () => {
  test('a transient failure retries only an idempotent call; a non-idempotent one is never re-sent', () => {
    const transient = new JobFailure('row changed');
    expect(afterCallRetries(transient, true)).toBe(true);
    expect(afterCallRetries(transient, false)).toBe(false);
    expect(afterCallRetries(new JobFailure('x', { permanent: true }), true)).toBe(false);
  });
});
