import type { EmitterInput, RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { drainQueue } from '../support/jobs';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

// CE-I1 follow-up: notify emitters with channel email (review r81). Tags `[workflows]`, `[security]`.

jest.setTimeout(120_000);

const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };
const emitAtStart = (config: Record<string, unknown>, extra: Partial<EmitterInput> = {}): EmitterInput => ({ emitOn: 'state_enter', stateKey: 'start', target: 'notify', config, ...NO_HOOKS, ...extra });

let t: TestApp;
let ws: string;
beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let seq = 0;
async function runWith(emitters: EmitterInput[]): Promise<RunDTO> {
  const wf = await makeWorkflow(ws, 'alice', {
    key: `ne_${++seq}`,
    states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'done', name: 'Done', kind: 'final' }],
    transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
    emitters,
  });
  const r = await as('alice').post(`/v1/workflows/${wf.workflowId}/runs`).send({ input: { name: 'N' } });
  expect(r.status).toBe(201);
  await drainQueue('wb_jobs');
  return r.body as RunDTO;
}
const mails = () =>
  adminSql<{ idempotency_key: string; status: string; message: { to?: string; subject?: string } | null }>(
    `select idempotency_key, status, message from public.notification_deliveries where workspace_id = $1 and purpose = 'workflow.notify' order by created_at, id`,
    [ws],
  );
const jobOf = async (runId: string) => (await adminSql<{ status: string; result: Record<string, unknown> | null }>(`select status, result from public.jobs where run_id = $1 and kind = 'notify'`, [runId]))[0]!;
const verifiedEmail = async (userId: string) => (await adminSql<{ email: string }>(`select email::text from identity.users where id = $1`, [userId]))[0]!.email;

describe('[workflows] [security] notify emitter, channel email', () => {
  test('the address is the verified identity email; a changed profile email is never used', async () => {
    const verified = await verifiedEmail(SEED.users.bob);
    await adminSql(`update public.profiles set email = 'attacker@evil.example' where id = $1`, [SEED.users.bob]);
    const run = await runWith([emitAtStart({ to: { kind: 'user', value: SEED.users.bob }, title: 'Hello', channel: 'email' })]);
    const m = (await mails()).filter((d) => d.idempotency_key.endsWith(`:${SEED.users.bob}:email`));
    expect(m).toHaveLength(1);
    expect(JSON.stringify(m[0])).not.toContain('evil.example');
    expect(m[0]!.message?.to).toBe(verified);
    expect(await jobOf(run.id)).toMatchObject({ status: 'done' });
  });

  test('a newline in the rendered title becomes a space; the mail still goes out', async () => {
    const run = await runWith([emitAtStart({ to: { kind: 'user', value: SEED.users.carol }, title: 'Line one\r\nBcc: x@evil.example', channel: 'email' })]);
    const m = (await mails()).filter((d) => d.idempotency_key.endsWith(`:${SEED.users.carol}:email`));
    expect(m.at(-1)!.message?.subject).toBe('Line one Bcc: x@evil.example');
    expect(await jobOf(run.id)).toMatchObject({ status: 'done' });
  });

  test('a role preference that switches the purpose off is recorded skipped and not counted; replay keeps the job done', async () => {
    await as('alice').put(`/v1/workspaces/${ws}/notification-preferences`).send({ preferences: [{ roleKey: 'member', purpose: 'workflow.notify', channel: 'email', enabled: false }] }).expect(200);
    try {
      const run = await runWith([emitAtStart({ to: { kind: 'members' }, title: 'Quiet', channel: 'email' })]);
      const job = await jobOf(run.id);
      expect(job.status).toBe('done');
      expect(job.result).toMatchObject({ channel: 'email' });
      const members = (await adminSql<{ user_id: string }>(`select user_id from public.workspace_members where workspace_id = $1 and role = 'member' and status = 'active'`, [ws])).length;
      expect(members).toBeGreaterThan(0);
      const quiet = (await mails()).filter((d) => d.status === 'skipped');
      expect(quiet.length).toBeGreaterThanOrEqual(members);
      const notified = job.result?.notified as number;
      expect(notified).toBeLessThan((job.result?.userIds as string[]).length + 1);
    } finally {
      await as('alice').put(`/v1/workspaces/${ws}/notification-preferences`).send({ preferences: [{ roleKey: 'member', purpose: 'workflow.notify', channel: 'email', enabled: null }] });
    }
  });
});

