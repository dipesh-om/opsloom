import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type QueryResult, type Transaction } from 'kysely';
import { runWithRequestContext, type RequestContext, type TenantContext } from '../../../common/request-context';
import { assertConfigWritable } from '../../../db/config-lock-check';
import type { DB } from '../../../db/schema.generated';
import { WorkspacesService } from '../../workspace/workspaces.service';
import { ConfigLockService } from './config-lock.service';

// Branches the database cannot reach (its check constraint admits only open and locked): a fake driver answers by the text of the statement.
type Answer = (sqlText: string) => Record<string, unknown>[];
const fakeDb = (answer: Answer): Kysely<DB> => {
  const conn: DatabaseConnection = {
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => ({ rows: answer(q.sql) as R[] }),
    streamQuery: () => {
      throw new Error('no streaming');
    },
  };
  class Driver extends DummyDriver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return conn;
    }
  }
  return new Kysely<DB>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } });
};
const inTx = <T>(db: Kysely<DB>, fn: (tx: Transaction<DB>) => Promise<T>): Promise<T> => db.transaction().execute(fn);
const stored = (mode: string | undefined, extra: Record<string, unknown> = {}): Answer => (s) => {
  if (s.includes('workspace_members') && s.includes('"role"') && !s.includes('private.membership_status')) return [{ role: 'owner' }];
  if (s.includes('private.membership_status')) return [{ status: 'active', role: 'owner', role_keys: [], attributes: {}, ws_status: 'active' }];
  if (s.includes('config_mode')) return mode === undefined ? [] : [{ mode, open: false, until: null, ...extra }];
  return [];
};
const actor = { kind: 'user' as const, userId: 'u1', roles: [], attributes: {} };
const ctx = { requestId: 'r', actor, workspaceId: '00000000-0000-4000-8000-000000000001' } as unknown as TenantContext;
const withAal = (aal: string, fn: () => Promise<unknown>) => runWithRequestContext({ requestId: 'r', actor, workspaceId: ctx.workspaceId, jwt: { aal } } as unknown as RequestContext, fn);
const dbOf = (k: Kysely<DB>) => ({ withTenant: (_c: unknown, fn: (tx: Transaction<DB>) => Promise<unknown>) => inTx(k, fn) }) as never;

describe('[security] config lock fails closed', () => {
  test.each([
    ['no workspace row', undefined],
    ['an unknown mode', 'sealed'],
  ])('assertConfigWritable refuses on %s', async (_n, mode) => {
    const db = fakeDb(stored(mode));
    await expect(inTx(db, (tx) => assertConfigWritable(tx, 'w', async () => (mode === undefined ? undefined : { mode, open: true })))).rejects.toMatchObject({ details: { reason: 'config_locked' } });
  });

  test('assertConfigWritable passes an open workspace and a locked one inside its window, refuses a locked one outside it', async () => {
    const db = fakeDb(stored('open'));
    await expect(inTx(db, (tx) => assertConfigWritable(tx, 'w', async () => ({ mode: 'open', open: false })))).resolves.toBeUndefined();
    await expect(inTx(db, (tx) => assertConfigWritable(tx, 'w', async () => ({ mode: 'locked', open: true })))).resolves.toBeUndefined();
    await expect(inTx(db, (tx) => assertConfigWritable(tx, 'w', async () => ({ mode: 'locked', open: false })))).rejects.toMatchObject({ details: { reason: 'config_locked' } });
  });

  test.each([
    ['no row', undefined],
    ['an unknown mode', 'sealed'],
  ])('ConfigLockService.state errors on %s, never reports open', async (_n, mode) => {
    const svc = new ConfigLockService(dbOf(fakeDb(stored(mode))), { PLATFORM_REQUIRE_AAL2: false });
    await expect(svc.state(ctx)).rejects.toMatchObject({ code: 'internal' });
  });

  test.each([
    ['no row', undefined],
    ['an unknown mode', 'sealed'],
  ])('the banner state of /me errors on %s, never reports open', async (_n, mode) => {
    const svc = new WorkspacesService(dbOf(fakeDb(stored(mode))), {} as never, { permissionsIn: async () => [] } as never, {} as never, {} as never, {} as never, {} as never);
    await expect(svc.me(ctx)).rejects.toMatchObject({ code: 'internal' });
  });

  describe('PLATFORM_REQUIRE_AAL2', () => {
    const svc = (aal2: boolean, mode = 'locked') => new ConfigLockService(dbOf(fakeDb(stored(mode))), { PLATFORM_REQUIRE_AAL2: aal2 });
    test('unlock without a second factor is mfa_required', async () => {
      await expect(withAal('aal1', () => svc(true).unlock(ctx, { minutes: 5, reason: 'fictional fix' }))).rejects.toMatchObject({ code: 'mfa_required' });
    });
    test('opening a locked workspace without a second factor is mfa_required, locking is not held to it', async () => {
      await expect(withAal('aal1', () => svc(true).setMode(ctx, { mode: 'open', reason: 'fictional end of freeze' }))).rejects.toMatchObject({ code: 'mfa_required' });
      await expect(withAal('aal1', () => svc(true, 'open').setMode(ctx, { mode: 'locked' }))).resolves.toBeDefined();
    });
    test('with the policy off, or aal2, the MFA check does not refuse', async () => {
      await expect(withAal('aal1', () => svc(false).unlock(ctx, { minutes: 5, reason: 'fictional fix' }))).rejects.not.toMatchObject({ code: 'mfa_required' });
      await expect(withAal('aal2', () => svc(true).unlock(ctx, { minutes: 5, reason: 'fictional fix' }))).rejects.not.toMatchObject({ code: 'mfa_required' });
    });
  });
});
