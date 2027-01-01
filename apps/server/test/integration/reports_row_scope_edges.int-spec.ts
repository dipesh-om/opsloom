import { ErrorEnvelopeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

// SP-CB-11 edges (design note R4, R9, L1): a scope on a joined table, small-group blanking for a scoped reader, and the
// total of a scoped read above the exact-count cap.
describe('[security] row-scoped report readers: edges', () => {
  let t: TestApp;
  let fx: ReportFixture;
  const code = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body).code;
  const hubIs = (h: string) => ({ '==': [{ var: 'row.hub' }, h] });
  const read = (id: string, q = '') => as('carol').get(`/v1/reports/${id}/rows${q}`);
  const body = (r: { body: unknown }) => r.body as { rows: Record<string, unknown>[]; total: number; totalIsEstimate: boolean; suppressed?: string[][] };
  const open = () => setGrant(fx.ws, fx.tripsId, 'member', ['view', 'create', 'edit', 'delete']);
  const scopeDims = (col: (k: string) => string, tableId: string, extra: Record<string, unknown> = {}) => ({
    version: 1,
    source: { kind: 'table', tableId },
    joins: [],
    filters: [],
    dimensions: [{ key: 'hub', label: 'Hub', ref: col('hub'), scope: true }],
    measures: [{ key: 'total', label: 'Total', fn: 'sum', ref: col('km') }],
    ...extra,
  });

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { carol: 'member' });
    await grantPermissionRole(fx.ws, 'carol', 'viewer', ['export_data']);
  });
  afterEach(open);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('R4 a scope on a table the report only joins is refused, naming it; a scope on the source alone is covered', async () => {
    const drivers = await makeTable(fx.ws, 'alice', 'drivers', [colReq('text', { key: 'name' })]);
    const rep = await fx.makeReport('joined_rep', {
      definition: (col, tableId) =>
        scopeDims(col, tableId, { joins: [{ as: 'd', from: 'source', linkColumnId: col('hub'), tableId: drivers.id }], measures: [{ key: 'n', label: 'N', fn: 'count' }] }),
    });
    await grantReport(fx.ws, rep, 'viewer', ['view']);
    await setGrant(fx.ws, drivers.id, 'member', ['view'], { view: { '==': [{ var: 'row.name' }, 'x'] } });
    try {
      const r = await read(rep);
      expect([r.status, code(r)]).toEqual([403, 'report_scope_unsupported']);
      expect((r.body as { details: { missing: string[] } }).details.missing).toEqual(['drivers.*']);
      await setGrant(fx.ws, drivers.id, 'member', ['view']);
      await setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: hubIs('H1') });
      expect((await read(rep)).status).toBe(200); // only the source is scoped: covered
    } finally {
      await setGrant(fx.ws, drivers.id, 'member', ['view', 'create', 'edit', 'delete']);
    }
  });

  test('R9 small-group blanking is unchanged for a scoped reader: the scoped group is blanked or not as for anyone', async () => {
    await setColumnLevel(fx.ws, fx.tripsId, 'km', 'member', 'hidden');
    const built = `select 'H1'::text as hub, 100::numeric as total, 9::bigint as __n, 9::bigint as __ns, false as __blank, 5::integer as __kb, 'total'::text as __km
      union all select 'H2', 7, 1, 1, true, 5, 'total'`;
    const rep = await fx.makeReport('kmin_scoped', { select: built, unique: 'hub', definition: (col, tableId) => scopeDims(col, tableId) });
    await grantReport(fx.ws, rep, 'viewer', ['view', 'export']);
    expect((await as('alice').put(`/v1/reports/${rep}/access`).send({ grants: [{ roleKey: 'viewer', actions: ['view', 'export'] }], overrides: [{ measureKey: 'total', roleKey: 'viewer', kMin: 5 }] })).status).toBe(200);
    try {
      await setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: hubIs('H1') });
      const big = body(await read(rep));
      expect(big.rows).toEqual([{ hub: 'H1', total: 100 }]);
      await setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: hubIs('H2') });
      const small = body(await read(rep));
      expect(small.rows).toEqual([{ hub: 'H2', total: null }]);
      expect(small.suppressed).toEqual([['total']]);
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'km', 'member', 'edit');
    }
  });

  test('L1 above the exact-count cap a scoped reader is told only "more than the cap", never the size of the whole view', async () => {
    const built = `select 'H1'::text as hub, 'A'::text as grade, 1::bigint as n, g as i from generate_series(1, 100010) g
      union all select 'H2'::text, 'A'::text, 1::bigint, 200000 + g from generate_series(1, 5000) g`;
    const rep = await fx.makeReport('big_rep', { select: built, unique: 'i', definition: (col, tableId) => scopeDims(col, tableId, { measures: [{ key: 'n', label: 'N', fn: 'count' }] }) });
    await grantReport(fx.ws, rep, 'viewer', ['view']);
    await adminSql(`analyze "${fx.schema}"."r_big_rep"`);
    const whole = body(await as('alice').get(`/v1/reports/${rep}/rows?limit=1`));
    expect(whole.total).toBeGreaterThan(105000);
    await setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: hubIs('H1') });
    const mine = body(await read(rep, '?limit=1'));
    expect([mine.total, mine.totalIsEstimate]).toEqual([100001, true]);
  });
});
