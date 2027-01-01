import {
  ChangeColumnTypeResultSchema,
  ColumnDTOSchema,
  ConstraintChangeResultSchema,
  ErrorEnvelopeSchema,
  ModuleDTOSchema,
  TableDTOSchema,
} from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeModule, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[tables] module contracts', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST, GET, PATCH, reorder and DELETE of modules match ModuleDTO / 204', async () => {
    const created = await as('alice').post(`/v1/workspaces/${ws}/modules`).send({ key: 'contracts', name: 'Contracts', icon: 'box' });
    expect(created.status).toBe(201);
    const m = ModuleDTOSchema.parse(created.body);

    const list = await as('carol').get(`/v1/workspaces/${ws}/modules`);
    expect(list.status).toBe(200);
    expect(z.array(ModuleDTOSchema).parse(list.body).map((x) => x.id)).toEqual([m.id]);

    const patched = await as('alice').patch(`/v1/modules/${m.id}`).send({ description: 'All contracts' });
    expect(patched.status).toBe(200);
    expect(ModuleDTOSchema.parse(patched.body).description).toBe('All contracts');

    const reordered = await as('alice').post(`/v1/workspaces/${ws}/modules/reorder`).send({ ids: [m.id] });
    expect(reordered.status).toBe(204);
    expect(reordered.text).toBe('');

    const deleted = await as('alice').delete(`/v1/modules/${m.id}`);
    expect(deleted.status).toBe(204);
    expect(deleted.text).toBe('');
  });

  test('module errors match ErrorEnvelope', async () => {
    for (const r of [
      await as('alice').post(`/v1/workspaces/${ws}/modules`).send({ key: 'Bad Key', name: 'x' }),
      await as('carol').post(`/v1/workspaces/${ws}/modules`).send({ key: 'x', name: 'x' }),
      await as('alice').post(`/v1/workspaces/${ws}/modules/reorder`).send({ ids: ['nope'] }),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });
});

describe('[tables] table contracts', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST, GET, PATCH and archive of tables match TableDTO', async () => {
    const m = await makeModule(ws, 'alice', 'contract_tables');
    const created = await as('alice').post(`/v1/modules/${m.id}/tables`).send({ key: 'orders', name: 'Orders', icon: 'cart' });
    expect(created.status).toBe(201);
    const tbl = TableDTOSchema.parse(created.body);

    const got = await as('carol').get(`/v1/tables/${tbl.id}`);
    expect(got.status).toBe(200);
    expect(TableDTOSchema.parse(got.body).id).toBe(tbl.id);

    const patched = await as('alice').patch(`/v1/tables/${tbl.id}`).send({ name: 'All orders' });
    expect(patched.status).toBe(200);
    expect(TableDTOSchema.parse(patched.body).name).toBe('All orders');

    const archived = await as('alice').post(`/v1/tables/${tbl.id}/archive`);
    expect(archived.status).toBe(200);
    expect(TableDTOSchema.parse(archived.body).archivedAt).not.toBeNull();
  });

  test('table errors match ErrorEnvelope', async () => {
    const m = await makeModule(ws, 'alice', 'contract_errors');
    const tbl = (await as('alice').post(`/v1/modules/${m.id}/tables`).send({ key: 'errs', name: 'Errs' })).body as { id: string };
    await as('alice').post(`/v1/tables/${tbl.id}/archive`);
    for (const r of [
      await as('alice').post(`/v1/modules/${m.id}/tables`).send({ key: '1abc', name: 'x' }),
      await as('alice').post(`/v1/modules/${m.id}/tables`).send({ key: 'errs', name: 'x' }),
      await as('carol').post(`/v1/modules/${m.id}/tables`).send({ key: 'x', name: 'x' }),
      await as('alice').patch(`/v1/tables/${tbl.id}`).send({ name: 'x' }),
      await as('alice').get(`/v1/tables/00000000-0000-7000-8000-000000000000`),
      await as('carol').post(`/v1/tables/${tbl.id}/purge`),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });

  test('POST /purge on an archived table matches 204', async () => {
    const m = await makeModule(ws, 'alice', 'contract_purge');
    const created = await as('alice').post(`/v1/modules/${m.id}/tables`).send({ key: 'purgeable', name: 'Purgeable' });
    const tbl = TableDTOSchema.parse(created.body);
    await as('alice').post(`/v1/tables/${tbl.id}/archive`);
    const purged = await as('alice').post(`/v1/tables/${tbl.id}/purge`);
    expect(purged.status).toBe(204);
    expect(purged.text).toBe('');
  });
});

