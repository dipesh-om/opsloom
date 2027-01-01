// Track L Task 8 (docs/reference/features/functions.md). A dedicated file (not
// functions.int-spec.ts, Task 6's file, or functions_bindings.int-spec.ts, Task 7's) to avoid clashing with
// concurrent edits there (common.md): `POST /v1/workspaces/:ws/functions/run`, `FunctionsService.invoke` and the `function_results`
// audit log.
import type { FunctionRef, TypeSchema } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { FunctionsService } from '../../src/modules/functions/functions.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { type BindingFixture, makeBindingFixture } from '../support/binding-fixture';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };

interface FunctionResultRow {
  context: string;
  actor_id: string | null;
  inputs_hash: string;
  row_ref: { tableId: string; rowId: string } | null;
}

describe('[functions] run endpoint', () => {
  let t: TestApp;
  let ws: string;
  let fx: BindingFixture;
  let prTableId: string;
  let rowId: string;

  beforeAll(async () => {
    t = await createTestApp();
    // Real tables, rows, roles and access (`makeBindingFixture`). carol is a plain member with the `viewer` role
    // (view every row and column): no role grants manage_functions (same seed note as functions.int-spec.ts).
    fx = await makeBindingFixture();
    ws = fx.ws;
    prTableId = fx.purchaseRequests.id;
    rowId = fx.prIds.south1;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const create = async (key: string) => (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key })).body as { id: string; key: string };
  const draftOf = async (fnId: string) => (await as('alice').post(`/v1/functions/${fnId}/draft`)).body as { id: string; status: string };
  const save = async (versionId: string, body: Partial<{ inputSchema: TypeSchema; outputSchema: TypeSchema; code: string; tests: unknown[] }>) => {
    const r = await as('alice')
      .put(`/v1/function-versions/${versionId}`)
      .send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({})', tests: [], ...body });
    expect(r.status).toBe(200);
    return r.body as { id: string; status: string };
  };
  const publish = async (versionId: string) => {
    const r = await as('alice').post(`/v1/function-versions/${versionId}/publish`);
    expect(r.status).toBe(200);
    return r.body as { id: string; status: string };
  };
  /** A published version whose code ignores its input and always returns `{score: 42}`. */
  const publishedConstant = async (key: string) => {
    const f = await create(key);
    const d = await draftOf(f.id);
    await save(d.id, { code: '(i) => ({ score: 42 })', tests: [{ name: 't', input: {}, expect: { score: 42 } }] });
    return { f, version: await publish(d.id) };
  };
  const resultsFor = (versionId: string) =>
    adminSql<FunctionResultRow>(`select context, actor_id, inputs_hash, row_ref from public.function_results where function_version_id = $1`, [versionId]);

  test('run resolves bindings server-side and records the execution', async () => {
    const { version } = await publishedConstant('risk_run');
    const r = await as('carol')
      .post(`/v1/workspaces/${ws}/functions/run`)
      .send({ versionId: version.id, bindings: [{ name: 'row', kind: 'row' }], context: 'form', rowRef: { tableId: prTableId, rowId } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, output: { score: 42 } });

    const rows = await resultsFor(version.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ context: 'form', actor_id: SEED.users.carol, row_ref: { tableId: prTableId, rowId } });
    expect(rows[0].inputs_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('an archived row is not_found for run (human decision, PR #22); lookup by id still answers null', async () => {
    const { version } = await publishedConstant('archived_row_run');
    const made = await as('alice').post(`/v1/tables/${prTableId}/rows`).send({ values: { region: 'south', approval: 'review', amount: 1, vendor: fx.vendorIds.south1 } });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    const send = (bindings: unknown[]) =>
      as('carol').post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: version.id, bindings, context: 'form', rowRef: { tableId: prTableId, rowId: id } });
    expect((await send([{ name: 'row', kind: 'row' }])).status).toBe(200);
    expect((await as('alice').post(`/v1/tables/${prTableId}/rows/${id}/archive`)).status).toBeLessThan(300);
    for (const bindings of [[{ name: 'row', kind: 'row' }], []]) {
      const r = await send(bindings);
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    }
    const before = (await resultsFor(version.id)).length;
    expect(before).toBe(1); // the refused runs recorded nothing
    const l = await as('carol').post(`/v1/workspaces/${ws}/functions/run`).send({
      versionId: version.id,
      bindings: [{ name: 'v', kind: 'lookup', table: 'purchase_requests', column: 'id', expr: id }],
      context: 'form',
    });
    expect(l.status).toBe(200);
  });

  test('end to end: one published function, one row binding, a different result per user (real access)', async () => {
    const f = await create('who_sees_what');
    const d = await draftOf(f.id);
    const code = "(i) => ({ seen: Object.keys(i.row.values).sort(), amount: 'amount' in i.row.values ? i.row.values.amount : null, region: i.row.values.region })";
    await save(d.id, {
      code,
      tests: [{ name: 't', input: { row: { id: 'r', displayId: 'R-1', version: 1, values: { amount: 1, region: 'x' } } }, expect: { seen: ['amount', 'region'], amount: 1, region: 'x' } }],
    });
    const version = await publish(d.id);
    const run = (user: 'alice' | 'carol' | 'dave' | 'erin', id: string) =>
      as(user).post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: version.id, bindings: [{ name: 'row', kind: 'row' }], context: 'form', rowRef: { tableId: prTableId, rowId: id } });

    const owner = await run('alice', fx.prIds.south1);
    expect(owner.status).toBe(200);
    expect(owner.body).toMatchObject({ ok: true, output: { amount: 500, region: 'south' } });
    expect((owner.body.output.seen as string[])).toEqual(expect.arrayContaining(['amount', 'approval', 'region', 'vendor']));

    // dave has `amount` hidden: the function never sees it
    const analyst = await run('dave', fx.prIds.south1);
    expect(analyst.status).toBe(200);
    expect(analyst.body).toMatchObject({ ok: true, output: { amount: null, region: 'south' } });
    expect(analyst.body.output.seen).not.toContain('amount');

    // erin is scoped to region south: her own region's row reads in full, another region's row is 404
    const own = await run('erin', fx.prIds.south1);
    expect(own.body).toMatchObject({ ok: true, output: { amount: 500 } });
    const foreign = await run('erin', fx.prIds.north1);
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('not_found');
    expect((await run('alice', fx.prIds.north1)).body).toMatchObject({ ok: true, output: { amount: 700, region: 'north' } });

    // a query binding is per user too
    const g = await create('count_visible');
    const gd = await draftOf(g.id);
    await save(gd.id, { code: '(i) => ({ n: i.open.length })', tests: [{ name: 't', input: { open: [{}, {}] }, expect: { n: 2 } }] });
    const counter = await publish(gd.id);
    const count = async (user: 'alice' | 'erin') =>
      (await as(user).post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: counter.id, bindings: [{ name: 'open', kind: 'query', table: 'purchase_requests', limit: 100 }], context: 'form' })).body.output.n;
    expect(await count('alice')).toBe(5);
    expect(await count('erin')).toBe(3);

    const audited = await adminSql<{ actor_id: string }>(`select actor_id from public.function_results where function_version_id = $1 order by created_at`, [version.id]);
    expect(audited.map((r) => r.actor_id)).toEqual([SEED.users.alice, SEED.users.dave, SEED.users.erin, SEED.users.alice]);
  });

  test('function errors come back as ok:false with the code, and are still audited', async () => {
    const f = await create('boom_run');
    const d = await draftOf(f.id);
    await save(d.id, { code: '() => { throw new Error("boom") }', tests: [{ name: 't', input: {}, expect: { $error: 'function_error' } }] });
    const version = await publish(d.id);

    const r = await as('carol').post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: version.id, bindings: [], context: 'form' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: false, error: { code: 'function_error', message: 'boom' } });

    const rows = await resultsFor(version.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].context).toBe('form');
  });

  test('drafts and fixtures need manage_functions; fixture runs are not audited', async () => {
    const f = await create('guarded_run');
    const d = await draftOf(f.id); // never published: still status 'draft'

    const draftRun = await as('carol').post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: d.id, bindings: [], context: 'form' });
    expect(draftRun.status).toBe(403);
    expect(draftRun.body.code).toBe('missing_permission');

    await save(d.id, { code: '(i) => ({ score: i.vendor.rating * 10 })', tests: [{ name: 't', input: {}, fixtures: { vendor: { rating: 4 } }, expect: { score: 40 } }] });
    const version = await publish(d.id);

    // carol (plain member) may run the published version without fixtures...
    const plain = await as('carol').post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: version.id, bindings: [], context: 'form' });
    expect(plain.status).toBe(200);
    // ...but needs manage_functions to supply fixtures.
    const carolFixtures = await as('carol')
      .post(`/v1/workspaces/${ws}/functions/run`)
      .send({ versionId: version.id, bindings: [{ name: 'vendor', kind: 'lookup', table: 'no_such_table', column: 'id' }], fixtures: { vendor: { rating: 4 } }, context: 'form' });
    expect(carolFixtures.status).toBe(403);
    expect(carolFixtures.body.code).toBe('missing_permission');

    const before = await resultsFor(version.id);
    const aliceFixtures = await as('alice')
      .post(`/v1/workspaces/${ws}/functions/run`)
      .send({ versionId: version.id, bindings: [{ name: 'vendor', kind: 'lookup', table: 'no_such_table', column: 'id' }], fixtures: { vendor: { rating: 4 } }, context: 'form' });
    expect(aliceFixtures.status).toBe(200);
    expect(aliceFixtures.body).toMatchObject({ ok: true, output: { score: 40 } });
    const after = await resultsFor(version.id);
    // a fixture run is a preview, not a real execution: it must not add a function_results row (`plain`, above, did).
    expect(after).toHaveLength(before.length);
  });

  test('the request cannot carry an output (the server always computes)', async () => {
    const { version } = await publishedConstant('noout_run');
    const r = await as('carol').post(`/v1/workspaces/${ws}/functions/run`).send({ versionId: version.id, bindings: [], context: 'form', output: { score: 1 } });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
  });

  test('run/calls bindings with no fixture resolve to null, and an unreadable rowRef is 404 even with no matching binding', async () => {
    const f = await create('runcalls');
    const d = await draftOf(f.id);
    await save(d.id, { code: '(i) => ({ r: i.r ?? null, c: i.c ?? null })', tests: [{ name: 't', input: {}, expect: { r: null, c: null } }] });
    const version = await publish(d.id);
    const r = await as('carol')
      .post(`/v1/workspaces/${ws}/functions/run`)
      .send({ versionId: version.id, bindings: [{ name: 'r', kind: 'run' }, { name: 'c', kind: 'calls' }], context: 'form' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, output: { r: null, c: null } });

    const badRow = await as('carol')
      .post(`/v1/workspaces/${ws}/functions/run`)
      .send({ versionId: version.id, bindings: [], context: 'form', rowRef: { tableId: prTableId, rowId: '00000000-0000-0000-0000-000000000000' } });
    expect(badRow.status).toBe(404);
    expect(badRow.body.code).toBe('not_found');
  });

  test('an unknown version → 404 not_found', async () => {
    const r = await as('alice')
      .post(`/v1/workspaces/${ws}/functions/run`)
      .send({ versionId: '00000000-0000-7000-8000-000000000000', bindings: [], context: 'form' });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
    // A non-uuid versionId / rowRef ids are the same 404, not a Postgres cast error.
    for (const body of [
      { versionId: 'not-a-uuid', bindings: [], context: 'form' },
      { versionId: '00000000-0000-7000-8000-000000000000', bindings: [], context: 'form', rowRef: { tableId: 'x', rowId: 'y' } },
    ]) {
      const bad = await as('alice').post(`/v1/workspaces/${ws}/functions/run`).send(body);
      expect([bad.status, bad.body.code]).toEqual([404, 'not_found']);
    }
  });
});

