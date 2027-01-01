import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import type { Pool } from 'pg';
import { PlatformError } from '../../common/errors';
import { runWithRequestContext, type Actor } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { DdlPool, type PoolClientLike, type PoolLike } from '../../db/ddl-pool';
import { PlatformAuditDeniedInterceptor } from './platform-audit-denied.interceptor';
import { PLATFORM_AUDIT_DENIED_KEY } from './platform-route.decorator';

const user: Actor = { kind: 'user', userId: '17171717-1717-1717-1717-171717171717', roles: [], attributes: {} };

function build(action: string | undefined) {
  const log: { sql: string; params: readonly unknown[] }[] = [];
  const client: PoolClientLike = {
    async query(text: string, params: unknown[] = []) {
      log.push({ sql: text.trim(), params });
      return { rows: [], rowCount: 0, command: 'SELECT' };
    },
    release() {},
  };
  const pool: PoolLike = { connect: async () => client, end: async () => undefined };
  const db = new DbService(pool as unknown as Pool, new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool }));
  const reflector = new Reflector();
  jest.spyOn(reflector, 'get').mockImplementation((key) => (key === PLATFORM_AUDIT_DENIED_KEY ? action : undefined));
  const ctx = { getHandler: () => () => undefined } as unknown as ExecutionContext;
  const run = (err: unknown) =>
    runWithRequestContext({ requestId: 'r1', actor: user }, () =>
      lastValueFrom(new PlatformAuditDeniedInterceptor(reflector, db).intercept(ctx, { handle: () => throwError(() => err) } as CallHandler)),
    );
  const audits = () => log.filter((l) => /platform_audit\(/.test(l.sql));
  return { run, audits, log, intercept: (i: PlatformAuditDeniedInterceptor) => i };
}

const pgErr = (code: string, message: string) => Object.assign(new Error(message), { code, severity: 'ERROR' });

describe('[security] PlatformAuditDeniedInterceptor', () => {
  test.each([
    ['PlatformError missing_permission', new PlatformError('missing_permission')],
    ['PlatformError forbidden', new PlatformError('forbidden')],
    ['PlatformError mfa_required', new PlatformError('mfa_required')],
    ['42501 platform_forbidden from a SQL rank check', pgErr('42501', 'platform_forbidden')],
  ])('audits %s once and rethrows the original error', async (_n, err) => {
    const b = build('workspaces.suspend');
    await expect(b.run(err)).rejects.toBe(err);
    const a = b.audits();
    expect(a).toHaveLength(1);
    expect(a[0].params).toContain('denied.platform.workspaces.suspend');
  });

  test('a non-denial error (500, 404) is not audited', async () => {
    const b = build('workspaces.suspend');
    await expect(b.run(new PlatformError('not_found'))).rejects.toMatchObject({ code: 'not_found' });
    await expect(b.run(pgErr('23505', 'dup'))).rejects.toBeDefined();
    expect(b.audits()).toHaveLength(0);
  });

  test('a route without @PlatformAuditDenied passes errors through untouched', async () => {
    const b = build(undefined);
    await expect(b.run(new PlatformError('forbidden'))).rejects.toMatchObject({ code: 'forbidden' });
    expect(b.audits()).toHaveLength(0);
  });

  test('a failing audit write never changes the response', async () => {
    const b = build('x');
    const failing = new DbService({ connect: async () => { throw new Error('down'); }, end: async () => undefined } as unknown as Pool, new DdlPool({ DATABASE_URL_DDL: 'postgresql://u:p@127.0.0.1:5432/postgres' }, { pool: { connect: async () => { throw new Error('down'); }, end: async () => undefined } as PoolLike }));
    const reflector = new Reflector();
    jest.spyOn(reflector, 'get').mockReturnValue('x');
    const err = new PlatformError('missing_permission');
    await expect(
      runWithRequestContext({ requestId: 'r', actor: user }, () => lastValueFrom(new PlatformAuditDeniedInterceptor(reflector, failing).intercept({ getHandler: () => () => undefined } as unknown as ExecutionContext, { handle: () => throwError(() => err) }))),
    ).rejects.toBe(err);
    void b;
  });

  test('a success passes through', async () => {
    const reflector = new Reflector();
    jest.spyOn(reflector, 'get').mockReturnValue('x');
    const b = build('x');
    void b;
    await expect(lastValueFrom(new PlatformAuditDeniedInterceptor(reflector, {} as DbService).intercept({ getHandler: () => () => undefined } as unknown as ExecutionContext, { handle: () => of(1) }))).resolves.toBe(1);
  });
});
