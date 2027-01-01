// Track O Task 10: the `verification` server hook re-checks the logged integration call (six rules) at submission.
import { randomUUID } from 'node:crypto';
import type { FormDefinition, FormRoot } from '@wb/types';
import cases from '../../../../packages/forms/src/logic/cases.json';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { FormsService } from '../../src/modules/forms/forms.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeForm, makeWorkspace } from '../support/factories';
import { SEED } from '../support/tokens';

type Call = {
  id: string;
  workspace_id: string;
  connector_key: string;
  operation_key: string;
  actor_id: string;
  inputs: unknown;
  ok: boolean;
  status_code: number;
  age_minutes: number;
};
type Case = {
  name: string;
  server_only?: boolean;
  definition: FormDefinition;
  input: Record<string, unknown>;
  root: FormRoot;
  expect_errors: Record<string, string>;
  server_fixtures?: { calls: Call[] };
};
const CASES = (cases as unknown as Case[]).filter((c) => c.server_only && c.name.startsWith('verification '));

const user = (name: keyof typeof SEED.users, roles: string[]): Actor => ({ kind: 'user', userId: SEED.users[name], roles, attributes: {} });
const ctxOf = (ws: string, actor: Actor): TenantContext => ({ workspaceId: ws, actor, requestId: `req-${randomUUID().slice(0, 8)}` });
const FAILED = 'Verification failed. Verify again';

