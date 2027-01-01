// CE-L1 slice 5a: the `ledger_post` commit effect's definition. It is validated at design time, publishing (or saving a live
// binding with) one needs the `ledger_post` permission and is audited. (The runtime is `ledger_post_effect.int-spec.ts`.)
import type { CommitEffect } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const post = (over: Record<string, unknown> = {}, key = 'p'): CommitEffect =>
  ({
    key,
    kind: 'ledger_post',
    table: '',
    ledger: { lines: [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: 'shop', bucket: 'available', amount: '500' }], ...over },
  }) as CommitEffect;

describe('[integrations] ledger_post effect: definition, publish permission, audit', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let n = 0;
  const audit = (action: string) =>
    adminSql<{ data: Record<string, any>; target_id: string }>(`select data, target_id from audit_log where workspace_id = $1 and action = $2 order by created_at, id`, [ws, action]);
  const codes = (r: { body: { details?: { problems?: { code: string }[] } } }): string[] => (r.body.details?.problems ?? []).map((x) => x.code);

  /** A standalone workflow with one `go` transition carrying `effects`, left as a draft. */
  const draft = async (effects: CommitEffect[], user: 'alice' | 'bob' = 'alice'): Promise<string> => {
    const w = await as(user).post(`/v1/workspaces/${ws}/workflows`).send({ key: `lp_${++n}`, name: 'lp' });
    expect(w.status).toBeLessThan(300);
    const versionId = (w.body as { versions: { id: string; status: string }[] }).versions.find((v) => v.status === 'draft')!.id;
    const g = (await as(user).get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
    for (const s of g.states) expect((await as(user).delete(`/v1/states/${s.id}`)).status).toBeLessThan(300);
    for (const s of [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }]) {
      expect((await as(user).post(`/v1/workflow-versions/${versionId}/states`).send(s)).status).toBeLessThan(300);
    }
    const tr = await as(user).post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done', commitEffects: effects });
    expect([tr.status, tr.body.code]).toEqual([201, undefined]);
    return versionId;
  };
  const publish = (versionId: string, user: 'alice' | 'bob' = 'alice') => as(user).post(`/v1/workflow-versions/${versionId}/publish`);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    other = (await makeWorkspace('zed')).id;
    // bob designs and publishes workflows and binds tables, but holds no ledger_post
    await grantPermissionRole(ws, 'bob', 'designer', ['design_workflows', 'publish_workflows', 'manage_tables']);
    for (const w of [ws, other]) {
      await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available'),($1,'held','Held'),($1,'down_payment','Down payment')`, [w]);
      await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,'cust','Cust'),($1,'shop','Shop')`, [w]);
      await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'@clearing','Clearing',true)`, [w]);
    }
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, archived_at) values ($1,'old','Old', now())`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('publishing without the ledger_post permission is 403 and publishes nothing', async () => {
    const v = await draft([post()], 'bob');
    const r = await publish(v, 'bob');
    expect(r).toMatchObject({ status: 403, body: { code: 'missing_permission', details: { permission: 'ledger_post' } } });
    expect((await adminSql<{ status: string }>(`select status from workflow_versions where id = $1`, [v]))[0].status).toBe('draft');
    expect(await audit('workflow.ledger_post')).toHaveLength(0);
  });

  test('PAY-GAP-5b F2: publishing a down payment effect without the ledger_post grant is 403 and publishes nothing', async () => {
    const dp = post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: 'cust', bucket: 'down_payment', amount: '500' }] }, 'dp');
    const v = await draft([dp], 'bob');
    const r = await publish(v, 'bob');
    expect(r).toMatchObject({ status: 403, body: { code: 'missing_permission', details: { permission: 'ledger_post' } } });
    expect((await adminSql<{ status: string }>(`select status from workflow_versions where id = $1`, [v]))[0].status).toBe('draft');
    expect((await audit('workflow.ledger_post')).filter((a) => a.target_id === v)).toHaveLength(0);
  });

  test('the permission is checked before the definition, so a caller without it learns nothing from the problems', async () => {
    const v = await draft([post({ lines: [{ account: 'cust', bucket: 'nope', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] })], 'bob');
    expect((await publish(v, 'bob')).status).toBe(403);
  });

  test('a workflow without a ledger_post effect still publishes for the same caller', async () => {
    const v = await draft([], 'bob');
    expect((await publish(v, 'bob')).status).toBeLessThan(300);
  });

  test('a caller with the permission publishes; the audit names the effect, its literal accounts and buckets', async () => {
    const v = await draft([post({ ensureAccounts: true, lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop:{{row.id}}', bucket: 'held', amount: '5' }] })]);
    const r = await publish(v);
    expect(r.status).toBeLessThan(300);
    const rows = (await audit('workflow.ledger_post')).filter((a) => a.target_id === v);
    expect(rows).toHaveLength(1);
    expect(rows[0].data.effects).toEqual([{ transitionKey: 'go', effectKey: 'p', accounts: ['cust'], buckets: ['available', 'held'], ensureAccounts: true, kind: 'posting' }]);
  });

  test('a transfer and a down payment publish; the audit facts carry the kind', async () => {
    const dp = post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: 'cust', bucket: 'down_payment', amount: '500' }] }, 'dp');
    const tf = post({ kind: 'transfer', lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'held', amount: '5' }] }, 'tf');
    const v = await draft([tf, dp]);
    expect((await publish(v)).status).toBeLessThan(300);
    const rows = (await audit('workflow.ledger_post')).filter((a) => a.target_id === v);
    expect(rows[0].data.effects.map((e: { effectKey: string; kind: string }) => [e.effectKey, e.kind])).toEqual([['tf', 'transfer'], ['dp', 'down_payment']]);
  });

  test('a granted member can publish', async () => {
    await grantPermissionRole(ws, 'bob', 'poster', ['ledger_post']);
    const v = await draft([post()], 'bob');
    expect((await publish(v, 'bob')).status).toBeLessThan(300);
  });

  test('definition problems refuse the publish with 422 and their codes', async () => {
    const cases: [string, CommitEffect[]][] = [
      ['ledger_bucket_unknown', [post({ lines: [{ account: 'cust', bucket: 'nope', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] })]],
      ['ledger_bucket_archived', [post({ lines: [{ account: 'cust', bucket: 'old', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] })]],
      ['ledger_account_unknown', [post({ lines: [{ account: 'ghost', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] })]],
      ['ledger_unbalanced', [post({ lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '4' }] })]],
      ['ledger_amount', [post({ lines: [{ account: 'cust', bucket: 'available', amount: '-5.5' }, { account: 'shop', bucket: 'available', amount: '5.5' }] })]],
      ['ledger_key_not_unique', [post({ key: '{{now}}' })]],
      ['ledger_account_system', [post({ lines: [{ account: '@{{row.x}}', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] })]],
      ['ledger_key_duplicate', [post({ key: 'k' }, 'p'), post({ key: 'k' }, 'p2')]],
      ['ledger_key_reserved', [post({ key: 'open:{{move_id}}' })]],
      ['ledger_down_payment_shape', [post({ kind: 'down_payment' })]],
      ['ledger_down_payment_shape', [post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '500' }, { account: 'cust', bucket: 'down_payment', amount: '-500' }] })]],
      ['ledger_down_payment_shape', [post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: '@clearing', bucket: 'down_payment', amount: '500' }] })]],
      ['ledger_down_payment_shape', [post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '500' }, { account: 'cust:{{row.id}}', bucket: 'down_payment', amount: '-500' }] })]],
      ['ledger_account_system', [post({ kind: 'down_payment', ensureAccounts: true, lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: 'cust', bucket: 'down_payment', amount: '500' }] })]],
      ['ledger_unbalanced', [post({ kind: 'transfer', lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop', bucket: 'held', amount: '4' }] })]],
      ['ledger_post_order', [post(), { key: 'c', kind: 'create_row', table: '00000000-0000-0000-0000-000000000000', values: {} } as CommitEffect]],
    ];
    for (const [code, effects] of cases) {
      const r = await publish(await draft(effects));
      expect([code, r.status, codes(r).includes(code)]).toEqual([code, 422, true]);
    }
  });

  test('PAY-GAP-5b F1: the valid neighbours of the two refused down payments still publish', async () => {
    const ok = [
      post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: 'cust', bucket: 'down_payment', amount: '500' }] }, 'a'),
      post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-500' }, { account: 'cust:{{row.id}}', bucket: 'down_payment', amount: '500' }] }, 'b'),
      post({ kind: 'down_payment', lines: [{ account: '@clearing', bucket: 'down_payment', amount: '-800' }, { account: 'a:{{row.id}}', bucket: 'down_payment', amount: '500' }, { account: 'cust', bucket: 'down_payment', amount: '300' }] }, 'd'),
      post({ ensureAccounts: true, lines: [{ account: 'cust', bucket: 'available', amount: '-5' }, { account: 'shop:{{row.id}}', bucket: 'available', amount: '5' }] }, 'c'),
    ];
    for (const e of ok) expect((await publish(await draft([e]))).status).toBeLessThan(300);
  });

  test('another workspace\'s buckets and accounts are not visible to the check', async () => {
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'zed_only','Z')`, [other]);
    const r = await publish(await draft([post({ lines: [{ account: 'cust', bucket: 'zed_only', amount: '-5' }, { account: 'shop', bucket: 'available', amount: '5' }] })]));
    expect([r.status, codes(r).includes('ledger_bucket_unknown')]).toEqual([422, true]);
  });

  describe('a live binding with start effects', () => {
    test('creating or updating one with a ledger_post needs the permission, and is audited', async () => {
      await adminSql(`update workspace_members set role_keys = array_remove(role_keys, 'poster') where workspace_id = $1`, [ws]);
      const tbl = (await makeTable(ws, 'alice', `lp_tbl_${++n}`, [colReq('text', { key: 'code' })])).id;
      const body = (key: string, effects: CommitEffect[]) => ({ workflowKey: key, workflowName: key, statusColumn: { key: 'st', label: 'St' }, startPolicy: 'manual', restartPolicy: 'never', startEffects: effects });
      expect(await as('bob').post(`/v1/tables/${tbl}/workflows`).send(body(`lpb_${++n}`, [post()]))).toMatchObject({ status: 403, body: { code: 'missing_permission', details: { permission: 'ledger_post' } } });
      const made = await as('alice').post(`/v1/tables/${tbl}/workflows`).send(body(`lpb_${++n}`, [post()]));
      expect(made.status).toBe(201);
      const id = (made.body as { id: string }).id;
      expect(await as('bob').patch(`/v1/table-workflows/${id}`).send({ startEffects: [post({}, 'q')] })).toMatchObject({ status: 403 });
      // clearing them needs nothing special
      expect((await as('bob').patch(`/v1/table-workflows/${id}`).send({ startEffects: [] })).status).toBeLessThan(300);
      expect((await as('alice').patch(`/v1/table-workflows/${id}`).send({ startEffects: [post({}, 'q')] })).status).toBeLessThan(300);
      const rows = (await audit('workflow.ledger_post')).filter((a) => a.target_id === id);
      expect(rows.map((r) => r.data.effects[0].effectKey)).toEqual(['p', 'q']);
    });
  });
});
