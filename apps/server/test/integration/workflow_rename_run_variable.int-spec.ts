import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';

// SP3-00 R2c: renaming a run variable (a key of the draft's runVariablesSchema, read as run.context.<key>) rewrites the references to it
// in the draft only. Tags `[engine]`, `[security]`.

jest.setTimeout(90_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const q = <T extends object>(sql: string, p: unknown[]) => adminSql<T>(sql, p);
const schema = (...keys: string[]) => ({ type: 'object', properties: Object.fromEntries(keys.map((k) => [k, { type: 'number' }])), required: [keys[0]] });
const url = (v: string, name: string) => `/v1/workflow-versions/${v}/run-variables/${name}/rename`;

let ws: string;
let wf: WorkflowFixture;
let draftId: string;
const tx = (key: string) => q<Record<string, unknown>>(`select * from public.transitions where workspace_id = $1 and version_id = $2 and key = $3`, [ws, draftId, key]).then((r) => r[0]!);

async function newDraft(w: WorkflowFixture): Promise<string> {
  const d = await as('alice').post(`/v1/workflows/${w.id}/draft`);
  expect(d.status).toBe(200);
  return (d.body as { id: string }).id;
}

beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  wf = await makeWorkflowFixture(ws, {
    status: 'published',
    states: ['a', 'b'],
    transitions: [{ key: 'go', allowedRoles: ['member'], from: 'a', to: 'b' }],
  });
  draftId = await newDraft(wf);
  await q(`update public.workflow_versions set run_variables_schema = $3::jsonb where workspace_id = $1 and id = $2`, [ws, draftId, JSON.stringify(schema('amount', 'amount_due', 'note'))]);
  await q(`update public.workflow_versions set run_variables_schema = $3::jsonb where workspace_id = $1 and id = $2`, [ws, wf.versionId, JSON.stringify(schema('amount'))]);
});