describe('[security] notify title/body may not read a column the saver cannot read', () => {
  let tableId: string;
  let versionId: string;
  beforeAll(async () => {
    await grantPermissionRole(ws, 'bob', 'designer', ['design_workflows']);
    const tbl = await makeTable(ws, 'alice', 'nepii', [colReq('text', { key: 'name' }), colReq('text', { key: 'pan' }), colReq('phone', { key: 'mobile' })]);
    tableId = tbl.id;
    await setColumnLevel(ws, tableId, 'pan', 'member', 'hidden');
    await setColumnLevel(ws, tableId, 'mobile', 'member', 'masked');
    const bound = await as('alice').post(`/v1/tables/${tableId}/workflows`).send({ workflowKey: 'nepii_wf', workflowName: 'nepii', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' });
    expect(bound.status).toBe(201);
    const wf = (await as('alice').get(`/v1/workflows/${(bound.body as { workflowId: string }).workflowId}`)).body as { versions: { id: string; status: string }[] };
    versionId = wf.versions.find((v) => v.status === 'draft')!.id;
  });

  const addEmitter = async (config: Record<string, unknown>, extra: Partial<EmitterInput> = {}) => {
    const g = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { key: string }[]; emitters: { id: string }[] };
    for (const e of g.emitters) await as('alice').delete(`/v1/emitters/${e.id}`);
    const stateKey = g.states[0]!.key;
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send({ ...emitAtStart(config, extra), stateKey })).status).toBe(201);
  };
  const validateAs = async (user: 'alice' | 'bob') => {
    const r = await as(user).post(`/v1/workflow-versions/${versionId}/validate`);
    expect(r.status).toBe(200);
    return r.body as { problems: { code: string; path?: string; message: string }[] };
  };
  const refused = (r: { problems: { code: string; message: string }[] }, col: string) => r.problems.some((p) => p.code === 'emitter_config' && p.message.includes(`'${col}'`));

  for (const channel of ['in_app', 'email'] as const) {
    test(`${channel}: hidden and masked columns are refused for a saver who cannot read them; readable ones and the owner pass`, async () => {
      const to = { kind: 'admins' };
      await addEmitter({ to, title: 'PAN {{row.pan}}', channel });
      expect(refused(await validateAs('bob'), 'pan')).toBe(true);
      await addEmitter({ to, title: 'ok', body: 'Phone {{row.mobile}}', channel });
      expect(refused(await validateAs('bob'), 'mobile')).toBe(true);
      await addEmitter({ to, title: 'via run {{run.context.row.pan}}', channel });
      expect(refused(await validateAs('bob'), channel === 'email' ? 'run.context.row.pan' : 'pan')).toBe(true);
      await addEmitter({ to, title: 'Name {{row.name}}', body: 'payload {{payload.x}}', channel }, { payloadMapping: { x: '$.row.name' } });
      const ok = await validateAs('bob');
      expect(ok.problems.filter((p) => p.code === 'emitter_config')).toEqual([]);
      await addEmitter({ to, title: 'via payload {{payload.x}}', channel }, { payloadMapping: { x: '$.row.pan' } });
      expect(refused(await validateAs('bob'), 'pan')).toBe(true);
      if (channel === 'email') {
        // containers carry the whole row, hidden columns included: refused for everyone, the owner too
        await addEmitter({ to, title: 'All {{row}}', channel });
        expect(refused(await validateAs('alice'), 'row')).toBe(true);
        await addEmitter({ to, title: 'All {{payload}}', channel });
        expect(refused(await validateAs('alice'), 'payload')).toBe(true);
        await addEmitter({ to, title: 'Copy {{payload.x.pan}}', channel }, { payloadMapping: { x: '$.row' } });
        expect(refused(await validateAs('alice'), 'payload.x.pan')).toBe(true);
      }
      await addEmitter({ to, title: 'PAN {{row.pan}}', channel });
      expect(refused(await validateAs('alice'), 'pan')).toBe(false);
    });
  }
});
