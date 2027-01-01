// Workspace configuration as code, Task 26: `POST /config/deployments/:id/watch` compares the failures before and after a deploy and ties them to
// what the deploy changed. Fictional data only.
import request from 'supertest';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeCall, makeConnector, makeOperation, makeTable, makeWorkflowFixture, makeRunningRunRaw, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[platform] [security] watch after a deploy (Task 26)', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const watchUrl = (ws: string, id: string): string => `/v1/workspaces/${ws}/config/deployments/${id}/watch`;
  /**
   * A finished deployment 30 minutes ago whose plan changed `changed` (the ids a real plan holds: `connector:<k>`, `workflow:<k>`, ...). The ledger
   * `config_applied_objects` is NOT the change set (it holds the last hash of every object, with the deployment that last wrote it), so tests fill it as a real apply does.
   */
  const deployment = async (ws: string, changed: string[], opts: { ledger?: string[]; result?: string } = {}): Promise<string> => {
    const changes = changed.map((id) => ({ op: 'change', id, kind: id.split(':')[0], key: id.slice(id.indexOf(':') + 1) }));
    const [p] = await adminSql<{ id: string }>(
      `insert into public.config_plans (workspace_id, status, request, result, expires_at) values ($1, 'applied', '{}'::jsonb, $2::jsonb, now() + interval '1 day') returning id`,
      [ws, JSON.stringify({ changes, findings: [], blocked: false, reportMarkdown: '', bodyHash: 'b', changesHash: 'c', approvals: [] })],
    );
    const [d] = await adminSql<{ id: string }>(
      `insert into public.config_deployments (workspace_id, plan_id, environment, actor_kind, started_at, finished_at, result)
       values ($1, $2, 'qa', 'user', now() - interval '31 minutes', now() - interval '30 minutes', $3) returning id`,
      [ws, p.id, opts.result ?? 'applied'],
    );
    for (const objectId of opts.ledger ?? changed) await adminSql(`insert into public.config_applied_objects (workspace_id, object_id, hash, deployment_id) values ($1, $2, 'h', $3) on conflict (workspace_id, object_id) do update set deployment_id = excluded.deployment_id`, [ws, objectId, d.id]);
    return d.id;
  };
  const failCall = async (ws: string, connectorKey: string, operationKey: string, minutesAgo: number, n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      const id = await makeCall(ws, { connector_key: connectorKey, operation_key: operationKey, ok: false, status_code: 500, error: 'boom' });
      await adminSql(`update public.integration_calls set created_at = now() - make_interval(mins => $2::int) where id = $1`, [id, minutesAgo]);
    }
  };

  test('connector errors after the deploy are counted against the operation, tied to the connector the deploy changed; other connectors are listed as not changed', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const c = await makeConnector(ws);
    const c2 = await makeConnector(ws);
    const changedOp = await makeOperation(c.id);
    const otherOp = await makeOperation(c2.id);
    await failCall(ws, c.key, changedOp.key, 10, 9); // after the deploy (it finished 30 minutes ago)
    await failCall(ws, c.key, changedOp.key, 40, 1); // before it
    await failCall(ws, c2.key, otherOp.key, 10, 2);
    await failCall(ws, c2.key, otherOp.key, 600, 5); // far outside both windows
    const id = await deployment(ws, [`connector:${c.key}`]); // a real apply records connectors, never operations
    const r = await as('alice').post(watchUrl(ws, id)).send({ forMinutes: 30 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      deploymentId: id,
      forMinutes: 30,
      rows: [
        { objectId: `operation:${c.key}.${changedOp.key}`, before: 1, after: 9, changedByDeploy: true },
        { objectId: `operation:${c2.key}.${otherOp.key}`, before: 0, after: 2, changedByDeploy: false },
      ],
    });
  });

  test('the change set is the deployment\'s plan, not the ledger: a first deployment does not own every object, and re-watching A after B changed the same object still ties it to A', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const c = await makeConnector(ws);
    const op = await makeOperation(c.id);
    await failCall(ws, c.key, op.key, 10, 4);
    const opId = `operation:${c.key}.${op.key}`;
    // first-ever deployment: the ledger lists the connector (it was written for the first time) but the plan changed nothing of it
    const first = await deployment(ws, [], { ledger: [`connector:${c.key}`] });
    const r1 = await as('alice').post(watchUrl(ws, first)).send({ forMinutes: 30 });
    expect(r1.body.rows).toEqual([{ objectId: opId, before: 0, after: 4, changedByDeploy: false }]);
    // A changes the connector, then B changes it again: the ledger now names B, A is still tied to its own plan
    const a = await deployment(ws, [`connector:${c.key}`]);
    await deployment(ws, [`connector:${c.key}`]);
    const r2 = await as('alice').post(watchUrl(ws, a)).send({ forMinutes: 30 });
    expect(r2.body.rows).toEqual([{ objectId: opId, before: 0, after: 4, changedByDeploy: true }]);
    // a deployment without a plan ties nothing (fail closed)
    const [d] = await adminSql<{ id: string }>(`insert into public.config_deployments (workspace_id, environment, actor_kind, started_at, finished_at, result) values ($1, 'qa', 'user', now() - interval '31 minutes', now() - interval '30 minutes', 'ok') returning id`, [ws]);
    expect((await as('alice').post(watchUrl(ws, d.id)).send({ forMinutes: 30 })).body.rows).toEqual([{ objectId: opId, before: 0, after: 4, changedByDeploy: false }]);
  });

  test('a failed deployment changed nothing: its plan\'s changes are not tied to later failures', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const c = await makeConnector(ws);
    const op = await makeOperation(c.id);
    await failCall(ws, c.key, op.key, 10, 3);
    const id = await deployment(ws, [`connector:${c.key}`], { result: 'failed', ledger: [] });
    const r = await as('alice').post(watchUrl(ws, id)).send({ forMinutes: 30 });
    expect(r.status).toBe(200);
    expect(r.body.rows).toEqual([{ objectId: `operation:${c.key}.${op.key}`, before: 0, after: 3, changedByDeploy: false }]);
  });

  test('a sync without a stored key is counted under the key the export derives for it', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const tbl = await makeTable(ws, 'alice', 'fleet', [colReq('text', { key: 'code' })]);
    const [conn] = await adminSql<{ id: string }>(`insert into public.inflow_connections (workspace_id, connector_key, name, config) values ($1, 'rest', 'link', '{}'::jsonb) returning id`, [ws]);
    const [sync] = await adminSql<{ id: string }>(`insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream) values ($1, $2, $3, 'Fleet Sync', 's') returning id`, [ws, tbl.id, conn.id]);
    for (let i = 0; i < 2; i++) {
      await adminSql(`insert into public.inflow_runs (workspace_id, sync_id, trigger, status, finished_at, created_at) values ($1, $2, 'schedule', 'failed', now() - interval '5 minutes', now() - interval '6 minutes')`, [ws, sync.id]);
    }
    const id = await deployment(ws, []);
    const r = await as('alice').post(watchUrl(ws, id)).send({ forMinutes: 30 });
    expect(r.status).toBe(200);
    expect(r.body.rows).toEqual([{ objectId: 'inflow:fleet-sync', before: 0, after: 2, changedByDeploy: false }]);
  });

  test('with no failures in either window nothing is exported (no graph is built) and the row is not held locked', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const id = await deployment(ws, []);
    const spy = jest.spyOn(t.app.get(ConfigExportService), 'exportStateInTx');
    try {
      expect((await as('alice').post(watchUrl(ws, id)).send({ forMinutes: 30 })).status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('failed workflow runs and failed steps are counted against the workflow and the transition', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'finish', allowedRoles: [] }] } as never);
    const [{ key }] = await adminSql<{ key: string }>(`select key from public.workflows where id = $1`, [wf.id]);
    for (let i = 0; i < 3; i++) {
      const run = await makeRunningRunRaw(ws, wf);
      await adminSql(`update public.workflow_runs set status = 'failed', completed_at = now() - interval '5 minutes' where id = $1`, [run.id]);
      await adminSql(
        `insert into public.run_history (workspace_id, run_id, kind, transition_key, steps, created_at)
         values ($1, $2, 'transition', 'finish', '[{"stage":"post_actions","status":"failed","message":"x","durationMs":0}]'::jsonb, now() - interval '5 minutes')`,
        [ws, run.id],
      );
    }
    const id = await deployment(ws, [`workflow:${key}`]);
    const r = await as('alice').post(watchUrl(ws, id)).send({ forMinutes: 30 });
    expect(r.status).toBe(200);
    expect(r.body.rows).toEqual([
      { objectId: `transition:${key}.finish`, before: 0, after: 3, changedByDeploy: true },
      { objectId: `workflow:${key}`, before: 0, after: 3, changedByDeploy: true },
    ]);
  });

  test('failed inflow runs, dead letters and reports that broke after the deploy are counted too', async () => {
    const ws = (await makeWorkspace('alice')).id;
    await adminSql(
      `insert into public.reports (workspace_id, key, name, definition, status, updated_at) values ($1, 'fleet_report', 'Fleet', '{"version":1,"source":{"kind":"table","tableId":"00000000-0000-0000-0000-000000000001"},"joins":[],"filters":[],"dimensions":[],"measures":[]}'::jsonb, 'broken', now() - interval '5 minutes')`,
      [ws],
    );
    await adminSql(`insert into public.dead_letters (workspace_id, queue, source_queue, message, error, created_at) values ($1, 'wb_dlq', 'wb_jobs', '{}'::jsonb, 'x', now() - interval '5 minutes')`, [ws]);
    const id = await deployment(ws, ['report:fleet_report']);
    const r = await as('alice').post(watchUrl(ws, id)).send({ forMinutes: 30 });
    expect(r.status).toBe(200);
    // a report counts once, when its last update left it `broken` (a report has no other failed state)
    expect(r.body.rows).toEqual(
      expect.arrayContaining([
        { objectId: 'report:fleet_report', before: 0, after: 1, changedByDeploy: true },
        { objectId: 'queue:wb_jobs', before: 0, after: 1, changedByDeploy: false },
      ]),
    );
  });

  test('the answer is stored on the deployment and read back by GET deployments/:id; no failures give no rows', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const id = await deployment(ws, []);
    const r = await as('alice').post(watchUrl(ws, id)).send({ forMinutes: 15 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ deploymentId: id, forMinutes: 15, rows: [] });
    const g = await as('alice').get(`/v1/workspaces/${ws}/config/deployments/${id}`);
    expect(g.body.watch).toEqual({ deploymentId: id, forMinutes: 15, rows: [] });
  });

  test('only a config applier may watch; a deployment of another workspace is 404; the body is strict', async () => {
    const ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const other = (await makeWorkspace('alice')).id;
    const id = await deployment(ws, []);
    const foreign = await deployment(other, []);
    expect((await as('carol').post(watchUrl(ws, id)).send({ forMinutes: 30 })).status).toBe(403);
    expect((await as('alice').post(watchUrl(ws, foreign)).send({ forMinutes: 30 })).status).toBe(404);
    expect((await as('alice').post(watchUrl(ws, '00000000-0000-0000-0000-000000000000')).send({ forMinutes: 30 })).status).toBe(404);
    for (const body of [{}, { forMinutes: 0 }, { forMinutes: 1.5 }, { forMinutes: 100000 }, { forMinutes: 30, extra: 1 }]) {
      expect((await as('alice').post(watchUrl(ws, id)).send(body)).status).toBe(422);
    }
  });

  test('a deployment that has not finished cannot be watched yet (409)', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const [d] = await adminSql<{ id: string }>(`insert into public.config_deployments (workspace_id, environment, actor_kind) values ($1, 'qa', 'user') returning id`, [ws]);
    expect((await as('alice').post(watchUrl(ws, d.id)).send({ forMinutes: 30 })).status).toBe(409);
  });

  test('[security] API keys: only a config:apply key whose creator can still apply may watch; the call is audited with the key id', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const id = await deployment(ws, []);
    const mint = async (scopes: string[]): Promise<string> => {
      const r = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: `k-${Math.random().toString(36).slice(2, 8)}`, scopes });
      expect(r.status).toBe(201);
      return (r.body as { key: string }).key;
    };
    const call = (key: string) => request(t.app.getHttpServer()).post(watchUrl(ws, id)).set({ authorization: `Bearer ${key}` }).send({ forMinutes: 30 });
    expect((await call(await mint(['config:plan']))).status).toBe(403);
    expect((await call(await mint(['config:read']))).status).toBe(403);
    const apply = await mint(['config:apply']);
    expect((await call(apply)).status).toBe(200);
    const audits = await adminSql<{ data: { apiKeyId?: string; deploymentId?: string; rows?: number } }>(`select data from public.audit_log where workspace_id = $1 and action = 'config.watch'`, [ws]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.data).toMatchObject({ deploymentId: id, rows: 0 });
    expect(audits[0]!.data.apiKeyId).toBeTruthy();
    // the creator loses the right: key_creator_unavailable
    await adminSql(`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = (select created_by from public.api_keys where workspace_id = $1 order by created_at desc limit 1)`, [ws]);
    const gone = await call(apply);
    expect({ status: gone.status, reason: gone.body.details?.reason }).toEqual({ status: 403, reason: 'key_creator_unavailable' });
  });
});
