// The invoker, sample and grant-removal operations compose inside ONE caller-owned `withDdl` transaction (their `…InTx` helpers): no permission check, no write
// rate limit (samples), the file key stored (invokers), everything rolling back with the caller. The first caller is the config apply. Fictional data only.
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { WorkflowAccessService } from '../../src/modules/access/workflow-access.service';
import { InvokersService } from '../../src/modules/engine/automation/invokers.service';
import { WorkflowSamplesService } from '../../src/modules/engine/samples/samples.service';
import { withRole } from '../../src/modules/tables/ddl/ddl-executor';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, setGrant, type WorkflowFixture } from '../support/factories';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

type Tx = Parameters<Parameters<DbService['withDdl']>[2]>[0];

describe('[platform] invoker, sample and grant-removal helpers inside one withDdl transaction', () => {
  let t: TestApp;
  let db: DbService;
  let invokers: InvokersService;
  let samples: WorkflowSamplesService;
  let wfAccess: WorkflowAccessService;
  let ws: string;
  let ctx: TenantContext;
  let plain: TenantContext;
  let n = 0;
  const key = (base: string): string => `${base}_${++n}`;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    invokers = t.app.get(InvokersService);
    samples = t.app.get(WorkflowSamplesService);
    wfAccess = t.app.get(WorkflowAccessService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-cfg-automation' };
    // a member who holds no design right on any workflow
    plain = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.bob, roles: ['member'], attributes: {} }, requestId: 'req-cfg-automation-bob' };
    await addRole(ws, 'clerk', []);
  }, 60_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const run = <T>(fn: (tx: Tx) => Promise<T>, as: TenantContext = ctx): Promise<T> => db.withDdl(as, null, (tx) => withRole(tx, 'wb_app', () => fn(tx)));
  const boom = new Error('last step failed');
  const newWorkflow = (): Promise<WorkflowFixture> => makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
  const one = async (text: string, params: unknown[]): Promise<string> => (await adminSql<{ s: string }>(text, params))[0]?.s ?? '';
  const invokerRows = (wf: string) => one(`select coalesce(string_agg(coalesce(key, '-') || ':' || kind || ':' || enabled::text || ':' || (secret_hash is not null)::text, ',' order by key), '') s from public.invokers where workspace_id = $1 and workflow_id = $2`, [ws, wf]);
  const sampleRows = (wf: string) => one(`select coalesce(string_agg(name, ',' order by name), '') s from public.workflow_test_samples where workspace_id = $1 and workflow_id = $2`, [ws, wf]);
  const scheduled = (wf: string) => one(`select count(*)::text s from public.invokers where workspace_id = $1 and workflow_id = $2 and next_run_at is not null`, [ws, wf]);
  const audit = (action: string, wf: string) => adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3 order by created_at`, [ws, action, wf]);
  const buckets = (wf: string) => one(`select count(*)::text s from public.rate_buckets where workspace_id = $1 and bucket_key like $2`, [ws, `route:workflow-samples:${wf}%`]);
  const SAMPLE = { name: 'Happy path', transitionKey: 'go', input: { km: 12 }, actor: { roles: ['member'], attributes: {} }, expected: { committed: true } };
  const WEBHOOK = { kind: 'webhook', mode: 'start', config: {} } as const;
  const SCHEDULE = { kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *' } } as const;

  describe('invokers', () => {
    it('createInTx stores the file key on the row, makes a webhook with no secret, and a schedule gets its next run', async () => {
      const wf = await newWorkflow();
      const hook = await run((tx) => invokers.createInTx(tx, ctx, wf.id, WEBHOOK, 'crm_webhook'));
      const sched = await run((tx) => invokers.createInTx(tx, ctx, wf.id, SCHEDULE, 'daily_chase'));
      expect(hook.hasSecret).toBe(false);
      expect(hook.webhookUrl).toMatch(/\/v1\/invokers\/[0-9a-f-]{36}\/webhook$/);
      expect(sched.enabled).toBe(true);
      expect(await invokerRows(wf.id)).toBe('crm_webhook:webhook:true:false,daily_chase:schedule:true:false');
      expect(await scheduled(wf.id)).toBe('1');
    });

    it('a disabled schedule is not scheduled, and turning it on later schedules it (update keeps the key)', async () => {
      const wf = await newWorkflow();
      const made = await run((tx) => invokers.createInTx(tx, ctx, wf.id, { ...SCHEDULE, enabled: false }, 'daily_chase'));
      expect(await scheduled(wf.id)).toBe('0');
      await run((tx) => invokers.updateInTx(tx, ctx, made.id, { enabled: true }));
      expect(await scheduled(wf.id)).toBe('1');
      expect(await invokerRows(wf.id)).toBe('daily_chase:schedule:true:false');
      await run((tx) => invokers.updateInTx(tx, ctx, made.id, { enabled: false }));
      expect(await scheduled(wf.id)).toBe('0');
    });

    it('removeInTx unschedules and deletes', async () => {
      const wf = await newWorkflow();
      const made = await run((tx) => invokers.createInTx(tx, ctx, wf.id, SCHEDULE, 'daily_chase'));
      expect(await scheduled(wf.id)).toBe('1');
      await run((tx) => invokers.removeInTx(tx, ctx, made.id));
      expect(await invokerRows(wf.id)).toBe('');
      expect(await scheduled(wf.id)).toBe('0');
    });

    it('the validation of the public method stays: a signal invoker needs the correlation path and the transition, a bad cron is refused, the key must be new', async () => {
      const wf = await newWorkflow();
      await expect(run((tx) => invokers.createInTx(tx, ctx, wf.id, { kind: 'manual', mode: 'signal', config: {}, signalTransitionKey: 'go' }, 'sig'))).rejects.toMatchObject({ code: 'validation_failed' });
      await expect(run((tx) => invokers.createInTx(tx, ctx, wf.id, { kind: 'manual', mode: 'signal', config: { correlationPath: '$.ref' } }, 'sig'))).rejects.toMatchObject({ code: 'validation_failed' });
      await expect(run((tx) => invokers.createInTx(tx, ctx, wf.id, { ...SCHEDULE, config: { cron: 'not a cron' } }, 'bad'))).rejects.toMatchObject({ code: 'validation_failed' });
      await run((tx) => invokers.createInTx(tx, ctx, wf.id, { kind: 'manual', mode: 'signal', config: { correlationPath: '$.ref' }, signalTransitionKey: 'go' }, 'sig'));
      await expect(run((tx) => invokers.createInTx(tx, ctx, wf.id, WEBHOOK, 'sig'))).rejects.toBeTruthy();
      expect(await invokerRows(wf.id)).toBe('sig:manual:true:false');
    });

    it('asks no right of the caller: a member with no design right can run the helpers, and the public methods refuse the same member', async () => {
      const wf = await newWorkflow();
      await expect(db.withTenant(plain, (tx) => tx.selectNoFrom((eb) => eb.val(1).as('x')).execute())).resolves.toBeTruthy();
      await expect(invokers.create(plain, wf.id, WEBHOOK)).rejects.toBeTruthy();
      const made = await run((tx) => invokers.createInTx(tx, plain, wf.id, WEBHOOK, 'crm_webhook'), plain);
      await run((tx) => invokers.updateInTx(tx, plain, made.id, { enabled: false }), plain);
      await expect(invokers.update(plain, made.id, { enabled: true })).rejects.toBeTruthy();
      await expect(invokers.remove(plain, made.id)).rejects.toBeTruthy();
      await run((tx) => invokers.removeInTx(tx, plain, made.id), plain);
      expect(await invokerRows(wf.id)).toBe('');
    });

    it('rolls back with the caller (the row and the schedule), and commits with it', async () => {
      const wf = await newWorkflow();
      await expect(run(async (tx) => { await invokers.createInTx(tx, ctx, wf.id, SCHEDULE, 'daily_chase'); throw boom; })).rejects.toThrow('last step failed');
      expect(await invokerRows(wf.id)).toBe('');
      expect(await scheduled(wf.id)).toBe('0');
      const made = await run((tx) => invokers.createInTx(tx, ctx, wf.id, SCHEDULE, 'daily_chase'));
      await expect(run(async (tx) => { await invokers.removeInTx(tx, ctx, made.id); throw boom; })).rejects.toThrow('last step failed');
      expect(await invokerRows(wf.id)).toBe('daily_chase:schedule:true:false');
      expect(await scheduled(wf.id)).toBe('1');
    });

    it('the public create still stores no key of its own (the database names it), as before', async () => {
      const wf = await newWorkflow();
      const made = await invokers.create(ctx, wf.id, WEBHOOK);
      expect(made.hasSecret).toBe(false);
      expect(await one(`select key s from public.invokers where workspace_id = $1 and id = $2`, [ws, made.id])).toMatch(/^webhook(-\d+)?$/);
    });

    it('refuses a transaction opened for another workspace and writes nothing', async () => {
      const wf = await newWorkflow();
      const made = await run((tx) => invokers.createInTx(tx, ctx, wf.id, WEBHOOK, 'crm_webhook'));
      const other: TenantContext = { ...ctx, workspaceId: '00000000-0000-4000-8000-0000000000aa' };
      const mismatch = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: 'TxWorkspaceMismatchError', code: 'internal' });
      await mismatch(run((tx) => invokers.createInTx(tx, other, wf.id, WEBHOOK, 'other')));
      await mismatch(run((tx) => invokers.updateInTx(tx, other, made.id, { enabled: false })));
      await mismatch(run((tx) => invokers.removeInTx(tx, other, made.id)));
      expect(await invokerRows(wf.id)).toBe('crm_webhook:webhook:true:false');
    });

    describe('a fan-out is judged inside the transaction, as the person the context names', () => {
      const fan = (tableId: string) => ({ kind: 'schedule', mode: 'start', config: { cron: '0 6 * * 1', fanOut: { tableId, keyTemplate: '{{rowId}}' } }, inputMapping: { ref: '$.payload.rowId' } }) as const;
      // the creator of a key: a member who sees only the rows they created (a row scope), acting through a key (a system actor that carries the key id)
      const keyOf = (userId: string): TenantContext => ({ ...ctx, actor: { kind: 'system', userId, roles: [], attributes: {}, apiKeyId: '00000000-0000-4000-8000-0000000000f1' } });
      let scoped: string;
      let open: string;
      beforeAll(async () => {
        scoped = (await makeTable(ws, 'alice', key('fan_scoped'), [colReq('text', { key: 'code' })])).id;
        await setGrant(ws, scoped, 'member', ['view'], { view: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
        open = (await makeTable(ws, 'alice', key('fan_open'), [colReq('text', { key: 'code' })])).id;
      });

      it('a key whose creator has a row scope is refused (the key itself would see every row), and nothing is written', async () => {
        const wf = await newWorkflow();
        await expect(run((tx) => invokers.createInTx(tx, keyOf(SEED.users.bob), wf.id, fan(scoped), 'weekly'), keyOf(SEED.users.bob))).rejects.toMatchObject({ code: 'validation_failed', message: expect.stringMatching(/some rows/) });
        expect(await invokerRows(wf.id)).toBe('');
      });

      it('a key whose creator sees every row, and a person who does, are allowed; a person with a row scope is refused as before', async () => {
        const wf = await newWorkflow();
        await run((tx) => invokers.createInTx(tx, keyOf(SEED.users.alice), wf.id, fan(scoped), 'by_key'), keyOf(SEED.users.alice));
        await run((tx) => invokers.createInTx(tx, ctx, wf.id, fan(scoped), 'by_owner'));
        await run((tx) => invokers.createInTx(tx, keyOf(SEED.users.bob), wf.id, fan(open), 'open_by_key'), keyOf(SEED.users.bob));
        await expect(run((tx) => invokers.createInTx(tx, plain, wf.id, fan(scoped), 'by_member'), plain)).rejects.toMatchObject({ code: 'validation_failed', message: expect.stringMatching(/some rows/) });
        expect(await invokerRows(wf.id)).toBe('by_key:schedule:true:false,by_owner:schedule:true:false,open_by_key:schedule:true:false');
      });

      it('an update that turns an invoker into a fan-out over a scoped table is judged the same way', async () => {
        const wf = await newWorkflow();
        const made = await run((tx) => invokers.createInTx(tx, ctx, wf.id, SCHEDULE, 'weekly'));
        const as = keyOf(SEED.users.bob);
        await expect(run((tx) => invokers.updateInTx(tx, as, made.id, fan(scoped)), as)).rejects.toMatchObject({ code: 'validation_failed' });
      });

      it('a context with no person fails closed', async () => {
        const wf = await newWorkflow();
        const nobody: TenantContext = { ...ctx, actor: { kind: 'system', userId: null, roles: [], attributes: {} } };
        await expect(run((tx) => invokers.createInTx(tx, nobody, wf.id, fan(open), 'weekly'), nobody)).rejects.toMatchObject({ code: 'forbidden' });
      });
    });
  });

  describe('samples', () => {
    it('createInTx saves the sample and takes NO rate-limit token, where the public create takes one', async () => {
      const wf = await newWorkflow();
      const made = await run((tx) => samples.createInTx(tx, ctx, wf.id, SAMPLE));
      expect(made.name).toBe('Happy path');
      expect(await sampleRows(wf.id)).toBe('Happy path');
      expect(await buckets(wf.id)).toBe('0');
      await samples.create(ctx, wf.id, { ...SAMPLE, name: 'Second' });
      expect(await buckets(wf.id)).toBe('1');
    });

    it('keeps the quota, the transition check, the duplicate name and the masking of the public method', async () => {
      const wf = await newWorkflow();
      await run(async (tx) => {
        for (let i = 0; i < 50; i++) await samples.createInTx(tx, ctx, wf.id, { ...SAMPLE, name: `s${i}` });
      });
      await expect(run((tx) => samples.createInTx(tx, ctx, wf.id, { ...SAMPLE, name: 'one too many' }))).rejects.toMatchObject({ code: 'quota_exceeded' });
      const wf2 = await newWorkflow();
      await expect(run((tx) => samples.createInTx(tx, ctx, wf2.id, { ...SAMPLE, transitionKey: 'nowhere' }))).rejects.toMatchObject({ code: 'validation_failed' });
      await run((tx) => samples.createInTx(tx, ctx, wf2.id, SAMPLE));
      await expect(run((tx) => samples.createInTx(tx, ctx, wf2.id, SAMPLE))).rejects.toMatchObject({ code: 'duplicate_key' });
      const masked = await run((tx) => samples.createInTx(tx, ctx, wf2.id, { ...SAMPLE, name: 'Masked', input: { token: 'abc' } }));
      expect(masked.input).toEqual({ token: '•••' });
    });

    it('updateInTx and removeInTx change and delete the sample, with an audit entry that holds the name and no value', async () => {
      const wf = await newWorkflow();
      const made = await run((tx) => samples.createInTx(tx, ctx, wf.id, { ...SAMPLE, input: { note: 'canary_first_value' } }));
      const upd = await run((tx) => samples.updateInTx(tx, ctx, wf.id, made.id, { input: { note: 'canary_second_value' }, expected: { committed: false } }));
      expect(upd.input).toEqual({ note: 'canary_second_value' });
      await run((tx) => samples.removeInTx(tx, ctx, wf.id, made.id));
      expect(await sampleRows(wf.id)).toBe('');
      expect(await buckets(wf.id)).toBe('0');
      const saved = await audit('workflow.sample.saved', wf.id);
      expect(saved.at(-1)!.data).toEqual({ sampleId: made.id, name: 'Happy path', transitionKey: 'go' });
      expect(JSON.stringify([...saved, ...(await audit('workflow.sample.updated', wf.id)), ...(await audit('workflow.sample.deleted', wf.id))])).not.toMatch(/canary_|note/);
    });

    it('asks no right of the caller, and rolls back with the caller', async () => {
      const wf = await newWorkflow();
      await expect(samples.create(plain, wf.id, SAMPLE)).rejects.toBeTruthy();
      const made = await run((tx) => samples.createInTx(tx, plain, wf.id, SAMPLE), plain);
      await expect(run(async (tx) => { await samples.removeInTx(tx, ctx, wf.id, made.id); throw boom; })).rejects.toThrow('last step failed');
      expect(await sampleRows(wf.id)).toBe('Happy path');
      await expect(run(async (tx) => { await samples.createInTx(tx, ctx, wf.id, { ...SAMPLE, name: 'Other' }); throw boom; })).rejects.toThrow('last step failed');
      expect(await sampleRows(wf.id)).toBe('Happy path');
    });

    it('refuses a transaction opened for another workspace and writes nothing', async () => {
      const wf = await newWorkflow();
      const made = await run((tx) => samples.createInTx(tx, ctx, wf.id, SAMPLE));
      const other: TenantContext = { ...ctx, workspaceId: '00000000-0000-4000-8000-0000000000aa' };
      const mismatch = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: 'TxWorkspaceMismatchError', code: 'internal' });
      await mismatch(run((tx) => samples.createInTx(tx, other, wf.id, { ...SAMPLE, name: 'Other' })));
      await mismatch(run((tx) => samples.updateInTx(tx, other, wf.id, made.id, { name: 'Renamed' })));
      await mismatch(run((tx) => samples.removeInTx(tx, other, wf.id, made.id)));
      expect(await sampleRows(wf.id)).toBe('Happy path');
    });
  });

  describe('workflow grant removal', () => {
    const grantRows = (wf: string) => one(`select coalesce(string_agg(role_key, ',' order by role_key), '') s from public.workflow_access where workspace_id = $1 and workflow_id = $2`, [ws, wf]);
    const GRANT = { canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false };

    it('deleteWorkflowGrantInTx removes the one role, audits the flags it held, and hands back the access-cache work (not run)', async () => {
      const wf = await newWorkflow();
      await run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'clerk', GRANT));
      await run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'member', GRANT));
      const { post } = await run((tx) => wfAccess.deleteWorkflowGrantInTx(tx, ctx, wf.id, 'clerk'));
      expect(post.map((p) => p.name)).toEqual(['access-cache-invalidate']);
      expect(await grantRows(wf.id)).toBe('member');
      const last = (await audit('access.workflow', wf.id)).at(-1)!;
      expect(last.data).toMatchObject({ roleKey: 'clerk', before: { canStart: true }, after: null });
    });

    it('a grant that is not there is not_found, rolls back with the caller, and refuses another workspace', async () => {
      const wf = await newWorkflow();
      await expect(run((tx) => wfAccess.deleteWorkflowGrantInTx(tx, ctx, wf.id, 'clerk'))).rejects.toMatchObject({ code: 'not_found' });
      await run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'clerk', GRANT));
      await expect(run(async (tx) => { await wfAccess.deleteWorkflowGrantInTx(tx, ctx, wf.id, 'clerk'); throw boom; })).rejects.toThrow('last step failed');
      expect(await grantRows(wf.id)).toBe('clerk');
      const other: TenantContext = { ...ctx, workspaceId: '00000000-0000-4000-8000-0000000000aa' };
      await expect(run((tx) => wfAccess.deleteWorkflowGrantInTx(tx, other, wf.id, 'clerk'))).rejects.toMatchObject({ name: 'TxWorkspaceMismatchError' });
      expect(await grantRows(wf.id)).toBe('clerk');
    });

    it('rule 7 stays: a non-admin cannot take away the access of a role they hold, and a system actor is refused', async () => {
      const wf = await newWorkflow();
      await run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'clerk', GRANT));
      await run((tx) => wfAccess.putWorkflowGrantInTx(tx, ctx, wf.id, 'member', GRANT));
      await expect(run((tx) => wfAccess.deleteWorkflowGrantInTx(tx, plain, wf.id, 'member'), plain)).rejects.toMatchObject({ code: 'not_grantable' });
      const system: TenantContext = { ...ctx, actor: { kind: 'system', userId: null, roles: [], attributes: {} } as never };
      await expect(run((tx) => wfAccess.deleteWorkflowGrantInTx(tx, system, wf.id, 'clerk'), system)).rejects.toMatchObject({ code: 'forbidden' });
      expect(await grantRows(wf.id)).toBe('clerk,member');
    });
  });
});
