// CE-O7 / G3: the server re-checks `options_source` values (the operation runs as the submitter, read-only) and keeps a scrubbed label snapshot.
// G2 follow-up: a NEWLY chosen retired (archived) static choice is refused unless the stored row already holds it.
// Against the mock server (`/vendors`: ten vendors, GET ?q=), real connectors, real ledger.
import { randomUUID } from 'node:crypto';
import type { FormDefinition, FormRoot } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { FormsService } from '../../src/modules/forms/forms.service';
import { MAX_OPTION_CALLS } from '../../src/modules/forms/form-server-checks';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeConnector, makeForm, makeOperation, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';
import { SEED } from '../support/tokens';

const user = (name: keyof typeof SEED.users, roles: string[]): Actor => ({ kind: 'user', userId: SEED.users[name], roles, attributes: {} });
const ctxOf = (ws: string, actor: Actor): TenantContext => ({ workspaceId: ws, actor, requestId: `req-${randomUUID().slice(0, 8)}` });
const UNCHECKED = "Couldn't check this value";
const REJECTED = 'Not one of the available options';

describe('[forms] options_source server re-check', () => {
  let t: TestApp;
  let mocks: Mocks;
  let forms: FormsService;
  let ws: string;
  let otherWs: string;
  let conn: string;
  let otherConn: string;
  const alice = user('alice', ['owner']);
  const bob = user('bob', ['member']);

  const src = (operation: string, extra: Record<string, unknown> = {}) => ({ operation, inputs: {}, items_path: '$.items', value_path: '$.id', label_path: '$.name', ...extra });
  const defOf = (fields: Record<string, unknown>[]): FormDefinition =>
    ({ schema_version: 3, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields }], actions: [] }) as unknown as FormDefinition;
  const select = (rules: Record<string, unknown>, key = 'vendor', type = 'select') => ({ key, type, rules: { options_source: rules } });

  async function submit(definition: FormDefinition, input: Record<string, unknown>, actor: Actor = alice, root: FormRoot = {}, inWs = ws) {
    const { versionId } = await makeForm(inWs, { definition, publish: true });
    return forms.validateSubmission(ctxOf(inWs, actor), versionId, input, root);
  }
  const optionCalls = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where workspace_id = $1 and context = 'options'`, [ws]))[0]!.n;

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' } });
    forms = t.app.get(FormsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    otherWs = (await makeWorkspace('alice')).id;
    const mk = async (w: string) => {
      const c = await makeConnector(w, { baseUrl: mocks.url });
      await makeOperation(c.id, { key: 'vendors', path: '/vendors', readOnly: true, inputs: [{ key: 'q', label: 'Q', type: 'string', required: false }], query: { q: '{{inputs.q}}' }, outputMapping: { items: '$.items' } });
      await makeOperation(c.id, { key: 'writer', method: 'POST', path: '/echo', readOnly: false, inputs: [], outputMapping: { items: '$.body.items' } });
      return c.key;
    };
    conn = await mk(ws);
    otherConn = await mk(otherWs);
  });
  afterEach(() => mocks.reset());
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('an offered value is accepted and its label kept beside it; an unoffered one is rejected', async () => {
    const d = defOf([select(src(`${conn}.vendors`))]);
    const ok = await submit(d, { vendor: 'v-blr-01' });
    expect(ok.errors).toEqual({});
    expect(ok.values.vendor).toBe('v-blr-01');
    expect(ok.labels).toEqual({ vendor: [{ v: 'v-blr-01', l: 'Namma Fleet' }] });
    expect((await submit(d, { vendor: 'v-nope' })).errors).toEqual({ vendor: REJECTED });
  });

  test('a multiselect checks every value; one bad value rejects the field; labels are in value order', async () => {
    const d = defOf([select(src(`${conn}.vendors`), 'vs', 'multiselect')]);
    const ok = await submit(d, { vs: ['v-mum-01', 'v-blr-01'] });
    expect(ok.errors).toEqual({});
    expect(ok.labels.vs).toEqual([{ v: 'v-mum-01', l: 'Marine Drive Motors' }, { v: 'v-blr-01', l: 'Namma Fleet' }]);
    expect((await submit(d, { vs: ['v-blr-01', 'v-nope'] })).errors).toEqual({ vs: REJECTED });
  });

  test('every call is logged with context options, as the submitter, through the existing scrubbed path', async () => {
    const before = await optionCalls();
    await submit(defOf([select(src(`${conn}.vendors`))]), { vendor: 'v-blr-01' }, bob);
    expect(await optionCalls()).toBe(before + 1);
    const [row] = await adminSql<{ actor_id: string; ok: boolean }>(`select actor_id, ok from public.integration_calls where workspace_id = $1 and context = 'options' order by created_at desc limit 1`, [ws]);
    expect(row).toEqual({ actor_id: SEED.users.bob, ok: true });
  });

  test('the operation failing, rate limited or timing out is a field error, never accepted', async () => {
    const d = defOf([select(src(`${conn}.vendors`))]);
    for (const status of [500, 429, 404]) {
      await mocks.fault({ method: 'GET', path: '/vendors', status, times: 1, body: { error: 'down' } });
      const r = await submit(d, { vendor: 'v-blr-01' });
      expect(r.errors).toEqual({ vendor: UNCHECKED });
      expect(r.labels).toEqual({});
    }
    await mocks.fault({ method: 'GET', path: '/vendors', status: 200, times: 1, body: 'not json at all' });
    expect((await submit(d, { vendor: 'v-blr-01' })).errors).toEqual({ vendor: UNCHECKED });
    await mocks.fault({ method: 'GET', path: '/vendors', status: 200, times: 1, body: { nothing: true } });
    expect((await submit(d, { vendor: 'v-blr-01' })).errors).toEqual({ vendor: REJECTED }); // readable but empty: not offered
  });

  test("a non-read-only operation, an unknown operation and another workspace's connector are refused as unchecked", async () => {
    for (const op of [`${conn}.writer`, `${conn}.nope`, `${otherConn}.vendors`]) {
      const before = await mocks.requests('/echo');
      const r = await submit(defOf([select(src(op))]), { vendor: 'v-blr-01' });
      expect(r.errors).toEqual({ vendor: UNCHECKED });
      expect(await mocks.requests('/echo')).toHaveLength(before.length);
    }
    expect(await mocks.requests('/vendors')).toHaveLength(0);
  });

  test('R3: only the signed-in submitter is checked: a workflow identity fails closed and calls nothing', async () => {
    const before = await optionCalls();
    const svc: Actor = { kind: 'workflow', userId: null, roles: [], attributes: {} };
    const { versionId } = await makeForm(ws, { definition: defOf([select(src(`${conn}.vendors`))]), publish: true });
    const r = await forms.validateSubmission(ctxOf(ws, svc), versionId, { vendor: 'v-blr-01' }, {});
    expect(r.errors).toEqual({ vendor: UNCHECKED });
    expect(await optionCalls()).toBe(before);
    expect(await mocks.requests('/vendors')).toHaveLength(0);
  });

  test('the list is fetched once per submission for many fields with the same inputs (dedupe); other inputs need their own call', async () => {
    const d = defOf([select(src(`${conn}.vendors`), 'a'), select(src(`${conn}.vendors`), 'b'), select(src(`${conn}.vendors`, { inputs: { q: 'Fleet' } }), 'c')]);
    const r = await submit(d, { a: 'v-blr-01', b: 'v-mum-01', c: 'v-blr-01' });
    expect(r.errors).toEqual({});
    expect(await mocks.requests('/vendors')).toHaveLength(2);
  });

  test('over MAX_OPTION_CALLS distinct calls in one submission the rest are errors', async () => {
    const values = Array.from({ length: MAX_OPTION_CALLS + 1 }, (_, i) => `v-${i}`);
    await mocks.fault({ method: 'GET', path: '/vendors', status: 200, times: 40, body: { items: values.map((id) => ({ id, name: id })) } }); // every search offers every value
    const r = await submit(defOf([select(src(`${conn}.vendors`, { search_input: 'q' }), 'vs', 'multiselect')]), { vs: values });
    expect(r.errors).toEqual({ vs: UNCHECKED });
    expect(await mocks.requests('/vendors')).toHaveLength(MAX_OPTION_CALLS);
  });

  test('R6: a search_input value is one bound input; quotes, newlines and extra parameters change neither the operation nor the inputs', async () => {
    const evil = 'x"\n&city=Pune&q=v-blr-01';
    const r = await submit(defOf([select(src(`${conn}.vendors`, { search_input: 'q' }))]), { vendor: evil });
    expect(r.errors).toEqual({ vendor: REJECTED });
    const reqs = (await mocks.requests('/vendors')) as { query: Record<string, string> | string }[];
    expect(reqs).toHaveLength(1);
    const q = reqs[0]!.query;
    const entries = typeof q === 'string' ? [...new URLSearchParams(q).entries()] : Object.entries(q);
    expect(entries).toHaveLength(1);
    expect(entries[0]![0]).toBe('q');
    expect(entries[0]![1]).toContain('&city=Pune&q=v-blr-01'); // one value, not extra parameters (a newline may be flattened by the transport)
  });

  test('R4: a label from the API is scrubbed (trimmed, control and bidi characters removed, 200 characters)', async () => {
    await mocks.fault({ method: 'GET', path: '/vendors', status: 200, times: 1, body: { items: [{ id: 'z', name: `  Bad\u0007‮ Name\n${'y'.repeat(300)}` }] } });
    const r = await submit(defOf([select(src(`${conn}.vendors`))]), { vendor: 'z' });
    expect(r.errors).toEqual({});
    const l = r.labels.vendor![0]!.l;
    expect(l.startsWith('Bad Name')).toBe(true);
    expect(l).not.toMatch(/[\u0000-\u001f\u007f-\u009f‮]/);
    expect(l.length).toBeLessThanOrEqual(200);
  });

  test('R5: an unchanged value with the label stored on THIS run is kept without a call; a changed value, another field or a client label is not', async () => {
    const d = defOf([select(src(`${conn}.vendors`))]);
    const run = (ctx: unknown): FormRoot => ({ run: { id: randomUUID(), status: 'running', state: 'start', context: ctx as Record<string, unknown> } });
    const stored = run({ __labels: { vendor: [{ v: 'v-blr-01', l: 'Stored label' }] } });
    await mocks.fault({ method: 'GET', path: '/vendors', status: 500, times: 5 }); // the API is down
    const kept = await submit(d, { vendor: 'v-blr-01' }, alice, stored);
    expect(kept.errors).toEqual({});
    expect(kept.labels).toEqual({ vendor: [{ v: 'v-blr-01', l: 'Stored label' }] });
    expect(await mocks.requests('/vendors')).toHaveLength(0);
    // a different value, a label stored for another field, no label stored: checked again (and the API is down)
    expect((await submit(d, { vendor: 'v-mum-01' }, alice, stored)).errors).toEqual({ vendor: UNCHECKED });
    expect((await submit(d, { vendor: 'v-blr-01' }, alice, run({ __labels: { other: [{ v: 'v-blr-01', l: 'x' }] } }))).errors).toEqual({ vendor: UNCHECKED });
    expect((await submit(d, { vendor: 'v-blr-01' }, alice, run({}))).errors).toEqual({ vendor: UNCHECKED });
    // a label in the submission itself is never read
    expect((await submit(d, { vendor: 'v-blr-01', __labels: { vendor: [{ v: 'v-blr-01', l: 'forged' }] } })).errors).toEqual({ vendor: UNCHECKED });
  });

  test('rows form and row-bound start form (no run): an unchanged value the STORED row holds is kept with the API down; a changed one is checked', async () => {
    const tbl = await makeTable(ws, 'alice', 'o7_rows', [colReq('text', { key: 'vendor' }), colReq('text', { key: 'note' })]);
    const row = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { vendor: 'v-gone', note: 'a' } });
    expect(row.status).toBe(201);
    const def = defOf([{ ...select(src(`${conn}.vendors`)), column: 'vendor' }, { key: 'note', column: 'note', type: 'text' }]);
    const { versionId } = await makeForm(ws, { tableId: tbl.id, definition: def, publish: true });
    await mocks.fault({ method: 'GET', path: '/vendors', status: 500, times: 20 }); // the API is down
    const same = await forms.validateSubmission(ctxOf(ws, alice), versionId, { vendor: 'v-gone', note: 'b' }, { row: { id: row.body.id } });
    expect(same.errors).toEqual({});
    expect(same.labels).toEqual({}); // nothing to snapshot for a value that was not looked up
    expect(await mocks.requests('/vendors')).toHaveLength(0);
    const changed = await forms.validateSubmission(ctxOf(ws, alice), versionId, { vendor: 'v-blr-01', note: 'b' }, { row: { id: row.body.id } });
    expect(changed.errors).toEqual({ vendor: UNCHECKED });
    const other = await forms.validateSubmission(ctxOf(ws, alice), versionId, { vendor: 'v-gone', note: 'b' }, {}); // a new row has nothing stored
    expect(other.errors).toEqual({ vendor: UNCHECKED });
  });

  test('a run-context field (no column) holding an archived static choice may resubmit it unchanged, not switch to another', async () => {
    const d = defOf([{ key: 'tier', type: 'select', rules: { options: [{ value: 'old', label: 'Old', archived: true }, { value: 'mid', label: 'Mid', archived: true }, { value: 'new', label: 'New' }] } }]);
    const run: FormRoot = { run: { id: randomUUID(), status: 'running', state: 'start', context: { tier: 'old' } } };
    expect((await submit(d, { tier: 'old' }, alice, run)).errors).toEqual({});
    expect((await submit(d, { tier: 'mid' }, alice, run)).errors).toEqual({ tier: REJECTED });
    expect((await submit(d, { tier: 'old' })).errors).toEqual({ tier: REJECTED });
  });

  test('the run-context exception is for top-level fields only: a group sub-field named like a context key is checked as new; store_at is honoured', async () => {
    const opts = [{ value: 'old', label: 'Old', archived: true }, { value: 'new', label: 'New' }];
    const grp = defOf([{ key: 'rows', type: 'group', fields: [{ key: 'tier', type: 'select', rules: { options: opts } }] }]);
    const run = (context: Record<string, unknown>): FormRoot => ({ run: { id: randomUUID(), status: 'running', state: 'start', context } });
    const held = run({ tier: 'old', rows: [{ tier: 'old' }] });
    expect((await submit(grp, { rows: [{ tier: 'old' }] }, alice, held)).errors).toEqual({ 'rows.0.tier': REJECTED }); // not top-level: refused though the context has `tier: old`
    const flat = defOf([{ key: 'tier', type: 'select', rules: { options: opts } }]);
    expect((await submit(flat, { tier: 'old' }, alice, held)).errors).toEqual({});
    // a form that stores under `data` reads that object, not the context root
    const stored = { ...flat, settings: { ...flat.settings, store_at: 'data' } } as FormDefinition;
    expect((await submit(stored, { tier: 'old' }, alice, held)).errors).toEqual({ tier: REJECTED });
    expect((await submit(stored, { tier: 'old' }, alice, run({ data: { tier: 'old' } }))).errors).toEqual({});
    // the same for an API-sourced value (API down): only the top-level stored value is kept unchecked
    await mocks.fault({ method: 'GET', path: '/vendors', status: 500, times: 5 });
    const sel = defOf([{ key: 'vendor', type: 'select', rules: { options_source: src(`${conn}.vendors`) } }, { key: 'rows', type: 'group', fields: [{ key: 'vendor', type: 'select', rules: { options_source: src(`${conn}.vendors`) } }] }]);
    const r = await submit(sel, { vendor: 'v-gone', rows: [{ vendor: 'v-gone' }] }, alice, run({ vendor: 'v-gone' }));
    expect(r.errors).toEqual({ 'rows.0.vendor': UNCHECKED });
  });

  test("R1 and the run: a client-sent __labels is dropped at start, the run keeps only the server's snapshot", async () => {
    const form = await makeForm(ws, { definition: defOf([select(src(`${conn}.vendors`))]), publish: true });
    const w = await makeWorkflow(ws, 'alice', {
      key: 'o7_start',
      states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
      transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    });
    await adminSql(`update public.workflow_versions set start_form_id = $2, start_form_version_id = $3 where id = $1`, [w.versionId, form.formId, form.versionId]);
    const forged = { vendor: [{ v: 'v-blr-01', l: 'FORGED' }], other: [{ v: 'x', l: 'FORGED2' }] };
    const r = await as('alice').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: { vendor: 'v-blr-01', __labels: forged } });
    expect(r.status).toBe(201);
    const [run] = await adminSql<{ context: Record<string, unknown> }>(`select context from public.workflow_runs where id = $1`, [r.body.id]);
    expect(run!.context.__labels).toEqual({ vendor: [{ v: 'v-blr-01', l: 'Namma Fleet' }] });
    expect(JSON.stringify(run!.context)).not.toContain('FORGED');
    // a start with a value the source does not offer starts nothing
    const bad = await as('alice').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: { vendor: 'v-nope' } });
    expect(bad.status).toBe(422);
    const audit = await adminSql<{ n: number }>(`select count(*)::int n from public.audit_log where workspace_id = $1 and data::text ilike '%Namma Fleet%'`, [ws]);
    expect(audit[0]!.n).toBe(0);
  });

  // last in this describe: it uses up alice's per-minute slot on purpose
  test("R2: the call limit is per user (and operation): one user using hers up leaves another user's checks working", async () => {
    const d = defOf([select(src(`${conn}.vendors`, { search_input: 'q' }), 'vs', 'multiselect')]);
    const many = Array.from({ length: MAX_OPTION_CALLS }, (_, i) => `v-${i}`);
    let limited = false;
    await mocks.fault({ method: 'GET', path: '/vendors', status: 200, times: 500, body: { items: many.map((id) => ({ id, name: id })) } }); // every search offers every value, so only the rate limit can stop a call
    for (let i = 0; i < 8 && !limited; i++) {
      const r = await submit(d, { vs: many }, alice);
      limited = r.errors.vs === UNCHECKED && (await mocks.requests('/vendors')).length < (i + 1) * MAX_OPTION_CALLS;
    }
    expect(limited).toBe(true); // alice really was limited, so bob's success proves the isolation
    expect((await submit(defOf([select(src(`${conn}.vendors`))]), { vendor: 'v-0' }, bob)).errors).toEqual({});
  });
});

describe('[forms] retired static choices are not newly choosable (CE-O7 G2)', () => {
  let t: TestApp;
  let forms: FormsService;
  let ws: string;
  let versionId: string;
  let rowId: string;
  let multiRowId: string;
  const alice = user('alice', ['owner']);
  const choices = [{ value: 'old', label: 'Old' }, { value: 'mid', label: 'Mid' }, { value: 'new', label: 'New' }];
  const opts = [{ value: 'old', label: 'Old', archived: true }, { value: 'mid', label: 'Mid', archived: true }, { value: 'new', label: 'New' }];

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    ws = (await makeWorkspace('alice')).id;
    const tbl = await makeTable(ws, 'alice', 'retire_t', [colReq('single_select', { key: 'tier', options: { choices } }), colReq('multi_select', { key: 'tags', options: { choices } })]);
    const def = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Save', layout: 'single' },
      sections: [{ id: 's', title: 'S', description: null, columns: 1, visible_if: null, fields: [
        { key: 'tier', column: 'tier', type: 'select', rules: { options: opts } },
        { key: 'tags', column: 'tags', type: 'multiselect', rules: { options: opts } },
      ] }],
      actions: [],
    } as unknown as FormDefinition;
    versionId = (await makeForm(ws, { tableId: tbl.id, definition: def, publish: true })).versionId;
    const mk = async (values: Record<string, unknown>) => {
      const r = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values });
      expect(r.status).toBe(201);
      return r.body.id as string;
    };
    rowId = await mk({ tier: 'old', tags: [] });
    multiRowId = await mk({ tier: 'new', tags: ['old'] });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const validate = (input: Record<string, unknown>, root: FormRoot = {}) => forms.validateSubmission(ctxOf(ws, alice), versionId, input, root);

  test('a new row cannot pick a retired choice; a live one is fine', async () => {
    expect((await validate({ tier: 'old' })).errors).toEqual({ tier: REJECTED });
    expect((await validate({ tier: 'new' })).errors).toEqual({});
  });

  test('an edit keeps the retired value the stored row holds, but cannot switch to another retired one', async () => {
    expect((await validate({ tier: 'old' }, { row: { id: rowId } })).errors).toEqual({});
    expect((await validate({ tier: 'mid' }, { row: { id: rowId } })).errors).toEqual({ tier: REJECTED });
    expect((await validate({ tier: 'new' }, { row: { id: rowId } })).errors).toEqual({});
  });

  test('the submission cannot claim the held value: a row value the caller sends is not the stored one', async () => {
    expect((await validate({ tier: 'mid' }, { row: { id: rowId, tier: 'mid' } })).errors).toEqual({ tier: REJECTED });
    await expect(validate({ tier: 'old' }, { row: { tier: 'old' } })).rejects.toThrow(/Not found/); // a row without a stored id is refused outright, so nothing can be claimed that way
  });

  test('a multiselect keeps the retired values the row holds and refuses newly added retired ones', async () => {
    expect((await validate({ tags: ['old', 'new'] }, { row: { id: multiRowId } })).errors).toEqual({});
    expect((await validate({ tags: ['old', 'mid'] }, { row: { id: multiRowId } })).errors).toEqual({ tags: REJECTED });
    expect((await validate({ tags: ['old'] })).errors).toEqual({ tags: REJECTED });
    expect((await validate({ tags: ['old'] }, { row: { id: rowId } })).errors).toEqual({ tags: REJECTED }); // this row holds none
  });
});
