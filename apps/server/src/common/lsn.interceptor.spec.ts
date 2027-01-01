import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { LsnInterceptor } from './lsn.interceptor';
import { runWithRequestContext, type RequestContext } from './request-context';

// Track N review: the interceptor tells the client which workspace a response belongs to (`x-wb-workspace`), so
// read-your-writes also works on the entity routes (`/v1/tables/T/...`) that carry no workspace id in the path.

function run(rc: Partial<RequestContext>, opts: { method?: string; headersSent?: boolean } = {}) {
  const headers: Record<string, string> = {};
  const res = { headersSent: opts.headersSent ?? false, setHeader: (k: string, v: string) => (headers[k] = v) };
  const req = { method: opts.method ?? 'POST', headers: {} };
  const ctx = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
  const next: CallHandler = { handle: () => of('ok') };
  return runWithRequestContext({ requestId: 'r', actor: null, ...rc }, async () => {
    await lastValueFrom(new LsnInterceptor().intercept(ctx, next));
    return headers;
  });
}

describe('[platform] LsnInterceptor x-wb-workspace', () => {
  test('sets x-wb-workspace (and x-wb-lsn) from the tenant-resolved request context', async () => {
    const h = await run({ workspaceId: '0190a1b2-0000-7000-8000-000000000001', lastCommitLsn: '0/16B3748' });
    expect(h['x-wb-workspace']).toBe('0190a1b2-0000-7000-8000-000000000001');
    expect(h['x-wb-lsn']).toBe('0/16B3748');
  });

  test('sets x-wb-workspace on a read too (no write, no lsn)', async () => {
    const h = await run({ workspaceId: 'W' }, { method: 'GET' });
    expect(h['x-wb-workspace']).toBe('W');
    expect(h['x-wb-lsn']).toBeUndefined();
  });

  test('does not set it when the request was not tenant-resolved', async () => {
    const h = await run({ lastCommitLsn: '0/1' });
    expect(h['x-wb-workspace']).toBeUndefined();
    expect(h['x-wb-lsn']).toBe('0/1');
  });

  test('does not set anything once headers were sent', async () => {
    const h = await run({ workspaceId: 'W', lastCommitLsn: '0/1' }, { headersSent: true });
    expect(h).toEqual({});
  });
});

describe('[platform] LsnInterceptor min-lsn on the read POSTs', () => {
  const minLsnOf = async (method: string, path: string) => {
    const rc: RequestContext = { requestId: 'r', actor: null };
    const req = { method, path, headers: { 'x-wb-min-lsn': '0/16B3748' } };
    const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ headersSent: true, setHeader: () => undefined }) }) } as unknown as ExecutionContext;
    await runWithRequestContext(rc, () => lastValueFrom(new LsnInterceptor().intercept(ctx, { handle: () => of('ok') })));
    return rc.minLsn;
  };
  const T = '/v1/tables/11111111-1111-4111-8111-111111111111';
  test('rows, facets, group-counts and export `…/query` POSTs keep read-your-writes like their GET', async () => {
    for (const p of [`${T}/rows/query`, `${T}/export/query`, `${T}/facets/C1/query`, `${T}/group-counts/C1/query`]) expect(await minLsnOf('POST', p)).toBe('0/16B3748');
    expect(await minLsnOf('GET', `${T}/rows`)).toBe('0/16B3748');
  });
  test('any other POST ignores the header', async () => {
    for (const p of [`${T}/rows`, `${T}/rows/query/x`, `${T}/views`]) expect(await minLsnOf('POST', p)).toBeUndefined();
  });
});
