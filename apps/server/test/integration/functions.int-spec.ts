import type { FunctionRef, TypeSchema } from '@wb/types';
import { randomUUID } from 'node:crypto';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { FunctionsService } from '../../src/modules/functions/functions.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { newTablePhysicalName } from '../support/physical';

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };

/** Publishes a draft directly (Task 6's publish endpoint does this with tests and type checks). */
async function publishFixture(functionId: string, versionId: string): Promise<void> {
  await adminSql(`update public.function_versions set status = 'published', published_at = now() where id = $1`, [versionId]);
  await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [functionId, versionId]);
}

describe('[functions] definitions', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    // carol is a plain member here: no role grants manage_functions
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const create = async (key: string, name = key) => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name });
    expect(r.status).toBe(201);
    return r.body as { id: string; key: string };
  };

  test('create, draft, save, detail', async () => {
    const created = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'risk', name: 'Risk score' });
    expect(created.status).toBe(201);
    const f = created.body;
    expect(f).toMatchObject({ workspaceId: ws, key: 'risk', name: 'Risk score', description: null, publishedVersionId: null, archivedAt: null });

    const dr = await as('alice').post(`/v1/functions/${f.id}/draft`);
    expect(dr.status).toBe(200);
    const d = dr.body;
    expect(d).toMatchObject({ functionId: f.id, version: 1, status: 'draft', code: '(input, h) => ({})', tests: [], publishedAt: null });
    expect(d.inputSchema).toMatchObject({ type: 'object', 'x-wb-type': 'object' });
    expect(d.outputSchema).toMatchObject({ type: 'object', 'x-wb-type': 'object' });

    // a second draft request returns the same draft
    expect((await as('alice').post(`/v1/functions/${f.id}/draft`)).body.id).toBe(d.id);

    const tests = [{ name: 'empty', input: {}, expect: {} }];
    const s = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({})', tests });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ id: d.id, code: '(i) => ({})', tests, status: 'draft' });

    const detail = await as('carol').get(`/v1/functions/${f.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ function: { key: 'risk' }, draftVersionId: d.id, usedBy: [] });
    expect(detail.body.versions).toEqual([expect.objectContaining({ id: d.id, code: '(i) => ({})' })]);

    const list = await as('carol').get(`/v1/workspaces/${ws}/functions`);
    expect(list.status).toBe(200);
    expect(list.body.map((x: { key: string }) => x.key)).toContain('risk');
  });

  test('duplicate key → 409 duplicate_key; carol cannot create → 403 missing_permission', async () => {
    await create('dup');
    const again = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'dup', name: 'Again' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('duplicate_key');

    const carol = await as('carol').post(`/v1/workspaces/${ws}/functions`).send({ key: 'carols', name: 'Carol' });
    expect(carol.status).toBe(403);
    expect(carol.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_functions' } });

    const f = await create('guarded');
    const draft = await as('carol').post(`/v1/functions/${f.id}/draft`);
    expect(draft.status).toBe(403);
    expect(draft.body.code).toBe('missing_permission');
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body;
    const save = await as('carol').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: obj, code: '() => ({})', tests: [] });
    expect(save.status).toBe(403);
    expect(save.body.code).toBe('missing_permission');
  });

  test('an invalid key or body → 422', async () => {
    const bad = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'Bad Key', name: 'x' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_key');
    const noName = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'no_name' });
    expect(noName.status).toBe(422);
    expect(noName.body.code).toBe('validation_failed');
    const f = await create('shape');
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body;
    const badSave = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: { type: 'object' }, outputSchema: obj, code: '', tests: [] });
    expect(badSave.status).toBe(422);
    expect(badSave.body.code).toBe('validation_failed');
  });

  test('ids that are not UUIDs → 404 not_found', async () => {
    for (const r of [
      await as('alice').get('/v1/functions/not-a-uuid'),
      await as('alice').post('/v1/functions/not-a-uuid/draft'),
      await as('alice').put('/v1/function-versions/not-a-uuid').send({ inputSchema: obj, outputSchema: obj, code: '() => ({})', tests: [] }),
    ]) {
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('not_found');
    }
  });

  test('saving a published version → 409 not_draft', async () => {
    const f = await create('frozen');
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body;
    await publishFixture(f.id, d.id);
    const s = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: obj, code: '() => ({ x: 1 })', tests: [] });
    expect(s.status).toBe(409);
    expect(s.body.code).toBe('not_draft');
    const [row] = await adminSql<{ code: string }>(`select code from public.function_versions where id = $1`, [d.id]);
    expect(row.code).toBe('(input, h) => ({})');
  });

  test('a draft copies the published version', async () => {
    const f = await create('copied');
    const d1 = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body;
    const tests = [{ name: 'one', input: { a: 1 }, expect: { b: 2 } }];
    const input: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { a: { type: 'number', 'x-wb-type': 'number' } }, required: ['a'] };
    const output: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { b: { type: 'number', 'x-wb-type': 'number' } }, required: ['b'] };
    const code = '(i) => ({ b: i.a + 1 })';
    expect((await as('alice').put(`/v1/function-versions/${d1.id}`).send({ inputSchema: input, outputSchema: output, code, tests })).status).toBe(200);
    await publishFixture(f.id, d1.id);

    const d2 = await as('alice').post(`/v1/functions/${f.id}/draft`);
    expect(d2.status).toBe(200);
    expect(d2.body).toMatchObject({ version: 2, status: 'draft', code, tests, inputSchema: input, outputSchema: output, publishedAt: null });
    expect(d2.body.id).not.toBe(d1.id);

    const detail = (await as('alice').get(`/v1/functions/${f.id}`)).body;
    expect(detail.function.publishedVersionId).toBe(d1.id);
    expect(detail.draftVersionId).toBe(d2.body.id);
    expect(detail.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([
      [2, 'draft'],
      [1, 'published'],
    ]);
  });

  test('usedBy lists the transitions, emitters, forms and syncs that reference the function', async () => {
    const f = await create('used');
    const ref = { functionId: f.id, versionId: null, bindings: [] };
    const other = { functionId: '00000000-0000-0000-0000-000000000000', versionId: null, bindings: [] };
    const [wf] = await adminSql<{ id: string }>(
      `insert into public.workflows (workspace_id, key, name) values ($1, 'wf_used', 'Workflow') returning id`,
      [ws],
    );
    const [wv] = await adminSql<{ id: string }>(
      `insert into public.workflow_versions (workspace_id, workflow_id, version) values ($1, $2, 1) returning id`,
      [ws, wf.id],
    );
    const [st] = await adminSql<{ id: string }>(
      `insert into public.states (workspace_id, version_id, key, name) values ($1, $2, 'done', 'Done') returning id`,
      [ws, wv.id],
    );
    const [tr] = await adminSql<{ id: string }>(
      `insert into public.transitions (workspace_id, version_id, key, name, to_state_id, checks, transforms)
       values ($1, $2, 'approve', 'Approve', $3, $4, '[]') returning id`,
      [ws, wv.id, st.id, JSON.stringify([{ key: 'c', label: 'C', function: ref, message: 'm', severity: 'block' }])],
    );
    const [tr2] = await adminSql<{ id: string }>(
      `insert into public.transitions (workspace_id, version_id, key, name, to_state_id, checks, transforms)
       values ($1, $2, 'enrich', 'Enrich', $3, '[]', $4) returning id`,
      [ws, wv.id, st.id, JSON.stringify([{ key: 't', function: ref, map: {} }])],
    );
    // references another function only: not listed
    await adminSql(
      `insert into public.transitions (workspace_id, version_id, key, name, to_state_id, checks, transforms)
       values ($1, $2, 'reject', 'Reject', $3, '[]', $4)`,
      [ws, wv.id, st.id, JSON.stringify([{ key: 't', function: other, map: {} }])],
    );
    const [em] = await adminSql<{ id: string }>(
      `insert into public.emitters (workspace_id, version_id, emit_on, target, transform)
       values ($1, $2, 'enter_state', 'webhook', $3) returning id`,
      [ws, wv.id, JSON.stringify(ref)],
    );
    const [form] = await adminSql<{ id: string }>(
      `insert into public.forms (workspace_id, key, name) values ($1, 'used_form', 'Used form') returning id`,
      [ws],
    );
    const definition = { schema_version: 3, sections: [{ id: 's', fields: [{ key: 'score', type: 'computed', rules: { function: ref } }] }] };
    const [fv] = await adminSql<{ id: string }>(
      `insert into public.form_versions (workspace_id, form_id, version, definition) values ($1, $2, 1, $3) returning id`,
      [ws, form.id, JSON.stringify(definition)],
    );
    const [mod] = await adminSql<{ id: string }>(
      `insert into public.modules (workspace_id, key, name) values ($1, 'used_mod', 'Module') returning id`,
      [ws],
    );
    const tableId = randomUUID();
    const [tbl] = await adminSql<{ id: string }>(
      `insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name)
       values ($1, $2, $3, 'used_tbl', 'Table', $4) returning id`,
      [ws, tableId, mod.id, newTablePhysicalName('used_tbl')],
    );
    const [conn] = await adminSql<{ id: string }>(
      `insert into public.inflow_connections (workspace_id, connector_key, name) values ($1, 'http', 'Conn') returning id`,
      [ws],
    );
    const [sync] = await adminSql<{ id: string }>(
      `insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream, mapping)
       values ($1, $2, $3, 'Nightly', 'orders', $4) returning id`,
      [ws, tbl.id, conn.id, JSON.stringify([{ source: '$.a', columnId: 'c1', transform: ref }])],
    );

    // a (bogus) reference from another of alice's workspaces: not listed
    const ws2 = (await makeWorkspace('alice')).id;
    const [wf2] = await adminSql<{ id: string }>(
      `insert into public.workflows (workspace_id, key, name) values ($1, 'wf_other', 'Other') returning id`,
      [ws2],
    );
    const [wv2] = await adminSql<{ id: string }>(
      `insert into public.workflow_versions (workspace_id, workflow_id, version) values ($1, $2, 1) returning id`,
      [ws2, wf2.id],
    );
    const [st2] = await adminSql<{ id: string }>(
      `insert into public.states (workspace_id, version_id, key, name) values ($1, $2, 'done', 'Done') returning id`,
      [ws2, wv2.id],
    );
    await adminSql(
      `insert into public.transitions (workspace_id, version_id, key, name, to_state_id, checks, transforms)
       values ($1, $2, 'foreign', 'Foreign', $3, '[]', $4)`,
      [ws2, wv2.id, st2.id, JSON.stringify([{ key: 't', function: ref, map: {} }])],
    );

    const detail = await as('alice').get(`/v1/functions/${f.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.usedBy).toEqual(
      expect.arrayContaining([
        { kind: 'transition', id: tr.id, name: 'Approve', versionId: wv.id },
        { kind: 'transition', id: tr2.id, name: 'Enrich', versionId: wv.id },
        { kind: 'sync', id: sync.id, name: 'Nightly', versionId: null },
        { kind: 'emitter', id: em.id, name: 'webhook', versionId: wv.id },
        { kind: 'form', id: form.id, name: 'Used form', versionId: fv.id },
      ]),
    );
    expect(detail.body.usedBy).toHaveLength(5);
  });
});

