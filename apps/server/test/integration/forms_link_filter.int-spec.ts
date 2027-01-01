// CE-O7 G1: the server enforces `rules.link_filter` of a link field. The filter is compiled to bound SQL over columns the submitter
// reads in clear; an excluded row looks like an invisible one; an unchanged stored link survives an edit.
import { randomUUID } from 'node:crypto';
import type { FormDefinition, FormRoot } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { FormsService } from '../../src/modules/forms/forms.service';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeForm, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

const user = (name: keyof typeof SEED.users, roles: string[]): Actor => ({ kind: 'user', userId: SEED.users[name], roles, attributes: {} });
const ctxOf = (ws: string, actor: Actor): TenantContext => ({ workspaceId: ws, actor, requestId: `req-${randomUUID().slice(0, 8)}` });
const NOT_FOUND = 'Record not found in this workspace';

describe('[forms] [security] link_filter is enforced by the server', () => {
  let t: TestApp;
  let forms: FormsService;
  let ws: string;
  let vendorsId: string;
  let ordersId: string;
  const rows: Record<string, string> = {};
  const alice = user('alice', ['owner']);
  const bob = user('bob', ['member']);

  const defOf = (fields: Record<string, unknown>[]): FormDefinition =>
    ({ schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields }], actions: [] }) as unknown as FormDefinition;
  const byCity = { and: [{ '==': [{ var: 'city' }, { var: 'form.city' }] }] };
  const linkField = (filter: unknown, key = 'vendor', extra: Record<string, unknown> = {}) => ({ key, type: 'link', rules: { table: 'vendors', link_filter: filter }, ...extra });
  const cityField = { key: 'city', type: 'text' };

  async function validate(definition: FormDefinition, input: Record<string, unknown>, actor: Actor = alice, root: FormRoot = {}, tableId?: string) {
    const { versionId } = await makeForm(ws, { definition, publish: true, tableId });
    return forms.validateSubmission(ctxOf(ws, actor), versionId, input, root);
  }
  const post = async (tableId: string, values: Record<string, unknown>): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    vendorsId = (await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name' }), colReq('text', { key: 'city' }), colReq('text', { key: 'pan' }), colReq('phone', { key: 'mobile' })])).id;
    await setColumnLevel(ws, vendorsId, 'pan', 'member', 'hidden');
    await setColumnLevel(ws, vendorsId, 'mobile', 'member', 'masked');
    rows.blr = await post(vendorsId, { name: 'Namma', city: 'Bengaluru', pan: 'AAAPA1234A', mobile: '+919000000019' });
    rows.mum = await post(vendorsId, { name: 'Marine', city: 'Mumbai', pan: 'BBBPB1234B', mobile: '+919000000020' });
    rows.odd = await post(vendorsId, { name: 'Odd', city: "O'Brien 100%", pan: 'CCCPC1234C', mobile: '+919000000021' });
    ordersId = (await makeTable(ws, 'alice', 'orders', [colReq('text', { key: 'city' }), colReq('link', { key: 'vendor', linkTableId: vendorsId })])).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a row that matches the filter is accepted; one that does not is refused like an invisible row, with nothing echoed', async () => {
    const d = defOf([cityField, linkField(byCity)]);
    expect((await validate(d, { city: 'Bengaluru', vendor: rows.blr })).errors).toEqual({});
    const r = await validate(d, { city: 'Bengaluru', vendor: rows.mum });
    expect(r.errors).toEqual({ vendor: NOT_FOUND });
    expect(JSON.stringify(r)).not.toContain('Mumbai');
    // a form value that is empty matches no row
    expect((await validate(d, { vendor: rows.blr })).errors).toEqual({ vendor: NOT_FOUND });
  });

  test('a form value with quotes, % and SQL stays a literal; an "or" and "in" filter work', async () => {
    const d = defOf([cityField, linkField(byCity)]);
    expect((await validate(d, { city: "O'Brien 100%", vendor: rows.odd })).errors).toEqual({});
    expect((await validate(d, { city: "' or 1=1 --", vendor: rows.blr })).errors).toEqual({ vendor: NOT_FOUND });
    expect((await validate(d, { city: '%', vendor: rows.blr })).errors).toEqual({ vendor: NOT_FOUND });
    const either = defOf([linkField({ and: [{ or: [{ '==': [{ var: 'city' }, 'Mumbai'] }, { '==': [{ var: 'name' }, 'Namma'] }] }] })]);
    expect((await validate(either, { vendor: rows.blr })).errors).toEqual({});
    expect((await validate(either, { vendor: rows.mum })).errors).toEqual({});
    expect((await validate(either, { vendor: rows.odd })).errors).toEqual({ vendor: NOT_FOUND });
    const inList = defOf([linkField({ and: [{ in: [{ var: 'city' }, ['Mumbai', 'Pune']] }] })]);
    expect((await validate(inList, { vendor: rows.mum })).errors).toEqual({});
    expect((await validate(inList, { vendor: rows.blr })).errors).toEqual({ vendor: NOT_FOUND });
  });

  test('a filter on a column the submitter cannot read in clear (hidden or masked) refuses every row, so it cannot probe the value', async () => {
    for (const col of ['pan', 'mobile']) {
      const probe = defOf([linkField({ and: [{ '==': [{ var: col }, col === 'pan' ? 'AAAPA1234A' : '+919000000019'] }] })]);
      expect((await validate(probe, { vendor: rows.blr }, bob)).errors).toEqual({ vendor: NOT_FOUND });
      const inOr = defOf([linkField({ and: [{ or: [{ '==': [{ var: 'city' }, 'Bengaluru'] }, { '==': [{ var: col }, 'x'] }] }] })]);
      expect((await validate(inOr, { vendor: rows.blr }, bob)).errors).toEqual({ vendor: NOT_FOUND });
      // the owner reads it in clear and the filter applies as written
      expect((await validate(probe, { vendor: rows.blr }, alice)).errors).toEqual({});
    }
  });

  test('a column that does not exist, and a shape the compiler does not support, are refused (never ignored)', async () => {
    const ghost = defOf([linkField({ and: [{ '==': [{ var: 'no_such' }, 'x'] }] })]);
    expect((await validate(ghost, { vendor: rows.blr })).errors).toEqual({ vendor: NOT_FOUND });
    const sys = defOf([linkField({ and: [{ '!=': [{ var: 'id' }, 'x'] }] })]);
    expect((await validate(sys, { vendor: rows.blr })).errors).toEqual({ vendor: NOT_FOUND });
    // a shape outside the supported set never reaches a check: the definition itself is invalid, so nothing is accepted
    const unsupported = defOf([linkField({ '>': [{ var: 'city' }, 'A'] })]);
    await expect(validate(unsupported, { vendor: rows.blr })).rejects.toThrow(/not valid/);
  });

  test('two link fields with different filters over the same table do not share answers', async () => {
    const d = defOf([cityField, linkField(byCity, 'a'), linkField({ and: [{ '==': [{ var: 'city' }, 'Mumbai'] }] }, 'b')]);
    const r = await validate(d, { city: 'Bengaluru', a: rows.blr, b: rows.blr });
    expect(r.errors).toEqual({ b: NOT_FOUND });
    const r2 = await validate(d, { city: 'Bengaluru', a: rows.mum, b: rows.mum });
    expect(r2.errors).toEqual({ a: NOT_FOUND });
  });

  test("the target table's view scope still applies on top of the filter", async () => {
    const d = defOf([cityField, linkField(byCity)]);
    // bob (plain member) can view the table; an archived row is gone for everyone
    await as('alice').post(`/v1/tables/${vendorsId}/rows/archive`).send({ rowIds: [rows.mum] });
    expect((await validate(d, { city: 'Mumbai', vendor: rows.mum })).errors).toEqual({ vendor: NOT_FOUND });
    expect((await validate(d, { city: 'Bengaluru', vendor: rows.blr }, bob)).errors).toEqual({});
  });

  test('publish check: a filter column the target table does not have is a problem; a live one is not', async () => {
    const check = async (filter: unknown) => {
      const { versionId } = await makeForm(ws, { definition: defOf([cityField, linkField(filter)]) });
      return (await as('alice').post(`/v1/form-versions/${versionId}/check`).expect(200)).body as { ok: boolean; problems: { message: string }[] };
    };
    const bad = await check({ and: [{ '==': [{ var: 'no_such' }, 'x'] }] });
    expect(bad.ok).toBe(false);
    expect(bad.problems.map((p) => p.message)).toContain(`Column "no_such" isn't a column of the linked table`);
    expect((await check(byCity)).problems.filter((p) => p.message.includes('linked table'))).toEqual([]);
  });

  describe('an edit keeps the stored link', () => {
    let rowId: string;
    const bound = () => defOf([cityField, linkField(byCity, 'vendor', { column: 'vendor' })]);
    beforeAll(async () => {
      rowId = await post(ordersId, { city: 'Bengaluru', vendor: rows.blr });
    });

    test('the unchanged link is kept though it no longer matches; a different link is filtered', async () => {
      expect((await validate(bound(), { city: 'Chennai', vendor: rows.blr }, alice, { row: { id: rowId } }, ordersId)).errors).toEqual({});
      expect((await validate(bound(), { city: 'Chennai', vendor: rows.odd }, alice, { row: { id: rowId } }, ordersId)).errors).toEqual({ vendor: NOT_FOUND });
      expect((await validate(bound(), { city: "O'Brien 100%", vendor: rows.odd }, alice, { row: { id: rowId } }, ordersId)).errors).toEqual({});
    });

    test('a create (no stored row) gets no such exemption', async () => {
      expect((await validate(bound(), { city: 'Chennai', vendor: rows.blr }, alice, {}, ordersId)).errors).toEqual({ vendor: NOT_FOUND });
    });

    test('the kept link is still subject to the base checks (a row the submitter cannot view stays refused)', async () => {
      await as('alice').post(`/v1/tables/${vendorsId}/rows/archive`).send({ rowIds: [rows.blr] });
      expect((await validate(bound(), { city: 'Bengaluru', vendor: rows.blr }, alice, { row: { id: rowId } }, ordersId)).errors).toEqual({ vendor: NOT_FOUND });
    });
  });

  test('a filter and a row-level view predicate both apply (the filter never widens what the submitter can see)', async () => {
    const scoped = (await makeTable(ws, 'alice', 'scoped_v', [colReq('text', { key: 'city' })])).id;
    await setGrant(ws, scoped, 'member', ['view'], { view: { '==': [{ var: 'row.city' }, 'Pune'] } });
    const pune = await post(scoped, { city: 'Pune' });
    const delhi = await post(scoped, { city: 'Delhi' });
    const d = defOf([{ key: 'v', type: 'link', rules: { table: 'scoped_v', link_filter: { and: [{ '!=': [{ var: 'city' }, 'Nowhere'] }] } } }]);
    expect((await validate(d, { v: pune }, bob)).errors).toEqual({});
    expect((await validate(d, { v: delhi }, bob)).errors).toEqual({ v: NOT_FOUND });
    expect((await validate(d, { v: delhi }, alice)).errors).toEqual({});
  });

  test('a multi-link in a run context keeps the ids it holds and filters the new ones', async () => {
    const run = (context: Record<string, unknown>): FormRoot => ({ run: { id: randomUUID(), status: 'running', state: 'start', context } });
    const multi = defOf([cityField, { key: 'vs', type: 'link', rules: { table: 'vendors', multiple: true, link_filter: byCity } }]);
    const keep = await post(vendorsId, { name: 'Keep', city: 'Kochi' });
    const held = run({ vs: [keep] });
    expect((await validate(multi, { city: 'Nowhere', vs: [keep] }, alice, held)).errors).toEqual({});
    expect((await validate(multi, { city: 'Nowhere', vs: [keep, rows.odd] }, alice, held)).errors).toEqual({ vs: NOT_FOUND });
    expect((await validate(multi, { city: "O'Brien 100%", vs: [rows.odd] }, alice, run({}))).errors).toEqual({});
  });

  test('a link in a group is filtered per row and has no stored-value bypass', async () => {
    const run = (context: Record<string, unknown>): FormRoot => ({ run: { id: randomUUID(), status: 'running', state: 'start', context } });
    const g = defOf([cityField, { key: 'lines', type: 'group', fields: [linkField(byCity, 'vendor')] }]);
    const ok = await validate(g, { city: "O'Brien 100%", lines: [{ vendor: rows.odd }, { vendor: rows.odd }] });
    expect(ok.errors).toEqual({});
    const bad = await validate(g, { city: "O'Brien 100%", lines: [{ vendor: rows.odd }, { vendor: rows.blr }] });
    expect(bad.errors).toEqual({ 'lines.1.vendor': NOT_FOUND });
    // a context key named like the sub-field does not exempt it
    expect((await validate(g, { city: 'Nowhere', lines: [{ vendor: rows.odd }] }, alice, run({ vendor: rows.odd }))).errors).toEqual({ 'lines.0.vendor': NOT_FOUND });
  });

  test('a form value of the wrong type for the column is refused as unchecked, not a SQL error', async () => {
    const nums = (await makeTable(ws, 'alice', 'numbered', [colReq('number', { key: 'qty' }), colReq('checkbox', { key: 'flag' })])).id;
    const n1 = await post(nums, { qty: 5 });
    const f = defOf([cityField, { key: 'n', type: 'link', rules: { table: 'numbered', link_filter: { and: [{ '==': [{ var: 'qty' }, { var: 'form.city' }] }] } } }]);
    expect((await validate(f, { city: 'abc', n: n1 })).errors).toEqual({ n: "Couldn't check this value" });
    const b = defOf([{ key: 'n', type: 'link', rules: { table: 'numbered', link_filter: { and: [{ '==': [{ var: 'flag' }, 'yes'] }] } } }]);
    expect((await validate(b, { n: n1 })).errors).toEqual({ n: "Couldn't check this value" });
    const good = defOf([cityField, { key: 'n', type: 'link', rules: { table: 'numbered', link_filter: { and: [{ '==': [{ var: 'qty' }, 5] }] } } }]);
    expect((await validate(good, { n: n1 })).errors).toEqual({});
  });
});