describe('[forms] verification re-check', () => {
  let t: TestApp;
  let forms: FormsService;
  let ws: string;
  let otherWs: string;
  const alice = user('alice', ['owner']);

  beforeAll(async () => {
    t = await createTestApp();
    forms = t.app.get(FormsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    otherWs = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  async function insertCall(c: Call, workspace = ws): Promise<void> {
    await adminSql(
      `insert into public.integration_calls (workspace_id, id, connector_key, operation_key, actor_id, context, inputs, ok, status_code, created_at)
       values ($1, $2, $3, $4, $5, 'verification', $6::jsonb, $7, $8, now() - make_interval(mins => $9::int))`,
      [workspace, c.id, c.connector_key, c.operation_key, c.actor_id, JSON.stringify(c.inputs), c.ok, c.status_code, c.age_minutes],
    );
  }
  async function submit(definition: FormDefinition, input: Record<string, unknown>, actor: Actor = alice) {
    const { versionId } = await makeForm(ws, { definition, publish: true });
    return forms.validateSubmission(ctxOf(ws, actor), versionId, input, {});
  }

  const DEF = (rules: Record<string, unknown> = {}): FormDefinition =>
    ({
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: [
        {
          id: 's1', title: 'S', description: null, columns: 1, visible_if: null,
          fields: [
            { key: 'dl_number', type: 'text' },
            { key: 'dob', type: 'date' },
            { key: 'dl_ok', type: 'verification', required: true, rules: { operation: 'mock.dl_verify', inputs: { dl_number: '{{form.dl_number}}', dob: '{{form.dob}}' }, ...rules } },
          ],
        },
      ],
      actions: [],
    }) as unknown as FormDefinition;
  const base = (id: string, over: Partial<Call> = {}): Call => ({
    id, workspace_id: ws, connector_key: 'mock', operation_key: 'dl_verify', actor_id: SEED.users.alice,
    inputs: { dob: '1990-01-01', dl_number: 'KA01' }, ok: true, status_code: 200, age_minutes: 1, ...over,
  });
  const values = (id: string, over: Record<string, unknown> = {}) => ({ dl_number: 'KA01', dob: '1990-01-01', dl_ok: { call_id: id, ok: true }, ...over });

  for (const c of CASES) {
    test(c.name, async () => {
      for (const call of c.server_fixtures?.calls ?? []) await insertCall({ ...call, workspace_id: ws });
      const r = await submit(c.definition, c.input);
      expect(r.errors).toEqual(c.expect_errors);
    });
  }

  test('accepts a matching call and stores {call_id, ok, at}', async () => {
    const id = randomUUID();
    await insertCall(base(id));
    const r = await submit(DEF(), values(id));
    expect(r.errors).toEqual({});
    const v = r.values.dl_ok as { call_id: string; ok: boolean; at: string };
    expect(v).toMatchObject({ call_id: id, ok: true });
    const [row] = await adminSql<{ at: string }>(`select created_at as at from public.integration_calls where workspace_id = $1 and id = $2`, [ws, id]);
    expect(Math.abs(new Date(v.at).getTime() - new Date(row.at).getTime())).toBeLessThan(2);
  });

  test('rejects a call of another workspace with the same message as any other failure', async () => {
    const id = randomUUID();
    await insertCall(base(id, { workspace_id: otherWs }), otherWs);
    expect((await submit(DEF(), values(id))).errors).toEqual({ dl_ok: FAILED });
  });

  test('rejects another operation, another actor and a failed call', async () => {
    const a = randomUUID(), b = randomUUID(), c = randomUUID();
    await insertCall(base(a, { operation_key: 'pan_verify' }));
    await insertCall(base(b, { actor_id: SEED.users.bob }));
    await insertCall(base(c, { ok: false }));
    for (const id of [a, b, c]) expect((await submit(DEF(), values(id))).errors).toEqual({ dl_ok: FAILED });
  });

  test('a stale call (1441 minutes) is expired, 1439 is fine, max_age_minutes is honoured', async () => {
    const old = randomUUID(), recent = randomUUID(), short = randomUUID();
    await insertCall(base(old, { age_minutes: 1441 }));
    await insertCall(base(recent, { age_minutes: 1439 }));
    await insertCall(base(short, { age_minutes: 90 }));
    expect((await submit(DEF(), values(old))).errors).toEqual({ dl_ok: 'Verification expired. Verify again' });
    expect((await submit(DEF(), values(recent))).errors).toEqual({});
    expect((await submit(DEF({ max_age_minutes: 60 }), values(short))).errors).toEqual({ dl_ok: 'Verification expired. Verify again' });
    expect((await submit(DEF({ max_age_minutes: 120 }), values(short))).errors).toEqual({});
  });

  test('changed inputs are rejected; key order of the logged inputs does not matter', async () => {
    const id = randomUUID();
    await insertCall(base(id));
    expect((await submit(DEF(), values(id, { dob: '1991-01-01' }))).errors).toEqual({ dl_ok: 'Values changed after verification. Verify again' });
    expect((await submit(DEF(), values(id))).errors).toEqual({});
  });

  test('a tampered value {ok:true} with a random or non-uuid call_id is rejected', async () => {
    expect((await submit(DEF(), values(randomUUID()))).errors).toEqual({ dl_ok: FAILED });
    expect((await submit(DEF(), values("x'; drop table integration_calls;--"))).errors).toEqual({ dl_ok: FAILED });
    expect((await submit(DEF(), { dl_number: 'KA01', dob: '1990-01-01', dl_ok: { ok: true } })).errors.dl_ok).toBeDefined();
  });

  test('replay: one actor reuses one call within max_age_minutes', async () => {
    const id = randomUUID();
    await insertCall(base(id));
    expect((await submit(DEF(), values(id))).errors).toEqual({});
    expect((await submit(DEF(), values(id))).errors).toEqual({});
  });

  test('inputs are compared after the read-only overlay: a forged read-only input cannot match', async () => {
    const id = randomUUID();
    await insertCall(base(id, { inputs: { dl_number: 'FORGED', dob: '1990-01-01' } }));
    const def = DEF();
    (def.sections[0].fields[0] as { read_only?: boolean; default?: unknown }).read_only = true;
    (def.sections[0].fields[0] as { default?: unknown }).default = 'KA01';
    const r = await submit(def, values(id, { dl_number: 'FORGED' }));
    expect(r.errors).toEqual({ dl_ok: 'Values changed after verification. Verify again' });
  });

  test('max_age_minutes up to the schema maximum is honoured (no silent cap)', async () => {
    const id = randomUUID();
    await insertCall(base(id, { age_minutes: 600000 }));
    expect((await submit(DEF({ max_age_minutes: 999999 }), values(id))).errors).toEqual({});
    expect((await submit(DEF({ max_age_minutes: 500000 }), values(id))).errors).toEqual({ dl_ok: 'Verification expired. Verify again' });
  });

  test('a submission without a user actor fails without a lookup', async () => {
    const id = randomUUID();
    await insertCall(base(id));
    const spy = jest.spyOn(t.app.get(DbService), 'withTenant');
    const before = spy.mock.calls.length;
    const { versionId } = await makeForm(ws, { definition: DEF(), publish: true });
    const r = await forms.validateSubmission(ctxOf(ws, { kind: 'system', userId: null, roles: [], attributes: {} }), versionId, values(id), {});
    const during = spy.mock.calls.length - before;
    spy.mockRestore();
    expect(r.errors).toEqual({ dl_ok: FAILED });
    expect(during).toBeLessThanOrEqual(1); // the version load only; the verification hook adds none
  });

  test('a verification field in a group row compares {{item.x}} inputs per row', async () => {
    const a = randomUUID(), b = randomUUID();
    await insertCall(base(a, { inputs: { code: 'A1' } }));
    await insertCall(base(b, { inputs: { code: 'B2' } }));
    const def = {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Submit', layout: 'single' },
      sections: [{ id: 's1', title: 'S', description: null, columns: 1, visible_if: null, fields: [
        { key: 'lines', type: 'group', fields: [
          { key: 'code', type: 'text' },
          { key: 'ok', type: 'verification', rules: { operation: 'mock.dl_verify', inputs: { code: '{{item.code}}' } } },
        ] },
      ] }],
      actions: [],
    } as unknown as FormDefinition;
    const good = await submit(def, { lines: [{ code: 'A1', ok: { call_id: a, ok: true } }, { code: 'B2', ok: { call_id: b, ok: true } }] });
    expect(good.errors).toEqual({});
    const swapped = await submit(def, { lines: [{ code: 'A1', ok: { call_id: a, ok: true } }, { code: 'A1', ok: { call_id: b, ok: true } }] });
    expect(swapped.errors).toEqual({ 'lines.1.ok': 'Values changed after verification. Verify again' });
  });
});