describe('[functions] tests and publish', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const create = async (key: string) => (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key })).body as { id: string; key: string };
  const draftOf = async (fnId: string) => (await as('alice').post(`/v1/functions/${fnId}/draft`)).body as { id: string };
  const save = async (versionId: string, body: Partial<{ inputSchema: TypeSchema; outputSchema: TypeSchema; code: string; tests: unknown[] }>) => {
    const r = await as('alice')
      .put(`/v1/function-versions/${versionId}`)
      .send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({})', tests: [], ...body });
    expect(r.status).toBe(200);
    return r.body as { id: string; status: string };
  };
  const runTest = (versionId: string) => as('alice').post(`/v1/function-versions/${versionId}/test`);
  const publish = (versionId: string) => as('alice').post(`/v1/function-versions/${versionId}/publish`);

  test('tests run with fixtures standing in for bindings', async () => {
    const f = await create('score_fx');
    const d = await draftOf(f.id);
    await save(d.id, {
      code: '(i) => ({ score: i.vendor.values.rating * 10 })',
      tests: [
        {
          name: 'uses lookup fixture',
          input: {},
          fixtures: { vendor: { id: 'v', displayId: 'V-1', version: 1, values: { rating: 4 } } },
          expect: { score: 40 },
        },
      ],
    });
    const r = await runTest(d.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, results: [{ name: 'uses lookup fixture', ok: true }] });
  });

  test('publish refuses without tests and with a failing test', async () => {
    const f1 = await create('nopub_empty');
    const d1 = await draftOf(f1.id);
    await save(d1.id, { tests: [] });
    const r1 = await publish(d1.id);
    expect(r1.status).toBe(422);
    expect(r1.body).toMatchObject({ code: 'tests_failed', message: 'Add at least one test' });

    const f2 = await create('nopub_fail');
    const d2 = await draftOf(f2.id);
    await save(d2.id, { code: '(i) => ({ score: 1 })', tests: [{ name: 'wrong', input: {}, expect: { score: 2 } }] });
    const r2 = await publish(d2.id);
    expect(r2.status).toBe(422);
    expect(r2.body.code).toBe('tests_failed');
    expect(r2.body.details.report.results[0].diff).toBe('score');
  });

  test('two concurrent publishes of the same draft: exactly one wins', async () => {
    const f = await create('race');
    const d = await draftOf(f.id);
    await save(d.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    const [r1, r2] = await Promise.all([publish(d.id), publish(d.id)]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = r1.status === 200 ? r1 : r2;
    expect(winner.body.status).toBe('published');
    const detail = (await as('alice').get(`/v1/functions/${f.id}`)).body;
    expect(detail.function.publishedVersionId).toBe(d.id);
  });

  test('an expected error case passes', async () => {
    const f = await create('errcase');
    const d = await draftOf(f.id);
    const numSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { n: { type: 'number', 'x-wb-type': 'number' } }, required: ['n'] };
    await save(d.id, {
      inputSchema: numSchema,
      code: '(i) => ({})',
      tests: [{ name: 'bad input', input: { n: 'x' }, expect: { $error: 'type_mismatch' } }],
    });
    const r = await runTest(d.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, results: [{ name: 'bad input', ok: true }] });
  });

  test('publish archives the previous version and sets published_version_id', async () => {
    const f = await create('archv');
    const d1 = await draftOf(f.id);
    await save(d1.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    const p1 = await publish(d1.id);
    expect(p1.status).toBe(200);
    expect(p1.body).toMatchObject({ id: d1.id, status: 'published' });
    expect(p1.body.publishedAt).not.toBeNull();

    const d2 = await draftOf(f.id);
    await save(d2.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    const p2 = await publish(d2.id);
    expect(p2.status).toBe(200);

    const detail = (await as('alice').get(`/v1/functions/${f.id}`)).body;
    expect(detail.function.publishedVersionId).toBe(d2.id);
    const v1 = detail.versions.find((v: { id: string }) => v.id === d1.id);
    expect(v1.status).toBe('archived');
  });

  test('an invalid schema refuses publish with type_mismatch', async () => {
    const f = await create('badschema');
    const d = await draftOf(f.id);
    // A schema that slipped past the DTO's zod validation (e.g. from before this check existed, or written by SQL).
    await adminSql(`update public.function_versions set output_schema = $2, tests = $3 where id = $1`, [
      d.id,
      JSON.stringify({ type: 'banana' }),
      JSON.stringify([{ name: 't', input: {}, expect: {} }]),
    ]);
    const r = await publish(d.id);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('type_mismatch');
    expect(r.body.details.boundary).toBe(`function:${f.key} schema`);
  });

  test('pin returns the published version; unpublished or archived → invalid_definition', async () => {
    const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: 'req-pin' };
    const db = t.app.get(DbService);
    const svc = t.app.get(FunctionsService);

    const f = await create('pinme');
    const d = await draftOf(f.id);
    await save(d.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    const unpublishedRef: FunctionRef = { functionId: f.id, versionId: null, bindings: [] };
    await expect(db.withTenant(ctx, (tx) => svc.pin(tx, unpublishedRef, ctx.workspaceId))).rejects.toMatchObject({ code: 'invalid_definition' });

    await publish(d.id);
    const pinned = await db.withTenant(ctx, (tx) => svc.pin(tx, unpublishedRef, ctx.workspaceId));
    expect(pinned).toMatchObject({ functionId: f.id, versionId: d.id });

    await adminSql(`update public.functions set archived_at = now() where id = $1`, [f.id]);
    await expect(db.withTenant(ctx, (tx) => svc.pin(tx, unpublishedRef, ctx.workspaceId))).rejects.toMatchObject({ code: 'invalid_definition' });
  });

  test('checkRef reports an outdated pin and the check output contract', async () => {
    const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: 'req-checkref' };
    const db = t.app.get(DbService);
    const svc = t.app.get(FunctionsService);

    const f = await create('checkref1');
    const d1 = await draftOf(f.id);
    await save(d1.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    await publish(d1.id);

    const d2 = await draftOf(f.id);
    await save(d2.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    await publish(d2.id);

    const outdatedRef: FunctionRef = { functionId: f.id, versionId: d1.id, bindings: [] };
    const problems = await db.withTenant(ctx, (tx) => svc.checkRef(tx, outdatedRef, { context: 'transform', where: 'transition.t.transform', workspaceId: ctx.workspaceId }));
    expect(problems).toContainEqual(expect.objectContaining({ level: 'warning', code: 'function_outdated' }));

    // context 'check': outputSchema {} is not assignable to {ok: boolean, ...} -> output_contract
    const checkFn = await create('checkref2');
    const cd = await draftOf(checkFn.id);
    await save(cd.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    await publish(cd.id);
    const checkRef: FunctionRef = { functionId: checkFn.id, versionId: null, bindings: [] };
    const checkProblems = await db.withTenant(ctx, (tx) => svc.checkRef(tx, checkRef, { context: 'check', where: 'transition.t.checks.0', workspaceId: ctx.workspaceId }));
    expect(checkProblems).toContainEqual(expect.objectContaining({ level: 'error', code: 'output_contract' }));

    // more than 10 lookup/query bindings -> binding_limit
    const manyBindings = Array.from({ length: 11 }, (_, i) => ({ name: `b${i}`, kind: 'lookup' as const, table: 'x', column: 'id' }));
    const busyRef: FunctionRef = { functionId: f.id, versionId: null, bindings: manyBindings };
    const busyProblems = await db.withTenant(ctx, (tx) => svc.checkRef(tx, busyRef, { context: 'transform', where: 'transition.t.transform', workspaceId: ctx.workspaceId }));
    expect(busyProblems).toContainEqual(expect.objectContaining({ level: 'error', code: 'binding_limit' }));
  });

  test('checkRef flags a binding set not assignable to the input schema (binding_type, Task 9)', async () => {
    const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
    const ctx: TenantContext = { workspaceId: ws, actor: alice, requestId: 'req-checkref-binding-type' };
    const db = t.app.get(DbService);
    const svc = t.app.get(FunctionsService);

    // Real tables (A's API); `bindingsSchema` resolves the keys through the real catalog itself (Q6).
    await makeTable(ws, 'alice', 'bt_purchase_requests', [colReq('number', { key: 'amount', required: true })]);
    await makeTable(ws, 'alice', 'bt_vendors', [colReq('text', { key: 'name', required: true })]);

    const f = await create('binding_type_fn');
    const d = await draftOf(f.id);
    const inputSchema: TypeSchema = {
      type: 'object',
      'x-wb-type': 'object',
      properties: {
        row: {
          type: 'object',
          'x-wb-type': 'object',
          properties: {
            values: {
              type: 'object',
              'x-wb-type': 'object',
              properties: { amount: { type: ['number', 'null'], 'x-wb-type': 'number' } },
              required: ['amount'],
            },
          },
          required: ['values'],
        },
      },
      required: ['row'],
    };
    await save(d.id, { inputSchema, tests: [{ name: 't', input: { row: { id: 'r', displayId: 'R-1', version: 1, values: { amount: 1 } } }, expect: {} }] });
    await publish(d.id);

    // A `row` binding of `bt_vendors` (no `amount` column) where the input expects a `bt_purchase_requests` row.
    const badRef: FunctionRef = { functionId: f.id, versionId: null, bindings: [{ name: 'row', kind: 'row', table: 'bt_vendors' }] };
    const badProblems = await db.withTenant(ctx, (tx) =>
      svc.checkRef(tx, badRef, { context: 'transform', where: 'transition.t.transform', workspaceId: ctx.workspaceId }),
    );
    expect(badProblems).toContainEqual(expect.objectContaining({ level: 'error', code: 'binding_type' }));

    // The matching table is assignable: no binding_type.
    const goodRef: FunctionRef = { functionId: f.id, versionId: null, bindings: [{ name: 'row', kind: 'row', table: 'bt_purchase_requests' }] };
    const goodProblems = await db.withTenant(ctx, (tx) =>
      svc.checkRef(tx, goodRef, { context: 'transform', where: 'transition.t.transform', workspaceId: ctx.workspaceId }),
    );
    expect(goodProblems.some((p) => p.code === 'binding_type')).toBe(false);
  });
});