describe('[tables] column contracts', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('POST and PATCH of columns match ColumnDTO; reorder is 204', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_cols', []);
    const created = await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'stage', label: 'Stage', type: 'single_select', options: { choices: [{ value: 'new', label: 'New' }] } });
    expect(created.status).toBe(201);
    const c = ColumnDTOSchema.strict().parse(created.body);

    const patched = await as('alice').patch(`/v1/columns/${c.id}`).send({ label: 'Pipeline stage' });
    expect(patched.status).toBe(200);
    expect(ColumnDTOSchema.strict().parse(patched.body).label).toBe('Pipeline stage');

    const ids = [c.id, ...tbl.columns.map((x) => x.id)];
    const reordered = await as('alice').post(`/v1/tables/${tbl.id}/columns/reorder`).send({ ids });
    expect(reordered.status).toBe(204);
    expect(reordered.text).toBe('');

    const deleted = await as('alice').delete(`/v1/columns/${c.id}`);
    expect(deleted.status).toBe(204);
    expect(deleted.text).toBe('');
  });

  test('PUT options match ColumnDTO; PUT required and unique match ConstraintChangeResult', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_constraints', [
      { key: 'stage', label: 'Stage', type: 'single_select', options: { choices: [{ value: 'new', label: 'New' }] } },
      { key: 'code', label: 'Code', type: 'text' },
    ]);
    const stage = tbl.columns.find((x) => x.key === 'stage')!;
    const code = tbl.columns.find((x) => x.key === 'code')!;
    const options = await as('alice').put(`/v1/columns/${stage.id}/options`).send({ choices: [{ value: 'new', label: 'New' }, { value: 'won', label: 'Won', color: 'green' }] });
    expect(options.status).toBe(200);
    expect(ColumnDTOSchema.strict().parse(options.body).options.choices).toHaveLength(2);
    for (const [route, body] of [
      ['required', { value: true, dryRun: true }],
      ['required', { value: true }],
      ['unique', { value: true }],
      ['unique', { value: false }],
      ['required', { value: false }],
    ] as const) {
      const r = await as('alice').put(`/v1/columns/${code.id}/${route}`).send(body);
      expect(r.status).toBe(200);
      expect(ConstraintChangeResultSchema.strict().parse(r.body).applied).toBe(!('dryRun' in body));
    }
  });

  test('column errors match ErrorEnvelope', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_col_errs', []);
    const rowNo = tbl.columns.find((x) => x.key === 'row_no')!;
    for (const r of [
      await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'Bad', label: 'x', type: 'text' }),
      await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'row_no', label: 'x', type: 'text' }),
      await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'pick', label: 'x', type: 'single_select' }),
      await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'st', label: 'x', type: 'status' }),
      await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'sys', label: 'x', type: 'created_at' }),
      await as('alice').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'lnk', label: 'x', type: 'link', linkTableId: '00000000-0000-7000-8000-000000000000' }),
      await as('carol').post(`/v1/tables/${tbl.id}/columns`).send({ key: 'x', label: 'x', type: 'text' }),
      await as('alice').patch(`/v1/columns/${rowNo.id}`).send({ label: 'x' }),
      await as('alice').post(`/v1/tables/${tbl.id}/columns/reorder`).send({ ids: ['nope'] }),
      await as('alice').put(`/v1/columns/${rowNo.id}/options`).send({ choices: [{ value: 'a', label: 'A' }] }),
      await as('alice').put(`/v1/columns/${rowNo.id}/required`).send({ value: true }),
      await as('alice').put(`/v1/columns/${rowNo.id}/unique`).send({ value: 'yes' }),
      await as('carol').put(`/v1/columns/${rowNo.id}/unique`).send({ value: true }),
      await as('alice').post(`/v1/columns/${rowNo.id}/change-type`).send({ type: 'text', dryRun: false }),
      await as('carol').post(`/v1/columns/${rowNo.id}/change-type`).send({ type: 'text', dryRun: false }),
      await as('alice').delete(`/v1/columns/${rowNo.id}`),
      await as('carol').delete(`/v1/columns/${rowNo.id}`),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });

  test('POST change-type matches ChangeColumnTypeResult', async () => {
    const tbl = await makeTable(ws, 'alice', 'contract_type_change', [{ key: 'qty', label: 'Qty', type: 'text' }]);
    const qty = tbl.columns.find((x) => x.key === 'qty')!;
    const dry = await as('alice').post(`/v1/columns/${qty.id}/change-type`).send({ type: 'number', dryRun: true });
    expect(dry.status).toBe(200);
    ChangeColumnTypeResultSchema.strict().parse(dry.body);
    const applied = await as('alice').post(`/v1/columns/${qty.id}/change-type`).send({ type: 'number', dryRun: false });
    expect(applied.status).toBe(200);
    ChangeColumnTypeResultSchema.strict().parse(applied.body);
  });
});
