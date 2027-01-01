import type { SaveViewRequest, ViewDTO } from '@wb/types';
import { ROW_ACCESS } from '../../src/common/access/row-access.port';
import { AccessService } from '../../src/modules/access/access.service';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { RowsModule } from '../../src/modules/rows/rows.module';
import { ViewsModule } from '../../src/modules/tables/views/views.module';
import { ViewsService } from '../../src/modules/tables/views/views.service';
import { adminSql } from '../support/db';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { makeQueryFixture, type QueryFixture } from '../support/query-fixture';

// No FakeRowAccess here: ROW_ACCESS is K's AccessService (AccessModule), so a column hidden through
// column_access (K's real mechanism, as access_columns.int-spec.ts sets it) applies to saved views.

let t: TestApp;
let fx: QueryFixture;

beforeAll(async () => {
  t = await createTestApp();
  fx = await makeQueryFixture();
}, 60_000);

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const body = (over: Partial<SaveViewRequest>): SaveViewRequest => ({ name: 'V', scope: 'personal', filters: [], sort: null, search: null, columns: [], ...over });

describe('[query] saved views use the real AccessService', () => {
  test('ViewsService and QueryService receive the real AccessService, not a fallback', () => {
    const real = t.app.get(AccessService);
    // ROW_ACCESS is bound once, in AccessModule: every module that imports it resolves the same instance
    expect(t.app.select(ViewsModule).get(ROW_ACCESS, { strict: false })).toBe(real);
    expect(t.app.select(RowsModule).get(ROW_ACCESS, { strict: false })).toBe(real);
    // and the services actually hold it (private field read on purpose: the wiring is what is under test)
    expect((t.app.get(ViewsService) as unknown as { access: unknown }).access).toBe(real);
    expect((t.app.get(QueryService) as unknown as { access: unknown }).access).toBe(real);
    expect((t.app.get(QueryService) as unknown as { accessService: unknown }).accessService).toBe(real);
  });

  test("a column hidden through column_access is refused on save and stripped on read", async () => {
    const clause = { column: 'price', op: 'is_empty' as const };
    const saved = await as('carol').post(`/v1/tables/${fx.itemsId}/views`).send(body({ filters: [clause, { column: 'name', op: 'contains', value: 'a' }] }));
    expect(saved.status).toBe(201);
    await setColumnLevel(fx.ws, fx.itemsId, 'price', 'member', 'hidden');
    try {
      const refused = await as('carol').post(`/v1/tables/${fx.itemsId}/views`).send(body({ filters: [clause] }));
      expect([refused.status, refused.body.code]).toEqual([422, 'hidden_column']);
      const list = (await as('carol').get(`/v1/tables/${fx.itemsId}/views`)).body as ViewDTO[];
      expect(list.find((v) => v.id === saved.body.id)!.filters).toEqual([{ column: 'name', op: 'contains', value: 'a' }]);
      const owner = (await as('alice').post(`/v1/tables/${fx.itemsId}/views`).send(body({ filters: [clause] })));
      expect(owner.status).toBe(201);
    } finally {
      await adminSql(`delete from public.column_access where workspace_id = $1 and table_id = $2`, [fx.ws, fx.itemsId]);
    }
  });
});
