// CE-A3 A3.1a: the `masked` level in stored column_access, resolved to `hidden` in EffectiveAccess.columns plus a
// separate maskedColumns map; every actor kind that is not a plain role holder stays closed.
import { adminSql } from '../support/db';
import { DbService } from '../../src/db/db.service';
import type { Actor } from '../../src/common/request-context';
import { AccessService } from '../../src/modules/access/access.service';
import { makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

describe('[security] [access] masked column level (resolver)', () => {
  let t: TestApp;
  let db: DbService;
  let svc: AccessService;
  let ws: string;
  let tableId: string;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    svc = t.app.get(AccessService);
    ws = (await makeWorkspace('alice', { carol: 'member', dave: 'member' })).id;
    const orders = await makeAccessTable(ws, 'orders', { phone: 'phone', note: 'text', when: 'date' });
    tableId = orders.table.id;
    await db.withWorker(ws, 'seed-defaults', (tx) =>
      svc.seedModuleDefaults(tx, { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' }, orders.table.moduleId),
    );
    await grantPermissionRole(ws, 'dave', 'reader', []);
    await setGrant(ws, tableId, 'reader', ['view']);
    await setColumnLevel(ws, tableId, 'phone', 'member', 'masked');
    await setColumnLevel(ws, tableId, 'phone', 'reader', 'read');
    await adminSql(`update public.data_columns set mask = '{"kind":"last","n":4}'::jsonb where table_id = $1 and key = 'phone'`, [tableId]);
  }, 30_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const user = (roles: string[], extra: Partial<Actor> = {}): Actor => ({ kind: 'user', userId: null, roles, attributes: {}, ...extra });
  const resolve = async (actor: Actor) => (await db.withWorker(ws, 'r', (tx) => svc.effectiveAccessForActorsIn(tx, [actor], tableId)))[0];

  test('a masking role reads the column hidden and gets the stored format; other columns are unchanged', async () => {
    const a = await resolve(user(['member']));
    expect(a.columns.phone).toBe('hidden');
    expect(a.columns.note).toBe('read');
    expect(a.maskedColumns).toEqual({ phone: { kind: 'last', n: 4 } });
  });

  test('highest level wins: a member who also holds a reading role reads the value and sees no mask', async () => {
    const a = await resolve(user(['member', 'reader']));
    expect(a.columns.phone).toBe('read');
    expect(a.maskedColumns).toBeUndefined();
  });

  test('a break-glass reader never gets the raw value (masked counts as hidden until masks render there)', async () => {
    const bg = { grantId: 'g', expiresAt: new Date(Date.now() + 60_000).toISOString(), includeHidden: false, includeHiddenState: 'none' as const };
    expect((await resolve(user([], { breakGlass: bg }))).columns.phone).toBe('hidden');
  });

  test('my-access reports the mask to the subject', async () => {
    const r = await as('carol').get(`/v1/tables/${tableId}/my-access`);
    expect(r.status).toBe(200);
    expect(r.body.columns.phone).toBe('hidden');
    expect(r.body.maskedColumns).toEqual({ phone: { kind: 'last', n: 4 } });
  });

  test('explain says masked, not "hidden for every role"', async () => {
    const r = await as('alice').post(`/v1/tables/${tableId}/explain`).send({ as: { userId: SEED.users.carol } });
    expect(r.status).toBe(200);
    const reasons = (r.body.reasons ?? []) as { key: string; because: string }[];
    expect(reasons.find((x) => x.key === 'phone')?.because).toMatch(/^masked via role member/);
  });

  test('the database refuses a level it does not know, and a malformed mask', async () => {
    await expect(setColumnLevel(ws, tableId, 'note', 'member', 'redacted' as never)).rejects.toThrow();
    await expect(adminSql(`update public.data_columns set mask = '{"kind":"regex"}'::jsonb where table_id = $1 and key = 'note'`, [tableId])).rejects.toThrow();
  });

  test('the database refuses a mask that would reveal more than the schema allows', async () => {
    const set = (m: string) => adminSql(`update public.data_columns set mask = '${m}'::jsonb where table_id = $1 and key = 'note'`, [tableId]);
    try {
      for (const bad of ['{"kind":"last","n":99}', '{"kind":"last","n":0}', '{"kind":"last","n":null}', '{"kind":"last","n":"4"}', '{"kind":"last","n":4,"x":1}', '{"kind":"first_last","a":3,"b":3}', '{"kind":"first_last","a":0,"b":0}', '{"kind":"first_last","a":2}', '{"kind":"first_last","a":"1","b":"2"}', '{"kind":"first_last","a":null,"b":2}', '{"kind":"full","n":1}', '{"kind":"email","a":1}', '[]'])
        await expect(set(bad)).rejects.toThrow();
      for (const ok of ['{"kind":"full"}', '{"kind":"email"}', '{"kind":"last"}', '{"kind":"last","n":4}', '{"kind":"first_last","a":1,"b":2}', '{"kind":"first_last","a":0,"b":4}']) await expect(set(ok)).resolves.toBeDefined();
    } finally {
      await adminSql(`update public.data_columns set mask = null where table_id = $1 and key = 'note'`, [tableId]);
    }
  });
});