describe('[engine] renaming a run variable', () => {
  test('rewrites every reference kind in the draft, renames required too, and leaves amount_due and the published version alone', async () => {
    const refs = {
      checks: [{ key: 'c', label: 'c', severity: 'block', message: 'm', rule: { '>': [{ var: 'run.context.amount' }, { var: ['run.context.amount_due', 0] }] } }],
      mappings: { total: { run: 'amount' }, due: { run: 'amount_due' } },
      commit_effects: [{ key: 'e', kind: 'notify', title: 'Paid {{run.context.amount}}', body: 'due {{ run.context.amount_due }}' }],
    };
    await q(`update public.transitions set checks = $3::jsonb, mappings = $4::jsonb, commit_effects = $5::jsonb, condition = $6::jsonb where workspace_id = $1 and version_id = $2 and key = 'go'`, [
      ws, draftId, JSON.stringify(refs.checks), JSON.stringify(refs.mappings), JSON.stringify(refs.commit_effects), JSON.stringify({ '>': [{ var: 'run.context.amount.value' }, 1] }),
    ]);
    await q(`update public.workflow_versions set start_checks = $3::jsonb, start_effects = $4::jsonb where workspace_id = $1 and id = $2`, [
      ws, draftId, JSON.stringify([{ key: 's', condition: { var: 'run.context.amount' } }]), JSON.stringify([{ key: 'x', kind: 'notify', title: '{{run.context.amount}}' }]),
    ]);
    await q(`insert into public.emitters (workspace_id, version_id, emit_on, target, config, payload_mapping, write_back, condition) values ($1, $2, 'state_entered', 'event', $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb)`, [
      ws, draftId, JSON.stringify({ body: '{{run.context.amount}}' }), JSON.stringify({ n: '$.run.context.amount' }), JSON.stringify({ x: { run: 'context.amount' } }), JSON.stringify({ var: 'run.context.amount' }),
    ]);
    const published = await q<{ checks: unknown }>(`select checks from public.transitions where workspace_id = $1 and version_id = $2`, [ws, wf.versionId]);

    const r = await as('alice').post(url(draftId, 'amount')).send({ key: 'total' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: draftId, key: 'total', previousKey: 'amount', dryRun: false, kept: {} });
    expect(r.body.rewritten).toMatchObject({ schema: 1, transitions: 1, emitters: 1, startChecks: 1, startEffects: 1 });

    const row = await tx('go');
    expect(JSON.stringify(row.checks)).toContain('run.context.total');
    expect(JSON.stringify(row.checks)).toContain('run.context.amount_due');
    expect(JSON.stringify(row.checks)).not.toContain('run.context.amount"');
    expect(row.mappings).toEqual({ total: { run: 'total' }, due: { run: 'amount_due' } });
    expect(JSON.stringify(row.commit_effects)).toContain('Paid {{run.context.total}}');
    expect(JSON.stringify(row.commit_effects)).toContain('due {{ run.context.amount_due }}');
    expect(row.condition).toEqual({ '>': [{ var: 'run.context.total.value' }, 1] });
    const v = (await q<{ s: unknown; sc: unknown; se: unknown }>(`select run_variables_schema s, start_checks sc, start_effects se from public.workflow_versions where workspace_id = $1 and id = $2`, [ws, draftId]))[0]!;
    expect(Object.keys((v.s as { properties: object }).properties).sort()).toEqual(['amount_due', 'note', 'total']);
    expect((v.s as { required: string[] }).required).toEqual(['total']);
    expect(JSON.stringify(v.sc)).toContain('run.context.total');
    expect(JSON.stringify(v.se)).toContain('{{run.context.total}}');
    const em = (await q<{ config: unknown; payload_mapping: unknown; write_back: unknown; condition: unknown }>(`select config, payload_mapping, write_back, condition from public.emitters where workspace_id = $1 and version_id = $2`, [ws, draftId]))[0]!;
    expect(em).toEqual({ config: { body: '{{run.context.total}}' }, payload_mapping: { n: '$.run.context.total' }, write_back: { x: { run: 'context.total' } }, condition: { var: 'run.context.total' } });
    // the published version is untouched
    expect(await q(`select checks from public.transitions where workspace_id = $1 and version_id = $2`, [ws, wf.versionId])).toEqual(published);
    expect(((await q<{ s: { properties: object } }>(`select run_variables_schema s from public.workflow_versions where workspace_id = $1 and id = $2`, [ws, wf.versionId]))[0]!.s).properties).toHaveProperty('amount');
  });

  test('a same-named key in another workflow is untouched', async () => {
    const other = await makeWorkflowFixture(ws, { status: 'published', states: ['a', 'b'], transitions: [{ key: 'go', allowedRoles: ['member'], from: 'a', to: 'b' }] });
    const od = await newDraft(other);
    await q(`update public.workflow_versions set run_variables_schema = $3::jsonb, start_checks = $4::jsonb where workspace_id = $1 and id = $2`, [ws, od, JSON.stringify(schema('amount')), JSON.stringify([{ key: 's', condition: { var: 'run.context.amount' } }])]);
    const r = await as('alice').post(url(draftId, 'amount')).send({ key: 'total' });
    expect(r.status).toBe(200);
    const o = (await q<{ s: { properties: object }; sc: unknown }>(`select run_variables_schema s, start_checks sc from public.workflow_versions where workspace_id = $1 and id = $2`, [ws, od]))[0]!;
    expect(Object.keys(o.s.properties)).toEqual(['amount']);
    expect(JSON.stringify(o.sc)).toContain('run.context.amount');
  });

  test('dryRun reports the same counts and writes nothing', async () => {
    await q(`update public.transitions set condition = $3::jsonb where workspace_id = $1 and version_id = $2 and key = 'go'`, [ws, draftId, JSON.stringify({ var: 'run.context.amount' })]);
    const dry = await as('alice').post(url(draftId, 'amount')).send({ key: 'total', dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true, rewritten: { schema: 1, transitions: 1 } });
    expect((await tx('go')).condition).toEqual({ var: 'run.context.amount' });
    expect(Object.keys((await q<{ s: { properties: object } }>(`select run_variables_schema s from public.workflow_versions where workspace_id = $1 and id = $2`, [ws, draftId]))[0]!.s.properties).sort()).toEqual(['amount', 'amount_due', 'note']);
    const real = await as('alice').post(url(draftId, 'amount')).send({ key: 'total' });
    expect({ ...(dry.body as object), dryRun: false }).toEqual(real.body);
  });

  test('refusals: same key, a bad key, a clash, an unknown variable, an unknown version, a published version', async () => {
    expect((await as('alice').post(url(draftId, 'amount')).send({ key: 'amount' })).status).toBe(422);
    expect((await as('alice').post(url(draftId, 'amount')).send({ key: 'has space' })).status).toBe(422);
    expect((await as('alice').post(url(draftId, 'amount')).send({ key: '1x' })).status).toBe(422);
    const clash = await as('alice').post(url(draftId, 'amount')).send({ key: 'note' });
    expect(clash.status).toBe(409);
    expect(clash.body).toMatchObject({ code: 'duplicate_key' });
    expect((await as('alice').post(url(draftId, 'nope')).send({ key: 'x' })).status).toBe(404);
    expect((await as('alice').post(url(uuidv7(), 'amount')).send({ key: 'x' })).status).toBe(404);
    const locked = await as('alice').post(url(wf.versionId, 'amount')).send({ key: 'total' });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ code: 'workflow_locked' });
  });

  test('[security] only a designer may rename, and a dryRun is no way around that', async () => {
    for (const body of [{ key: 'total' }, { key: 'total', dryRun: true }]) {
      expect([403, 404]).toContain((await as('bob').post(url(draftId, 'amount')).send(body)).status);
    }
    expect(Object.keys((await q<{ s: { properties: object } }>(`select run_variables_schema s from public.workflow_versions where workspace_id = $1 and id = $2`, [ws, draftId]))[0]!.s.properties)).toContain('amount');
  });

  test('references the rename cannot follow are counted under kept: input fields filling the variable by name, function run bindings, form prefills', async () => {
    const field = { type: 'object', 'x-wb-type': 'object', properties: { amount: { type: 'number', 'x-wb-type': 'number' } } };
    await q(`update public.workflow_versions set input_schema = $3::jsonb where workspace_id = $1 and id = $2`, [ws, draftId, JSON.stringify(field)]);
    await q(`update public.transitions set input_schema = $3::jsonb, checks = $4::jsonb where workspace_id = $1 and version_id = $2 and key = 'go'`, [
      ws, draftId, JSON.stringify(field),
      JSON.stringify([{ key: 'f', label: 'f', severity: 'block', message: 'm', function: { functionId: uuidv7(), versionId: null, bindings: [{ name: 'r', kind: 'run' }] } }]),
    ]);
    const [form] = await q<{ id: string }>(`insert into public.forms (workspace_id, key, name) values ($1, 'rv_form', 'Rv') returning id`, [ws]);
    await q(`insert into public.form_versions (workspace_id, form_id, version, status, definition) values ($1, $2, 1, 'draft', $3::jsonb)`, [
      ws, form!.id, JSON.stringify({ schema_version: 3, fields: [{ key: 'amount', type: 'number', prefill: '$.run.context.amount' }] }),
    ]);
    await q(`update public.transitions set form_id = $3 where workspace_id = $1 and version_id = $2 and key = 'go'`, [ws, draftId, form!.id]);
    const r = await as('alice').post(url(draftId, 'amount')).send({ key: 'total', dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body.kept).toEqual({ inputFields: 3, functionBindings: 1, forms: 1 });
    // a transition input field with an explicit mapping is not a by-name fill, and its {run} target is rewritten
    await q(`update public.transitions set mappings = $3::jsonb where workspace_id = $1 and version_id = $2 and key = 'go'`, [ws, draftId, JSON.stringify({ amount: { run: 'amount' } })]);
    const again = await as('alice').post(url(draftId, 'amount')).send({ key: 'total', dryRun: true });
    expect(again.body.kept).toEqual({ inputFields: 2, functionBindings: 1, forms: 1 });
    expect(again.body.rewritten).toMatchObject({ transitions: 1 });
  });

  test('an emitter that sends the whole run context follows with {{payload.x}}; one with its own payload mapping does not; emitters.transform is walked', async () => {
    await q(`insert into public.emitters (workspace_id, version_id, emit_on, target, config) values ($1, $2, 'state_entered', 'notify', $3::jsonb)`, [ws, draftId, JSON.stringify({ body: 'Paid {{payload.amount}} of {{payload.amount_due}}' })]);
    await q(`insert into public.emitters (workspace_id, version_id, emit_on, target, config, payload_mapping) values ($1, $2, 'state_entered', 'notify', $3::jsonb, $4::jsonb)`, [
      ws, draftId, JSON.stringify({ body: 'Own {{payload.amount}}' }), JSON.stringify({ amount: '$.row.x' }),
    ]);
    await q(`insert into public.emitters (workspace_id, version_id, emit_on, target, transform) values ($1, $2, 'state_entered', 'event', $3::jsonb)`, [
      ws, draftId, JSON.stringify({ functionId: uuidv7(), versionId: null, bindings: [{ name: 'x', kind: 'expr', expr: '{{run.context.amount}}' }] }),
    ]);
    const r = await as('alice').post(url(draftId, 'amount')).send({ key: 'total' });
    expect(r.status).toBe(200);
    expect(r.body.rewritten).toMatchObject({ emitters: 2 });
    expect(r.body.kept).toEqual({ defaultPayloadEmitters: 2 });
    const rows = await q<{ config: { body?: string }; transform: unknown }>(`select config, transform from public.emitters where workspace_id = $1 and version_id = $2 order by created_at, id`, [ws, draftId]);
    const bodies = rows.map((x) => x.config.body).filter(Boolean).sort();
    expect(bodies).toEqual(['Own {{payload.amount}}', 'Paid {{payload.total}} of {{payload.amount_due}}']);
    expect(JSON.stringify(rows.map((x) => x.transform))).toContain('{{run.context.total}}');
  });

  test('a variable named run or context cannot be declared or renamed to; another workspace\'s version is not found', async () => {
    for (const name of ['run', 'context']) {
      expect((await as('alice').post(url(draftId, 'amount')).send({ key: name })).status).toBe(422);
      const patch = await as('alice').patch(`/v1/workflow-versions/${draftId}`).send({ runVariablesSchema: { type: 'object', 'x-wb-type': 'object', properties: { [name]: { type: 'string', 'x-wb-type': 'text' } } } });
      expect(patch.status).toBe(422);
    }
    const other = (await makeWorkspace('bob')).id;
    const foreign = await makeWorkflowFixture(other, { status: 'published', states: ['a', 'b'], transitions: [{ key: 'go', allowedRoles: ['member'], from: 'a', to: 'b' }] });
    expect([403, 404]).toContain((await as('alice').post(url(foreign.versionId, 'amount')).send({ key: 'total' })).status);
  });

  describe('audit and locking (R2d)', () => {
    const audits = () => q<{ data: Record<string, unknown>; actor_id: string | null; target_type: string }>(`select data, actor_id, target_type from public.audit_log where workspace_id = $1 and action = 'workflow.run_variable_renamed' and target_id = $2 order by created_at`, [ws, draftId]);

    test('a real rename writes one audit row with the keys and counts, never values or text', async () => {
      await q(`update public.transitions set checks = $3::jsonb where workspace_id = $1 and version_id = $2 and key = 'go'`, [
        ws, draftId, JSON.stringify([{ key: 'c', label: 'c', severity: 'block', message: 'SECRET-MESSAGE-TEXT', rule: { var: 'run.context.amount' } }]),
      ]);
      expect(await audits()).toEqual([]);
      const r = await as('alice').post(url(draftId, 'amount')).send({ key: 'total' });
      expect(r.status).toBe(200);
      const rows = await audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.target_type).toBe('workflow_version');
      expect(rows[0]!.actor_id).not.toBeNull();
      expect(rows[0]!.data).toEqual({ workflowId: wf.id, version: 2, from: 'amount', to: 'total', rewritten: r.body.rewritten, kept: r.body.kept });
      expect(JSON.stringify(rows[0]!.data)).not.toContain('SECRET-MESSAGE-TEXT');
    });

    test('a dry run, a refused rename, a published version and a non-designer write no audit row', async () => {
      await as('alice').post(url(draftId, 'amount')).send({ key: 'total', dryRun: true });
      await as('alice').post(url(draftId, 'amount')).send({ key: 'note' });
      await as('alice').post(url(draftId, 'amount')).send({ key: 'run' });
      await as('alice').post(url(draftId, 'nope')).send({ key: 'x' });
      await as('alice').post(url(wf.versionId, 'amount')).send({ key: 'total' });
      await as('bob').post(url(draftId, 'amount')).send({ key: 'total' });
      expect(await q(`select 1 from public.audit_log where workspace_id = $1 and action = 'workflow.run_variable_renamed'`, [ws])).toEqual([]);
    });

    test('the rename waits for a transaction that holds the draft version row, then works on what it wrote', async () => {
      const holder = await adminClient();
      try {
        await holder.query('begin');
        await holder.query(`select 1 from public.workflow_versions where workspace_id = $1 and id = $2 for update`, [ws, draftId]);
        let settled = false;
        const pending = as('alice').post(url(draftId, 'amount')).send({ key: 'total' }).then((res) => {
          settled = true;
          return res;
        });
        await new Promise((resolve) => setTimeout(resolve, 800));
        // blocked by the row lock: without it the rename would have answered within the wait
        expect(settled).toBe(false);
        // the holder adds a variable; a rename that had read the schema before the lock would write it back without 'late'
        await holder.query(`update public.workflow_versions set run_variables_schema = $3::jsonb where workspace_id = $1 and id = $2`, [ws, draftId, JSON.stringify(schema('amount', 'amount_due', 'note', 'late'))]);
        await holder.query('commit');
        const res = await pending;
        expect(res.status).toBe(200);
      } finally {
        await holder.query('rollback').catch(() => undefined);
        holder.release();
      }
      const keys = Object.keys((await q<{ s: { properties: object } }>(`select run_variables_schema s from public.workflow_versions where workspace_id = $1 and id = $2`, [ws, draftId]))[0]!.s.properties).sort();
      expect(keys).toEqual(['amount_due', 'late', 'note', 'total']);
    });
  });
});
