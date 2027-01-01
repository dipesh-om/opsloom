// CE-A3 A3.1c1: the fail-closed gates of the masked level. A calc override never lifts masking (directly or through
// another calc), break-glass caps calcs like a role, and an API key never reads a column some role sees masked.
import { RuleDetailDTOSchema } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import type { Actor } from '../../src/common/request-context';
import { actorCacheKey } from '../../src/common/access/actor-key';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';

const DIFF = {
  inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } },
  params: {},
  body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] },
  output: { type: 'number' },
  tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }],
};
const SAME = {
  inputs: { val: { type: 'number', required: true } },
  params: {},
  body: { var: 'val' },
  output: { type: 'number' },
  tests: [{ name: 's', input: { val: 3 }, expect: 3 }],
};

describe('[security] [access] masked level fails closed (calc override, break-glass, API keys)', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let db: DbService;
  let svc: AccessService;
  let ws: string;
  let n = 0;
  type T = Awaited<ReturnType<typeof makeTable>>;
  const col = (tbl: T, k: string) => tbl.columns.find((c) => c.key === k)!.id;
  const patch = (tbl: T, key: string, body: object) => as('alice').patch(`/v1/columns/${col(tbl, key)}`).send(body);

  const publish = async (key: string, body: object): Promise<void> => {
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: key, kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(body).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: '2020-01-01' }).then((r) => expect({ s: r.status, b: r.status === 201 ? null : r.body }).toEqual({ s: 201, b: null }));
  };

  /** price, cost, margin = price - cost, copy = margin; one row; override granted on margin and copy while nothing is masked. */
  const fresh = async (): Promise<T> => {
    const tbl = await makeTable(ws, 'alice', `mfc${++n}`, [colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'margin' }), colReq('number', { key: 'copy' })]);
    expect((await patch(tbl, 'margin', { calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
    expect((await patch(tbl, 'copy', { calc: { rule: 'same_val', pin: null, inputs: { val: { column: 'margin' } }, asOf: null } })).status).toBe(200);
    await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { price: 10, cost: 4 } }).expect(201);
    return tbl;
  };
  const seen = async (tbl: T): Promise<string[]> => {
    const r = await as('carol').get(`/v1/tables/${tbl.id}/rows`);
    expect(r.status).toBe(200);
    return Object.keys((r.body as { rows: { values: Record<string, unknown> }[] }).rows[0].values);
  };
  const resolve = async (tbl: T, actor: Actor) => (await db.withWorker(ws, 'r', (tx) => svc.effectiveAccessForActorsIn(tx, [actor], tbl.id)))[0];

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    svc = t.app.get(AccessService);
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await publish('diff_ab', DIFF);
    await publish('same_val', SAME);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('calc override', () => {
    test('an effective override stops lifting once an input is masked: the calc and what reads it stay hidden', async () => {
      const tbl = await fresh();
      expect((await patch(tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'masked');
      const keys = await seen(tbl);
      // the list renders the masked column as a mask string (A3.1b), never the stored number
      const r = await as('carol').get(`/v1/tables/${tbl.id}/rows`);
      expect((r.body as { rows: { values: Record<string, unknown> }[] }).rows[0].values.cost).toBe('••••••••••'); // a full mask: ten dots, nothing of the stored 4
      expect(keys).not.toContain('margin'); // price - cost would hand over cost
      expect(keys).not.toContain('copy');
    });

    test('an override on the outer calc does not lift it either (the walk follows every calc)', async () => {
      const tbl = await fresh();
      expect((await patch(tbl, 'copy', { calcHiddenOverride: true })).status).toBe(200);
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'masked');
      const keys = await seen(tbl);
      expect(keys).not.toContain('copy');
      expect(keys).not.toContain('margin');
    });

    test('with nothing masked the override still lifts (no regression)', async () => {
      const tbl = await fresh();
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'hidden');
      expect(await seen(tbl)).not.toContain('margin');
      expect((await patch(tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
      expect(await seen(tbl)).toContain('margin');
    });
  });

  describe('break-glass', () => {
    const bg = { grantId: 'g', expiresAt: '2099-01-01T00:00:00Z', includeHidden: false, includeHiddenState: 'none' as const };
    const breakGlass = (includeHidden = false): Actor => ({ kind: 'user', userId: null, roles: [], attributes: {}, breakGlass: { ...bg, includeHidden } });

    test('[security] a calc over a hidden or masked column is hidden for a break-glass reader', async () => {
      const tbl = await fresh();
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'hidden');
      const a = await resolve(tbl, breakGlass());
      expect(a.columns.cost).toBe('hidden');
      expect(a.columns.margin).toBe('hidden');
      expect(a.columns.copy).toBe('hidden');
      expect(a.columns.price).toBe('read');
      await adminSql(`delete from public.column_access where table_id = $1 and column_id = $2`, [tbl.id, col(tbl, 'cost')]);
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'masked');
      const m = await resolve(tbl, breakGlass());
      expect([m.columns.cost, m.columns.margin, m.columns.copy]).toEqual(['hidden', 'hidden', 'hidden']);
    });

    test('an approved includeHidden grant reads everything, calcs included', async () => {
      const tbl = await fresh();
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'hidden');
      const a = await resolve(tbl, breakGlass(true));
      expect([a.columns.cost, a.columns.margin, a.columns.copy]).toEqual(['read', 'read', 'read']);
    });
  });

  describe('API keys', () => {
    const system: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
    const key = (id: string): Actor => ({ ...system, apiKeyId: id });

    test('[security] a key never gets a column some role sees masked, nor a calc over it; the engine actor is unchanged', async () => {
      const tbl = await fresh();
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'masked');
      const k = await resolve(tbl, key('k1'));
      expect(k.columns.cost).toBe('hidden');
      expect(k.columns.margin).toBe('hidden');
      expect(k.columns.copy).toBe('hidden');
      expect(k.columns.price).toBe('edit');
      expect(k.actions.length).toBeGreaterThan(1);
      const s = await resolve(tbl, system);
      expect([s.columns.cost, s.columns.price]).toEqual(['edit', 'edit']);
    });

    test('a key and the engine actor never share an access cache entry', () => {
      const ctx = (actor: Actor) => ({ workspaceId: ws, actor, requestId: 'x' });
      expect(actorCacheKey(ctx(key('k1')))).not.toBe(actorCacheKey(ctx(system)));
      expect(actorCacheKey(ctx(key('k1')))).not.toBe(actorCacheKey(ctx(key('k2'))));
    });

    test('[security] a key with no masked column in the table keeps the full reach', async () => {
      const tbl = await fresh();
      const k = await resolve(tbl, key('k1'));
      expect([k.columns.cost, k.columns.margin]).toEqual(['edit', 'edit']);
    });
  });
});
