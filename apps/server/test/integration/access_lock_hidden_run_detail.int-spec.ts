// Part C, F1 (wb#751 review B): a run keeps the INPUT of its transitions, so a reader of the run must not see what the row read hides.
// A member fires a mapped transition that writes `secret` and moves the row into the state hiding it; another member reads the run:
// the input field that lands in the hidden column is gone from the history (by the transition's mapping), the manager still sees it.
import type { TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const NEWSECRET = 'NEWSECRET-6631';
const typedSchema: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { typed: { type: 'string', 'x-wb-type': 'text' }, note: { type: 'string', 'x-wb-type': 'text' } } };
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] the run detail does not show what the row read hides', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let runId: string;
  let tableId: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    const bound = await makeTable(ws, 'alice', 'run_detail_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })]);
    tableId = bound.id;
    await adminSql(`insert into public.event_types (workspace_id, key, name) values ($1, 'submitted', 'Submitted') on conflict do nothing`, [ws]);
    const wf = (
      await makeWorkflow(ws, 'alice', {
        key: 'run_detail_wf',
        states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
        transitions: [
          { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review', inputSchema: typedSchema, mappings: { typed: { column: 'secret' } } },
          { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
        ],
        // an emitter with the default (empty) payload mapping stores the whole row in its event, and that event is part of the run
        emitters: [{ emitOn: 'transition', transitionKey: 'submit', target: 'event', config: { eventType: 'submitted' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }],
        binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
      })
    ).workflowId;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.transitions set allowed_roles = '{member}' where workspace_id = $1 and key = 'submit' and version_id = (select published_version_id from public.workflows where id = $2)`, [ws, wf]);
      await c.query('commit');
    } finally {
      c.release();
    }
    await setGrant(ws, tableId, 'member', ['view', 'create', 'edit']);
    for (const key of ['code', 'secret']) await setColumnLevel(ws, tableId, key, 'member', 'edit');
    const secretId = bound.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${wf}/state-locks`).send([{ stateKey: 'review', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    const run = await as('alice').post(`/v1/workflows/${wf}/runs`).send({ input: {}, createRow: { code: 'r1' } });
    expect(run.status).toBe(201);
    runId = (run.body as { id: string }).id;
    const fired = await as('bob').post(`/v1/runs/${runId}/transitions/submit`).send({ input: { typed: NEWSECRET, note: 'hello' } });
    expect(fired.status).toBe(200);
    expect(JSON.stringify(fired.body)).not.toContain(NEWSECRET);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const history = async (user: 'alice' | 'bob' | 'carol') => {
    const r = await as(user).get(`/v1/runs/${runId}`);
    expect(r.status).toBe(200);
    return r.body as { history: { transitionKey: string | null; input: Record<string, unknown> | null }[]; events: unknown[] };
  };

  test('another member reading the run sees no input that lands in the hidden column, and the other fields stay', async () => {
    const run = await history('carol');
    expect(JSON.stringify(run)).not.toContain(NEWSECRET);
    const submit = run.history.find((h) => h.transitionKey === 'submit')!;
    expect(submit.input).toMatchObject({ note: 'hello' });
    expect(submit.input).not.toHaveProperty('typed');
  });

  test('the event an emitter stored with the whole row carries no hidden value to a member, and the run still lists the event; the manager reads it', async () => {
    const member = await history('carol');
    expect(member.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(member.events)).not.toContain(NEWSECRET);
    expect(JSON.stringify((await history('alice')).events)).toContain(NEWSECRET);
  });

  test('the member who fired it reads the run the same way: the row hides the value from them too', async () => {
    expect(JSON.stringify(await history('bob'))).not.toContain(NEWSECRET);
  });

  test('a manager still sees the whole input', async () => {
    const run = await history('alice');
    expect(run.history.find((h) => h.transitionKey === 'submit')!.input).toMatchObject({ typed: NEWSECRET, note: 'hello' });
  });

  test('the row read hides it too (the rule the run follows)', async () => {
    const rows = (await as('carol').get(`/v1/tables/${tableId}/rows`)).body.rows as { values: Record<string, unknown> }[];
    expect(JSON.stringify(rows)).not.toContain(NEWSECRET);
  });
});
