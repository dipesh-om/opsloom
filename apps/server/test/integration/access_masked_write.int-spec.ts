// CE-A3 A3.1c2: the write side of the masked level. column-access accepts `masked` only on a maskable column, the mask
// format is set through the column PATCH, a calc override over a masked column is refused, and lifting a mask is audited.
import { RuleDetailDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setGrant } from '../support/factories';
import { as } from '../support/http';

const DIFF = {
  inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } },
  params: {},
  body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] },
  output: { type: 'number' },
  tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }],
};

describe('[security] [access] masked level: write side', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let n = 0;
  type T = Awaited<ReturnType<typeof makeTable>>;
  const col = (tbl: T, k: string) => tbl.columns.find((c) => c.key === k)!.id;
  const patch = (tbl: T, key: string, body: object) => as('alice').patch(`/v1/columns/${col(tbl, key)}`).send(body);
  const putAccess = (tbl: T, key: string, level: string | null, roleKey = 'member') =>
    as('alice').put(`/v1/tables/${tbl.id}/column-access`).send([{ columnId: col(tbl, key), roleKey, level }]);
  const audits = (action: string) => adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = $2 order by created_at`, [ws, action]);

  const fresh = () => makeTable(ws, 'alice', `mw${++n}`, [colReq('text', { key: 'ssn' }), colReq('text', { key: 'note' }), colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'margin' }), colReq('checkbox', { key: 'flag' })]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'diff_ab', name: 'diff_ab', kind: 'expression' });
    const id = RuleDetailDTOSchema.parse(c.body).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${id}/draft`).send(DIFF).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${id}/publish`).send({ effectiveFrom: '2020-01-01' }).expect(201);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('column-access accepts masked', () => {
    test('a maskable column takes the level and returns it', async () => {
      const tbl = await fresh();
      const r = await putAccess(tbl, 'ssn', 'masked');
      expect(r.status).toBe(200);
      expect((r.body as { columnId: string; level: string }[]).find((x) => x.columnId === col(tbl, 'ssn'))?.level).toBe('masked');
    });

    test('a non-maskable column is refused with mask_not_supported and nothing is stored', async () => {
      const tbl = await fresh();
      const r = await putAccess(tbl, 'flag', 'masked');
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('mask_not_supported');
      const r2 = await putAccess(tbl, 'margin', 'masked'); // still a plain number here, so accepted
      expect(r2.status).toBe(200);
      expect(await adminSql(`select 1 from public.column_access where column_id = $1`, [col(tbl, 'flag')])).toHaveLength(0);
    });

    test('a calculated column cannot be masked', async () => {
      const tbl = await fresh();
      expect((await patch(tbl, 'margin', { calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      const r = await putAccess(tbl, 'margin', 'masked');
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('mask_not_supported');
    });
  });

  describe('more refusals', () => {
    test('a system column and a status column cannot be masked', async () => {
      const tbl = await fresh();
      await makeWorkflow(ws, 'alice', {
        key: `mwf${n}`,
        states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
        transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' }],
        binding: { tableId: tbl.id, statusColumn: { key: 'st', label: 'St' } },
      });
      const ids = await adminSql<{ key: string; id: string }>(`select key, id from public.data_columns where table_id = $1 and key in ('created_at', 'st')`, [tbl.id]);
      expect(ids.map((i) => i.key).sort()).toEqual(['created_at', 'st']);
      for (const { key, id } of ids) {
        const r = await as('alice').put(`/v1/tables/${tbl.id}/column-access`).send([{ columnId: id, roleKey: 'member', level: 'masked' }]);
        expect({ key, s: r.status, c: r.body.code }).toEqual({ key, s: 422, c: 'mask_not_supported' });
        const p = await as('alice').patch(`/v1/columns/${id}`).send({ mask: { kind: 'full' } });
        expect({ key, c: p.body.code }).toEqual({ key, c: 'mask_not_supported' });
      }
    });

    test('a calc and a mask in one save are refused', async () => {
      const tbl = await fresh();
      const r = await patch(tbl, 'margin', { mask: { kind: 'full' }, calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('mask_not_supported');
    });

    test('manage_tables without manage_access cannot set the mask format', async () => {
      const tbl = await fresh();
      await grantPermissionRole(ws, 'bob', `tm${n}`, ['manage_tables']);
      await setGrant(ws, tbl.id, `tm${n}`, ['view', 'edit', 'manage']);
      const r = await as('bob').patch(`/v1/columns/${col(tbl, 'ssn')}`).send({ mask: { kind: 'full' } });
      expect(r.status).toBe(403);
      expect(await adminSql(`select 1 from public.data_columns where id = $1 and mask is not null`, [col(tbl, 'ssn')])).toHaveLength(0);
    });

    test('the same column and role twice in one save is refused and nothing is written', async () => {
      const tbl = await fresh();
      expect((await putAccess(tbl, 'ssn', 'masked')).status).toBe(200);
      const r = await as('alice').put(`/v1/tables/${tbl.id}/column-access`).send([
        { columnId: col(tbl, 'ssn'), roleKey: 'member', level: 'hidden' },
        { columnId: col(tbl, 'ssn'), roleKey: 'member', level: 'read' },
      ]);
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('validation_failed');
      expect(await adminSql(`select level from public.column_access where column_id = $1`, [col(tbl, 'ssn')])).toEqual([{ level: 'masked' }]);
    });
  });

  describe('mask format', () => {
    test('is set through the column PATCH, audited, and cleared with null', async () => {
      const tbl = await fresh();
      const r = await patch(tbl, 'ssn', { mask: { kind: 'last', n: 4 } });
      expect(r.status).toBe(200);
      expect(r.body.mask).toEqual({ kind: 'last', n: 4 });
      expect((await audits('column.mask_set')).some((a) => (a.data as { columnKey?: string }).columnKey === 'ssn')).toBe(true);
      expect((await patch(tbl, 'ssn', { mask: null })).body.mask).toBeNull();
    });

    test('an invalid spec is refused by the schema, a non-maskable column by mask_not_supported', async () => {
      const tbl = await fresh();
      expect((await patch(tbl, 'ssn', { mask: { kind: 'last', n: 9 } })).status).toBe(422);
      expect((await patch(tbl, 'ssn', { mask: { kind: 'regex' } })).status).toBe(422);
      const r = await patch(tbl, 'flag', { mask: { kind: 'full' } });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('mask_not_supported');
    });

    test('a member without manage cannot set it', async () => {
      const tbl = await fresh();
      const r = await as('carol').patch(`/v1/columns/${col(tbl, 'ssn')}`).send({ mask: { kind: 'full' } });
      expect([403, 404]).toContain(r.status);
    });
  });

  describe('calc override over a masked column', () => {
    test('is refused with calc_reads_masked', async () => {
      const tbl = await fresh();
      expect((await patch(tbl, 'margin', { calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      expect((await putAccess(tbl, 'cost', 'masked')).status).toBe(200);
      const r = await patch(tbl, 'margin', { calcHiddenOverride: true });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('calc_reads_masked');
    });

    test('is allowed while nothing it reads is masked', async () => {
      const tbl = await fresh();
      expect((await patch(tbl, 'margin', { calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      expect((await patch(tbl, 'margin', { calcHiddenOverride: true })).status).toBe(200);
    });
  });

  describe('access.mask_lifted audit', () => {
    test('masked to read, edit or inherit audits once per role with the column keys; other changes do not', async () => {
      const tbl = await fresh();
      expect((await putAccess(tbl, 'ssn', 'masked')).status).toBe(200);
      expect((await putAccess(tbl, 'note', 'masked')).status).toBe(200);
      const before = (await audits('access.mask_lifted')).length;
      expect((await putAccess(tbl, 'ssn', 'hidden')).status).toBe(200); // stricter: not a lift
      expect((await audits('access.mask_lifted')).length).toBe(before);
      expect((await putAccess(tbl, 'ssn', 'masked')).status).toBe(200);
      const r = await as('alice').put(`/v1/tables/${tbl.id}/column-access`).send([
        { columnId: col(tbl, 'ssn'), roleKey: 'member', level: 'read' },
        { columnId: col(tbl, 'note'), roleKey: 'member', level: null },
      ]);
      expect(r.status).toBe(200);
      const all = await audits('access.mask_lifted');
      expect(all.length).toBe(before + 1);
      expect(all[all.length - 1].data).toMatchObject({ tableId: tbl.id, roleKey: 'member', columnKeys: ['note', 'ssn'] });
    });

    test('masked to edit counts as a lift', async () => {
      const tbl = await fresh();
      expect((await putAccess(tbl, 'ssn', 'masked')).status).toBe(200);
      const before = (await audits('access.mask_lifted')).length;
      expect((await putAccess(tbl, 'ssn', 'edit')).status).toBe(200);
      const all = await audits('access.mask_lifted');
      expect(all.length).toBe(before + 1);
      expect(all[all.length - 1].data).toMatchObject({ roleKey: 'member', columnKeys: ['ssn'] });
    });

    test('masked then hidden then read in separate saves: the exit from masked is recorded by access.mask_removed', async () => {
      const tbl = await fresh();
      expect((await putAccess(tbl, 'ssn', 'masked')).status).toBe(200);
      const before = (await audits('access.mask_removed')).length;
      expect((await putAccess(tbl, 'ssn', 'hidden')).status).toBe(200);
      const all = await audits('access.mask_removed');
      expect(all.length).toBe(before + 1);
      expect(all[all.length - 1].data).toMatchObject({ tableId: tbl.id, roleKey: 'member', columns: [{ key: 'ssn', to: 'hidden' }] });
      const lifted = (await audits('access.mask_lifted')).length;
      expect((await putAccess(tbl, 'ssn', 'read')).status).toBe(200); // a plain grant now: neither audit repeats
      expect((await audits('access.mask_lifted')).length).toBe(lifted);
      expect((await audits('access.mask_removed')).length).toBe(before + 1);
    });

    test('masked to read writes both mask_lifted and mask_removed', async () => {
      const tbl = await fresh();
      expect((await putAccess(tbl, 'note', 'masked')).status).toBe(200);
      const l = (await audits('access.mask_lifted')).length;
      const r = (await audits('access.mask_removed')).length;
      expect((await putAccess(tbl, 'note', 'read')).status).toBe(200);
      expect([(await audits('access.mask_lifted')).length, (await audits('access.mask_removed')).length]).toEqual([l + 1, r + 1]);
    });

    test('an email or first/last mask on a numeric column is refused; a calc saved on a masked-format column clears the format', async () => {
      const tbl = await fresh();
      for (const mask of [{ kind: 'email' }, { kind: 'first_last', a: 1, b: 1 }]) {
        const x = await patch(tbl, 'price', { mask });
        expect({ s: x.status, c: x.body.code }).toEqual({ s: 422, c: 'mask_not_supported' });
      }
      expect((await patch(tbl, 'price', { mask: { kind: 'last', n: 2 } })).status).toBe(200);
      expect((await patch(tbl, 'margin', { mask: { kind: 'full' } })).status).toBe(200);
      expect((await patch(tbl, 'margin', { calc: { rule: 'diff_ab', pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      expect(await adminSql(`select 1 from public.data_columns where id = $1 and mask is not null`, [col(tbl, 'margin')])).toHaveLength(0);
    });
  });
});
