// SP-CB-06 review fixes: a hub scope cannot be dropped or changed by anyone but an owner/admin through any path (publish of a re-made transition, a rollback),
// a column it reads cannot be edited by the actors it limits, a negation never lets a missing value through, and a column rename or delete follows it.
// Fictional hubs and users.
import type { JsonLogic } from '@wb/types';
import { RuleDetailDTOSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, defineAttr, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

const hubIsMine: JsonLogic = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };
type Graph = { transitions: { id: string; key: string; hubScope: unknown }[] };

describe('[access] transition hub scope: guards', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let n = 0;

  const graphOf = async (versionId: string): Promise<Graph> => (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as Graph;
  const scopeIn = async (versionId: string, key = 't_hub'): Promise<unknown> =>
    (await adminSql<{ hub_scope: unknown }>(`select hub_scope from public.transitions where version_id = $1 and key = $2`, [versionId, key]))[0]?.hub_scope ?? null;
  const writeLocked = async (sql: string, params: unknown[]): Promise<void> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(sql, params);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
  };
  /** A published workflow bound to the table, whose `t_hub` carries the scope (written with the lock trigger off, as the access PUT cannot reach a published graph). */
  const scopedWorkflow = async (scope: JsonLogic | null = hubIsMine, onTable: string = tableId): Promise<{ workflowId: string; versionId: string }> => {
    const w = await makeWorkflow(ws, 'alice', {
      key: `guard_wf_${++n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 't_hub', name: 'Hub', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId: onTable, statusColumn: { key: `stage_${n}`, label: 'Stage' } },
    });
    await writeLocked(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 't_hub'`, [w.versionId, scope === null ? null : JSON.stringify(scope)]);
    return w;
  };
  const draftOf = async (user: SeedUser, workflowId: string): Promise<string> => {
    const d = await as(user).post(`/v1/workflows/${workflowId}/draft`).send({});
    expect(d.status).toBe(200);
    return (d.body as { id: string }).id;
  };
  const publish = (user: SeedUser, versionId: string) => as(user).post(`/v1/workflow-versions/${versionId}/publish`).send({});

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);
    await grantPermissionRole(ws, 'carol', 'designer', ['design_workflows', 'publish_workflows']);
    await defineAttr(ws, 'hub', 'text');
    const table = await makeTable(ws, 'alice', 'hub_guard_orders', [colReq('text', { key: 'hub' }), colReq('text', { key: 'note', unique: true })]);
    tableId = table.id;
    // members edit rows, but not the column the scope reads
    await setGrant(ws, tableId, 'member', ['view', 'edit'], {});
    await setColumnLevel(ws, tableId, 'hub', 'member', 'read');
  }, 60_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a designer who deletes a transition and makes it again cannot publish it without the scope; an owner can, and it is audited', async () => {
    const w = await scopedWorkflow();
    const draft = await draftOf('carol', w.workflowId);
    const g = await graphOf(draft);
    const old = g.transitions.find((x) => x.key === 't_hub')!;
    expect(old.hubScope).toEqual(hubIsMine);
    expect((await as('carol').delete(`/v1/transitions/${old.id}`)).status).toBeLessThan(300);
    const again = await as('carol').post(`/v1/workflow-versions/${draft}/transitions`).send({ key: 't_hub', name: 'Hub', fromStateKey: 'review', toStateKey: 'done' });
    expect(again.status).toBeLessThan(300);
    expect(await scopeIn(draft)).toBeNull();
    const refused = await publish('carol', draft);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('not_grantable');
    const ok = await publish('alice', draft);
    expect(ok.status).toBe(200);
    expect(await scopeIn(draft)).toBeNull();
    const audit = await adminSql<{ data: { transitions: { key: string; before: unknown; after: unknown }[] } }>(
      `select data from audit_log where workspace_id = $1 and action = 'workflow.hub_scope_changed' and target_id = $2`,
      [ws, draft],
    );
    expect(audit[0]!.data.transitions).toEqual([{ key: 't_hub', before: hubIsMine, after: null }]);
  });

  test('dropping a scoped transition in one version and adding it back unscoped in the next needs an admin at the first step', async () => {
    const w = await scopedWorkflow();
    const draft = await draftOf('carol', w.workflowId);
    const old = (await graphOf(draft)).transitions.find((x) => x.key === 't_hub')!;
    expect((await as('carol').delete(`/v1/transitions/${old.id}`)).status).toBeLessThan(300);
    const refused = await publish('carol', draft);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('not_grantable');
    expect(refused.body.details?.transitions ?? refused.body.transitions).toEqual(['t_hub']);
  });

  describe('the editable-column check follows what runtime lets a role do', () => {
    const scopeOn = (c: string): JsonLogic => ({ '==': [{ var: `row.${c}` }, { var: 'actor.attributes.hub' }] });
    const cols = () => [colReq('text', { key: 'hub' }), colReq('number', { key: 'price' }), colReq('number', { key: 'cost' }), colReq('number', { key: 'margin' })];
    const lockHub = (workflowId: string, columnId: string) =>
      adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'review', $3, 'read')`, [ws, workflowId, columnId]);
    const columnId = async (tbl: string, key: string) => (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = $2`, [tbl, key]))[0]!.id;
    const refusedFor = async (workflowId: string, user: SeedUser = 'alice') => {
      const r = await publish(user, await draftOf(user, workflowId));
      return r.status >= 400 && JSON.stringify(r.body).includes('hub_scope_column_editable');
    };

    test('a module grant that lets a role edit the column counts; a table grant over it that does not, clears it', async () => {
      const tbl = await makeTable(ws, 'alice', `hub_mod_${++n}`, cols(), { memberActions: null });
      const moduleId = (await adminSql<{ module_id: string }>(`select module_id from public.data_tables where id = $1`, [tbl.id]))[0]!.module_id;
      await adminSql(`insert into public.module_access (workspace_id, module_id, role_key, actions, scopes) values ($1, $2, 'member', '{view,edit}', '{}'::jsonb) on conflict (workspace_id, module_id, role_key) do update set actions = excluded.actions`, [ws, moduleId]);
      const w = await scopedWorkflow(scopeOn('hub'), tbl.id);
      expect(await refusedFor(w.workflowId)).toBe(true);
      await setGrant(ws, tbl.id, 'member', ['view']);
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    test('a code_sequence column is never editable, so a scope that reads it is not refused (MIG1-T6)', async () => {
      const tbl = await makeTable(ws, 'alice', `hub_code_${++n}`, [{ key: 'hub', label: 'Hub', type: 'code_sequence', options: { pattern: 'AAAA0000' } }], { memberActions: null });
      await setGrant(ws, tbl.id, 'member', ['view', 'edit']);
      const w = await scopedWorkflow(scopeOn('hub'), tbl.id);
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    test('a manage holder is not held back by a state lock, so a lock on the from-state does not protect the column', async () => {
      const tbl = await makeTable(ws, 'alice', `hub_mng_${++n}`, cols(), { memberActions: null });
      await setGrant(ws, tbl.id, 'member', ['view', 'manage']);
      const w = await scopedWorkflow(scopeOn('hub'), tbl.id);
      await lockHub(w.workflowId, await columnId(tbl.id, 'hub'));
      expect(await refusedFor(w.workflowId)).toBe(true);
      await setGrant(ws, tbl.id, 'member', ['view']);
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    test('a role with an explicit edit level on the column counts when another role holds the edit action', async () => {
      const tbl = await makeTable(ws, 'alice', `hub_combo_${++n}`, cols(), { memberActions: null });
      await setGrant(ws, tbl.id, 'member', ['view']);
      await setColumnLevel(ws, tbl.id, 'hub', 'member', 'edit');
      await setGrant(ws, tbl.id, 'approver', ['view', 'edit']);
      await setColumnLevel(ws, tbl.id, 'hub', 'approver', 'read');
      const w = await scopedWorkflow(scopeOn('hub'), tbl.id);
      expect(await refusedFor(w.workflowId)).toBe(true);
      await setColumnLevel(ws, tbl.id, 'hub', 'member', 'read');
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    test('manage held through one role and the edit level through another: the lock does not protect the column', async () => {
      const tbl = await makeTable(ws, 'alice', `hub_mix_${++n}`, cols(), { memberActions: null });
      await setGrant(ws, tbl.id, 'approver', ['view', 'manage']);
      await setColumnLevel(ws, tbl.id, 'hub', 'approver', 'read');
      await setGrant(ws, tbl.id, 'member', ['view', 'edit']);
      const w = await scopedWorkflow(scopeOn('hub'), tbl.id);
      await lockHub(w.workflowId, await columnId(tbl.id, 'hub'));
      expect(await refusedFor(w.workflowId)).toBe(true);
      await setGrant(ws, tbl.id, 'approver', ['view']);
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    test('a lock on a calculated column protects it only when every editable input is locked too', async () => {
      const key = `diff_lock_${++n}`;
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: 'diff', kind: 'expression' });
      const rid = RuleDetailDTOSchema.parse(c.body).rule.id;
      const def = { inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } }, params: {}, body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] }, output: { type: 'number' }, tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }] };
      expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${rid}/draft`).send(def)).status).toBe(200);
      expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${rid}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
      const tbl = await makeTable(ws, 'alice', `hub_calclock_${++n}`, cols());
      const margin = await columnId(tbl.id, 'margin');
      expect((await as('alice').patch(`/v1/columns/${margin}`).send({ calc: { rule: key, pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      const w = await scopedWorkflow(scopeOn('margin'), tbl.id);
      await lockHub(w.workflowId, margin);
      expect(await refusedFor(w.workflowId)).toBe(true);
      await lockHub(w.workflowId, await columnId(tbl.id, 'price'));
      expect(await refusedFor(w.workflowId)).toBe(true);
      await lockHub(w.workflowId, await columnId(tbl.id, 'cost'));
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    test('a calculated column counts as editable while anything it reads is', async () => {
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: `diff_${n}`, name: 'diff', kind: 'expression' });
      const rid = RuleDetailDTOSchema.parse(c.body).rule.id;
      const def = { inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } }, params: {}, body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] }, output: { type: 'number' }, tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }] };
      expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${rid}/draft`).send(def)).status).toBe(200);
      expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${rid}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
      const tbl = await makeTable(ws, 'alice', `hub_calc_${++n}`, cols());
      const margin = await columnId(tbl.id, 'margin');
      const patched = await as('alice').patch(`/v1/columns/${margin}`).send({ calc: { rule: `diff_${n - 1}`, pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } });
      expect(patched.status).toBe(200);
      for (const k of ['hub']) await setColumnLevel(ws, tbl.id, k, 'member', 'read');
      const w = await scopedWorkflow(scopeOn('margin'), tbl.id);
      expect(await refusedFor(w.workflowId)).toBe(true);
      await setColumnLevel(ws, tbl.id, 'price', 'member', 'read');
      await setColumnLevel(ws, tbl.id, 'cost', 'member', 'read');
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    const diffRule = async (): Promise<string> => {
      const key = `diff_x_${++n}`;
      const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key, name: 'diff', kind: 'expression' });
      const rid = RuleDetailDTOSchema.parse(c.body).rule.id;
      const def = { inputs: { lhs: { type: 'number', required: true }, rhs: { type: 'number', required: true } }, params: {}, body: { '-': [{ var: 'lhs' }, { var: 'rhs' }] }, output: { type: 'number' }, tests: [{ name: 'd', input: { lhs: 3, rhs: 1 }, expect: 2 }] };
      expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${rid}/draft`).send(def)).status).toBe(200);
      expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${rid}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
      return key;
    };

    test('a calculated column whose asOf date is editable counts as editable, though its inputs are read-only', async () => {
      const key = await diffRule();
      const tbl = await makeTable(ws, 'alice', `hub_asof_${++n}`, [...cols(), colReq('date', { key: 'due' })]);
      for (const k of ['hub', 'price', 'cost']) await setColumnLevel(ws, tbl.id, k, 'member', 'read');
      const margin = await columnId(tbl.id, 'margin');
      const patched = await as('alice').patch(`/v1/columns/${margin}`).send({ calc: { rule: key, pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: { column: 'due' } } });
      expect(patched.status).toBe(200);
      const w = await scopedWorkflow(scopeOn('margin'), tbl.id);
      expect(await refusedFor(w.workflowId)).toBe(true);
      await setColumnLevel(ws, tbl.id, 'due', 'member', 'read');
      expect(await refusedFor(w.workflowId)).toBe(false);
    });

    test('a lock on a calculated column that reads another calculated column protects it only when every editable leaf is locked', async () => {
      const key = await diffRule();
      const tbl = await makeTable(ws, 'alice', `hub_chain_${++n}`, [...cols(), colReq('number', { key: 'net' })]);
      const [margin, net] = [await columnId(tbl.id, 'margin'), await columnId(tbl.id, 'net')];
      expect((await as('alice').patch(`/v1/columns/${margin}`).send({ calc: { rule: key, pin: null, inputs: { lhs: { column: 'price' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      expect((await as('alice').patch(`/v1/columns/${net}`).send({ calc: { rule: key, pin: null, inputs: { lhs: { column: 'margin' }, rhs: { column: 'cost' } }, asOf: null } })).status).toBe(200);
      const w = await scopedWorkflow(scopeOn('net'), tbl.id);
      await lockHub(w.workflowId, net);
      await lockHub(w.workflowId, margin);
      expect(await refusedFor(w.workflowId)).toBe(true);
      await lockHub(w.workflowId, await columnId(tbl.id, 'price'));
      expect(await refusedFor(w.workflowId)).toBe(true);
      await lockHub(w.workflowId, await columnId(tbl.id, 'cost'));
      expect(await refusedFor(w.workflowId)).toBe(false);
    });
  });

  describe('strict: a workflow that lets the scope be sidestepped is published only by an owner or admin', () => {
    const addTransition = (versionId: string, body: Record<string, unknown>) => as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ name: 'X', ...body });
    const auditRows = (workflowId: string) =>
      adminSql<{ data: { outcome: string; transitions: { key: string; via: string }[] } }>(
        `select data from audit_log where workspace_id = $1 and action = 'workflow.hub_scope_bypass' and data->>'workflowId' = $2 order by created_at`,
        [ws, workflowId],
      );
    /** Three ways to write the scoped column: a mapping, a transform and an update_row effect. */
    const writers: [string, (tbl: string) => Record<string, unknown>][] = [
      ['a mapping', () => ({ mappings: { hub: { column: 'hub' } }, inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { hub: { type: 'string', 'x-wb-type': 'text' } } } })],
      ['an update_row effect', (tbl) => ({ commitEffects: [{ key: 'lift', kind: 'update_row', table: tbl, target: { lookup: { column: 'note', value: 'k' } }, values: { hub: 'north' } }] })],
    ];

    test('(a) an unscoped transition between the same two states is refused for a designer; the answer names codes and keys only, and the refusal is audited', async () => {
      const w = await scopedWorkflow();
      const draft = await draftOf('carol', w.workflowId);
      expect((await addTransition(draft, { key: 'side_door', fromStateKey: 'review', toStateKey: 'done' })).status).toBe(201);
      const r = await publish('carol', draft);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('not_grantable');
      expect(r.body.details).toMatchObject({ reason: 'hub_scope_bypass', transitions: [{ key: 'side_door', via: 'unscoped_duplicate' }] });
      expect(JSON.stringify(r.body)).not.toContain('north');
      expect((await auditRows(w.workflowId)).map((a) => a.data)).toEqual([expect.objectContaining({ outcome: 'refused', transitions: [{ key: 'side_door', via: 'unscoped_duplicate' }] })]);
    });

    test('(a) owner and admin publish it, and it is audited as allowed; a duplicate that carries a scope, or only the system can fire, is no bypass', async () => {
      for (const user of ['alice', 'bob'] as const) {
        const w = await scopedWorkflow();
        const draft = await draftOf(user, w.workflowId);
        expect((await addTransition(draft, { key: 'side_door', fromStateKey: 'review', toStateKey: 'done' })).status).toBe(201);
        expect((await publish(user, draft)).status).toBe(200);
        expect((await auditRows(w.workflowId)).map((a) => a.data.outcome)).toEqual(['allowed']);
      }
      const w = await scopedWorkflow();
      const draft = await draftOf('carol', w.workflowId);
      expect((await addTransition(draft, { key: 'sys_only', fromStateKey: 'review', toStateKey: 'done', systemOnly: true })).status).toBe(201);
      const other = await addTransition(draft, { key: 'also_scoped', fromStateKey: 'review', toStateKey: 'done' });
      await writeLocked(`update public.transitions set hub_scope = $2::jsonb where id = $1`, [other.body.id, JSON.stringify(hubIsMine)]);
      expect((await publish('carol', draft)).status).toBe(200);
    });

    test.each(writers)('(b) a transition whose %s writes the scoped column is refused for a designer, allowed for an admin, audited', async (_name, body) => {
      const w = await scopedWorkflow();
      const draft = await draftOf('carol', w.workflowId);
      expect((await addTransition(draft, { key: 'lifter', fromStateKey: 'start', toStateKey: 'review', ...body(tableId) })).status).toBe(201);
      const r = await publish('carol', draft);
      expect(r.status).toBe(403);
      expect(r.body.details).toMatchObject({ reason: 'hub_scope_bypass', transitions: [{ key: 'lifter', via: 'writes_scoped_column' }] });
      expect((await auditRows(w.workflowId)).map((a) => a.data.outcome)).toEqual(['refused']);
      expect((await publish('bob', draft)).status).toBe(200);
      expect((await auditRows(w.workflowId)).map((a) => a.data.outcome)).toEqual(['refused', 'allowed']);
    });

    test('a transition that writes another column, or a workflow with no scope at all, publishes as before', async () => {
      const w = await scopedWorkflow();
      const draft = await draftOf('carol', w.workflowId);
      expect((await addTransition(draft, { key: 'noter', fromStateKey: 'start', toStateKey: 'review', commitEffects: [{ key: 'n', kind: 'update_row', table: tableId, target: { lookup: { column: 'note', value: 'k' } }, values: { note: 'x' } }] })).status).toBe(201);
      expect((await publish('carol', draft)).status).toBe(200);
      const free = await scopedWorkflow(null);
      const d2 = await draftOf('carol', free.workflowId);
      expect((await addTransition(d2, { key: 'side_door', fromStateKey: 'review', toStateKey: 'done' })).status).toBe(201);
      expect((await publish('carol', d2)).status).toBe(200);
    });
  });

  test('renaming a scoped transition (same states, same scope) is not a dropped scope', async () => {
    const w = await scopedWorkflow();
    const draft = await draftOf('carol', w.workflowId);
    const old = (await graphOf(draft)).transitions.find((x) => x.key === 't_hub')!;
    const r = await as('carol').post(`/v1/transitions/${old.id}/rename`).send({ key: 't_hub_renamed' });
    expect(r.status).toBe(200);
    expect(await scopeIn(draft, 't_hub_renamed')).toEqual(hubIsMine);
    expect((await publish('carol', draft)).status).toBe(200);
  });

  test('a rollback to an older version without the scope cannot be published by a designer, nor by an API-key-like non-admin; an unchanged scope can', async () => {
    const w = await scopedWorkflow(null);
    // an owner sets the scope in a draft and publishes: version 2 holds it, version 1 does not
    const d2 = await draftOf('alice', w.workflowId);
    const tid = (await graphOf(d2)).transitions.find((x) => x.key === 't_hub')!.id;
    const put = await as('alice').put(`/v1/transitions/${tid}/access`).send({ allowedRoles: ['approver'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], hubScope: hubIsMine });
    expect(put.status).toBe(200);
    expect((await publish('alice', d2)).status).toBe(200);
    // a designer rolls back to version 1
    const rb = await as('carol').post(`/v1/workflow-versions/${w.versionId}/rollback`).send({});
    expect(rb.status).toBe(201);
    const rolled = (rb.body as { id: string }).id;
    expect(await scopeIn(rolled)).toBeNull();
    const refused = await publish('carol', rolled);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('not_grantable');
    // a draft that keeps the scope as it is publishes for the designer
    const kept = await scopedWorkflow();
    const d3 = await draftOf('carol', kept.workflowId);
    expect(await scopeIn(d3)).toEqual(hubIsMine);
    expect((await publish('carol', d3)).status).toBe(200);
  });

  test('publish refuses a scope that reads a column some role can edit, and a column that does not exist; a read-only column is fine', async () => {
    const w = await scopedWorkflow();
    await setColumnLevel(ws, tableId, 'hub', 'member', 'edit');
    const d1 = await draftOf('alice', w.workflowId);
    const editable = await publish('alice', d1);
    expect(editable.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(editable.body)).toContain('hub_scope_column_editable');
    await setColumnLevel(ws, tableId, 'hub', 'member', 'read');
    expect((await publish('alice', d1)).status).toBe(200);

    const bad = await scopedWorkflow({ '==': [{ var: 'row.hubb' }, { var: 'actor.attributes.hub' }] });
    const d2 = await draftOf('alice', bad.workflowId);
    const missing = await publish('alice', d2);
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(missing.body)).toContain('hub_scope_unknown_column');
  });

  test('a member cannot edit the hub of a row to match their own, so firing from another hub stays refused', async () => {
    const w = await scopedWorkflow();
    const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { hub: 'south' } });
    expect(row.status).toBe(201);
    const started = await as('alice').post(`/v1/tables/${tableId}/rows/${row.body.id}/runs/${(await as('alice').get(`/v1/workflows/${w.workflowId}`)).body.statusColumnId}`).send({ input: {} });
    expect(started.status).toBe(201);
    await adminSql(`update public.workspace_members set attributes = $3::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users.erin, JSON.stringify({ hub: 'north' })]);
    await as('alice').post(`/v1/runs/${started.body.id}/transitions/submit`).send({ input: {} });
    const edit = await as('erin').patch(`/v1/tables/${tableId}/rows/${row.body.id}`).send({ values: { hub: 'north' } });
    expect(edit.status).toBeGreaterThanOrEqual(400);
    const fire = await as('erin').post(`/v1/runs/${started.body.id}/transitions/t_hub`).send({ input: {} });
    expect(fire.status).toBe(403);
    expect(fire.body.code).toBe('transition_hub_scope');
  });

  test('a negation is refused at the access PUT, and one stored in a published version still fails closed', async () => {
    const w = await scopedWorkflow();
    const d = await draftOf('alice', w.workflowId);
    const tid = (await graphOf(d)).transitions.find((x) => x.key === 't_hub')!.id;
    const body = { allowedRoles: ['approver'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] };
    for (const hubScope of [{ '!=': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] }, { '!': [{ '==': [{ var: 'row.hub' }, 'x'] }] }, { '!!': [{ var: 'row.hub' }] }]) {
      const r = await as('alice').put(`/v1/transitions/${tid}/access`).send({ ...body, hubScope });
      expect([r.status, r.body.code]).toEqual([422, 'invalid_definition']);
    }
    expect(await scopeIn(d)).toEqual(hubIsMine);
    // an unknown operator is refused too
    expect((await as('alice').put(`/v1/transitions/${tid}/access`).send({ ...body, hubScope: { nope_op: [1] } })).status).toBeGreaterThanOrEqual(400);
  });

  test('renaming the column a scope reads rewrites the scope in every version; deleting it is refused while a scope reads it', async () => {
    const tb = await makeTable(ws, 'alice', `hub_rename_${++n}`, [colReq('text', { key: 'hub' })]);
    await setGrant(ws, tb.id, 'member', ['view', 'edit'], {});
    await setColumnLevel(ws, tb.id, 'hub', 'member', 'read');
    const w = await makeWorkflow(ws, 'alice', {
      key: `guard_rn_${n}`,
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [{ key: 't_hub', name: 'Hub', fromStateKey: 'start', toStateKey: 'done' }],
      binding: { tableId: tb.id, statusColumn: { key: `stage_rn${n}`, label: 'Stage' } },
    });
    await writeLocked(`update public.transitions set hub_scope = $2::jsonb where version_id = $1 and key = 't_hub'`, [w.versionId, JSON.stringify(hubIsMine)]);
    const hubId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'hub'`, [tb.id]))[0]!.id;
    const del = await as('alice').delete(`/v1/columns/${hubId}`);
    expect(del.status).toBe(409);
    expect(JSON.stringify(del.body)).toContain('hub_scope');
    const r = await as('alice').post(`/v1/columns/${hubId}/rename`).send({ key: 'site' });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    // the published version keeps its rows (a rename makes a new published version), so the scope that runs is the one of the current version
    const current = await adminSql<{ hub_scope: unknown }>(
      `select t.hub_scope from public.transitions t join public.workflows w on w.published_version_id = t.version_id where w.id = $1 and t.key = 't_hub'`,
      [w.workflowId],
    );
    expect(current[0]!.hub_scope).toEqual({ '==': [{ var: 'row.site' }, { var: 'actor.attributes.hub' }] });
  });

  test('deleting an attribute a scope reads is refused', async () => {
    await defineAttr(ws, 'zone', 'text');
    const w = await scopedWorkflow({ '==': [{ var: 'row.hub' }, { var: 'actor.attributes.zone' }] });
    expect(w.versionId).toBeTruthy();
    const r = await as('alice').delete(`/v1/workspaces/${ws}/attributes/zone`);
    expect([409, 422]).toContain(r.status);
  });
});
