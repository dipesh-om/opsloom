import { requestContextMiddleware, tryGetRequestContext } from './request-context';

function run(method: string) {
  let seen: ReturnType<typeof tryGetRequestContext>;
  const req = { method, headers: { 'x-trace-id': '0190cccc-0000-7000-8000-0000000000ff' } } as never;
  const res = { setHeader: () => undefined } as never;
  requestContextMiddleware(req, res, () => {
    seen = tryGetRequestContext();
  });
  return seen!;
}

describe('[platform] requestContextMiddleware trace', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('mints one trace for a %s', (m) => {
    const t = run(m).trace;
    expect(t?.traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(t?.causedBy).toBeNull();
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('mints none for a %s', (m) => {
    expect(run(m).trace).toBeUndefined();
  });

  it('ignores a caller-supplied x-trace-id', () => {
    expect(run('POST').trace?.traceId).not.toBe('0190cccc-0000-7000-8000-0000000000ff');
  });
});
