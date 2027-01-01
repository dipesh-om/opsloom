// CE-A3 A3.2b: reports and a masked column. A report that reads a column is refused for a viewer whose level on it is masked
// (as for hidden), and a designer whose level is masked cannot put it in a definition. Nothing of the column's values is served.
import { ErrorEnvelopeSchema, type ReportDefinition } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

describe('[security] [access] masked column and reports', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let fx: ReportFixture;
  let rep: string;
  const code = (r: { body: unknown }) => ErrorEnvelopeSchema.parse(r.body).code;

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { bob: 'member', carol: 'member' });
    await grantPermissionRole(fx.ws, 'bob', 'reports_mgr', ['manage_reports']);
    await grantPermissionRole(fx.ws, 'carol', 'viewer', []);
    rep = await fx.makeReport('masked_rep');
    await grantReport(fx.ws, rep, 'viewer', ['view', 'export']);
    await grantReport(fx.ws, rep, 'reports_mgr', ['view']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('premise: the viewer reads the report while nothing is masked', async () => {
    expect((await as('carol').get(`/v1/reports/${rep}/rows`)).status).toBe(200);
  });

  test('a viewer masked on a column the report reads is refused on rows and export, and sees no value', async () => {
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'masked');
    for (const path of [`/v1/reports/${rep}/rows`, `/v1/reports/${rep}/export`]) {
      const r = await as('carol').get(path);
      expect({ path, s: r.status, c: code(r) }).toEqual({ path, s: 422, c: 'hidden_column' });
      expect(JSON.stringify(r.body)).not.toMatch(/"H[1-5]"/);
    }
    expect((await as('alice').get(`/v1/reports/${rep}/rows`)).status).toBe(200); // owner bypass is unchanged
  });

  test('the Access tab explains the refusal for the masked role', async () => {
    const r = await as('alice').get(`/v1/reports/${rep}/access`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain('hidden_column:trips.hub');
  });

  test('a designer masked on the column cannot put it in a definition', async () => {
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'reports_mgr', 'masked'); // bob also holds member, still masked from the test above
    const d: ReportDefinition = { version: 1, source: { kind: 'table', table: 'trips' }, joins: [], filters: [], dimensions: [{ key: 'a', label: 'A', ref: 'hub' }], measures: [{ key: 'n', label: 'N', fn: 'count' }] };
    const r = await as('bob').post(`/v1/workspaces/${fx.ws}/reports`).send({ key: 'mask_new', name: 'm', definition: d });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body.details)).toContain('hidden_column');
    const f = await as('bob').post(`/v1/workspaces/${fx.ws}/reports`).send({ key: 'mask_new', name: 'm', definition: { ...d, dimensions: [], filters: [{ column: 'hub', op: 'contains', value: 'x' }] } });
    expect(JSON.stringify(f.body.details)).toContain('hidden_column');
  });

  test('lifting the mask restores the read', async () => {
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'read');
    expect((await as('carol').get(`/v1/reports/${rep}/rows`)).status).toBe(200);
  });
});
