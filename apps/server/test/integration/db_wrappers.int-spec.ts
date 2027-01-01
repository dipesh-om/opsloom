import { type Kysely, sql } from 'kysely';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { createTestApp, type TestApp } from '../support/app';
import { DB_KYSELY } from '../support/db';

const WS = 'acacacac-0000-0000-0000-000000000001';
const ALICE = '11111111-1111-1111-1111-111111111111';
const alice: Actor = { kind: 'user', userId: ALICE, roles: [], attributes: {} };
const ctx: TenantContext = { workspaceId: WS, actor: alice, requestId: 'req-1' };

interface Settings {
  cu: string;
  su: string;
  claims: string;
  origin: string;
  actor: string;
  run_id: string;
  request_id: string;
  invitation_id: string;
  idle: string;
  lock_timeout: string;
}

const readSettings = sql<Settings>`select current_user cu, session_user su,
  current_setting('request.jwt.claims', true) claims, current_setting('wb.origin', true) origin,
  current_setting('wb.actor', true) actor, current_setting('wb.run_id', true) run_id,
  current_setting('wb.request_id', true) request_id, current_setting('wb.invitation_id', true) invitation_id,
  current_setting('idle_in_transaction_session_timeout') idle, current_setting('lock_timeout') lock_timeout`;

describe('[platform] DbService wrappers', () => {
  let t: TestApp;
  let db: DbService;
  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
  });
  afterAll(() => t?.close());

  test('withTenant applies role, claims and wb.* settings transaction-locally', async () => {
    const s = (await db.withTenant(ctx, (tx) => readSettings.execute(tx), { origin: 'ui', runId: 'r-9' })).rows[0];
    expect(s).toMatchObject({ cu: 'wb_app', su: 'wb_service', origin: 'ui', actor: ALICE, run_id: 'r-9', request_id: 'req-1', invitation_id: '', idle: '10s' });
    expect(JSON.parse(s.claims)).toEqual({ sub: ALICE, role: 'authenticated' });
  });

  test('withWorker uses worker claims for the workspace', async () => {
    const s = (await db.withWorker(WS, 'req-2', (tx) => readSettings.execute(tx))).rows[0];
    expect(s.cu).toBe('wb_app');
    expect(JSON.parse(s.claims)).toEqual({ role: 'wb_worker', workspace_id: WS });
    expect(s.actor).toBe('');
  });

  test('withUser has no workspace in its claims', async () => {
    const s = (await db.withUser(alice, 'req-3', (tx) => readSettings.execute(tx))).rows[0];
    expect(JSON.parse(s.claims)).toEqual({ sub: ALICE, role: 'authenticated' });
  });

  test('withUser carries TxOptions.invitationId (K invitation accept)', async () => {
    const s = (await db.withUser(alice, 'req-5', (tx) => readSettings.execute(tx), { invitationId: 'inv-1' })).rows[0];
    expect(s.invitation_id).toBe('inv-1');
  });

  test('a user actor without userId is refused instead of getting worker claims', async () => {
    const anon: Actor = { kind: 'user', userId: null, roles: [], attributes: {} };
    await expect(db.withTenant({ ...ctx, actor: anon }, (tx) => readSettings.execute(tx))).rejects.toMatchObject({ code: 'internal' });
  });

  test('withDdl runs as wb_ddl with lock_timeout 3s', async () => {
    const s = (await db.withDdl(ctx, '0190a0a0-0000-7000-8000-000000000001', (tx) => readSettings.execute(tx))).rows[0];
    expect(s).toMatchObject({ cu: 'wb_ddl', idle: '10s', lock_timeout: '3s' });
  });

  test('nothing leaks into the next transaction on the pooled connection', async () => {
    await db.withTenant(ctx, (tx) => readSettings.execute(tx), { origin: 'ui', invitationId: 'inv' });
    // A bare transaction (raw test-only Kysely, no wrapper) sees the login role and no claims or wb.* values.
    const raw = t.app.get<Kysely<unknown>>(DB_KYSELY);
    for (let i = 0; i < 5; i++) {
      const s = (await raw.transaction().execute((tx) => readSettings.execute(tx))).rows[0];
      expect(s.cu).toBe('wb_service');
      expect(s.claims ?? '').toBe('');
      expect(s.origin ?? '').toBe('');
      expect(s.invitation_id ?? '').toBe('');
    }
  });

  test('a failing callback rolls the transaction back and rethrows', async () => {
    await expect(db.withWorker(WS, 'req-4', async (tx) => sql`select 1/0`.execute(tx))).rejects.toThrow(/division by zero/);
  });
});