describe('[functions] invoke and unwrapResult', () => {
  let t: TestApp;
  let ws: string;
  let svc: FunctionsService;
  const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
  let ctx: TenantContext;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    svc = t.app.get(FunctionsService);
    ctx = { workspaceId: ws, actor: alice, requestId: 'req-invoke' };
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const create = async (key: string) => (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key })).body as { id: string };
  const draftOf = async (fnId: string) => (await as('alice').post(`/v1/functions/${fnId}/draft`)).body as { id: string };
  const save = async (versionId: string, body: Partial<{ inputSchema: TypeSchema; outputSchema: TypeSchema; code: string; tests: unknown[] }>) => {
    const r = await as('alice')
      .put(`/v1/function-versions/${versionId}`)
      .send({ inputSchema: obj, outputSchema: obj, code: '(i) => ({})', tests: [], ...body });
    expect(r.status).toBe(200);
  };
  const publish = async (versionId: string) => {
    const r = await as('alice').post(`/v1/function-versions/${versionId}/publish`);
    expect(r.status).toBe(200);
  };

  test('invoke uses the pinned version even after a newer publish; a null versionId tracks the published one', async () => {
    const f = await create('pinned_invoke');
    const d1 = await draftOf(f.id);
    await save(d1.id, { code: '(i) => ({ score: 1 })', tests: [{ name: 't', input: {}, expect: { score: 1 } }] });
    await publish(d1.id);

    const pinnedRef: FunctionRef = { functionId: f.id, versionId: d1.id, bindings: [] };
    const nullRef: FunctionRef = { functionId: f.id, versionId: null, bindings: [] };
    await expect(svc.invoke(ctx, pinnedRef, { context: 'transform', env: {}, audit: false })).resolves.toMatchObject({ ok: true, output: { score: 1 } });
    await expect(svc.invoke(ctx, nullRef, { context: 'transform', env: {}, audit: false })).resolves.toMatchObject({ ok: true, output: { score: 1 } });

    const d2 = await draftOf(f.id);
    await save(d2.id, { code: '(i) => ({ score: 2 })', tests: [{ name: 't', input: {}, expect: { score: 2 } }] });
    await publish(d2.id);

    // pinned to d1: unaffected by d2's publish.
    await expect(svc.invoke(ctx, pinnedRef, { context: 'transform', env: {}, audit: false })).resolves.toMatchObject({ ok: true, output: { score: 1 } });
    // null: now tracks the newly published d2.
    await expect(svc.invoke(ctx, nullRef, { context: 'transform', env: {}, audit: false })).resolves.toMatchObject({ ok: true, output: { score: 2 } });
  });

  test('invoke propagates binding_limit and returns function_timeout as a result, not a rejection', async () => {
    const f = await create('limits_invoke');
    const d = await draftOf(f.id);
    await save(d.id, { code: '(i) => ({})', tests: [{ name: 't', input: {}, expect: {} }] });
    const manyBindings = Array.from({ length: 11 }, (_, i) => ({ name: `b${i}`, kind: 'lookup' as const, table: 'x', column: 'id' }));
    const busyRef: FunctionRef = { functionId: f.id, versionId: d.id, bindings: manyBindings };
    await expect(svc.invoke(ctx, busyRef, { context: 'transform', env: {}, audit: false })).rejects.toMatchObject({ code: 'binding_limit' });

    // Same draft, overwritten: >10 lookup/query bindings fails before any binding is resolved (binding-resolver.ts),
    // so it never reaches this (still-draft) version's code either way.
    await save(d.id, { code: '() => { while (true) {} }', tests: [{ name: 't', input: {}, expect: { $error: 'function_timeout' } }] });
    const timeoutRef: FunctionRef = { functionId: f.id, versionId: d.id, bindings: [] };
    await expect(svc.invoke(ctx, timeoutRef, { context: 'transform', env: {}, audit: false })).resolves.toMatchObject({ ok: false, error: { code: 'function_timeout' } });
  });

  test('invoke writes one function_results row by default, and none with audit: false', async () => {
    const f = await create('audit_invoke');
    const d = await draftOf(f.id);
    await save(d.id, { code: '(i) => ({ score: 9 })', tests: [{ name: 't', input: {}, expect: { score: 9 } }] });
    await publish(d.id);
    const ref: FunctionRef = { functionId: f.id, versionId: d.id, bindings: [] };

    await svc.invoke(ctx, ref, { context: 'post_action', env: {}, audit: false });
    expect(await adminSql(`select 1 from public.function_results where function_version_id = $1`, [d.id])).toHaveLength(0);

    await svc.invoke(ctx, ref, { context: 'post_action', env: {} });
    const rows = await adminSql<{ actor_id: string; run_id: string | null }>(`select actor_id, run_id from public.function_results where function_version_id = $1`, [d.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: SEED.users.alice, run_id: null });
  });
});
