// LIM-UNPUBLISH-T4: `UnpublishService`. Retires one published version, moves the pointer to the fallback (the previous published version, when the publish
// gates let the actor activate it) or to none, releases and re-registers rule usages, counts open runs, audits, and syncs the status column after the commit.
// There is no HTTP route yet (T6): the tests call the service with a tenant context. Fictional data only (parcel_intake, shipments). Tag `[engine]`.
import type { JsonLogic, NamedCheck, RunDTO } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { TxWorkspaceMismatchError } from '../../src/common/assert-tx-workspace';
import { PlatformError } from '../../src/common/errors';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { ActivationGates } from '../../src/modules/engine/activation-gates';
import { BindingsService } from '../../src/modules/engine/bindings.service';
import { UnpublishService } from '../../src/modules/engine/engine.service';
import { AuditService } from '../../src/modules/workspace/audit.service';
import { RuleUsages } from '../../src/modules/rules/usages';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { addRole, colReq, defineAttr, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

jest.setTimeout(240_000);

const hubIsMine: JsonLogic = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };
const FEE_CAP = {
  inputs: { amount: { type: 'number', required: true } },
  params: {},
  body: { '<=': [{ var: 'amount' }, 500] },
  output: { type: 'boolean' },
  tests: [{ name: 'small', input: { amount: 450 }, expect: true }],
};
const ruleCheck = (key: string, rule: object): NamedCheck => ({ key, label: key, rule: rule as NamedCheck['rule'], message: `${key} failed`, severity: 'block' });
const STATES = [
  { key: 'start', name: 'Start', kind: 'initial' },
  { key: 'review', name: 'Review', kind: 'normal' },
  { key: 'done', name: 'Done', kind: 'final' },
] as const;
const TRANSITIONS = [
  { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
  { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
];

describe('[engine] UnpublishService', () => {
  let t: TestApp;
  let db: DbService;
  let svc: UnpublishService;
  let ws: string;
  let tableId: string;
  let secretsTableId: string;
  let n = 0;

  const ctxOf = (user: SeedUser, roles: string[]): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users[user], roles, attributes: {} }, requestId: `req-unpublish-${user}` });
  const alice = (): TenantContext => ctxOf('alice', ['owner']);
  const carol = (): TenantContext => ctxOf('carol', ['member', 'designer']); // design + publish_workflows, no ledger_post, no manage on the secrets table
  const dave = (): TenantContext => ctxOf('dave', ['member', 'designer_only']); // design_workflows only

  const draftOf = async (workflowId: string): Promise<string> => {
    const d = await as('alice').post(`/v1/workflows/${workflowId}/draft`).send({});
    expect(d.status).toBe(200);
    return (d.body as { id: string }).id;
  };
  const publish = async (versionId: string) => {
    const r = await as('alice').post(`/v1/workflow-versions/${versionId}/publish`).send({});
    expect([r.status, r.body.code, r.body.details ?? r.body.message]).toEqual([200, undefined, undefined]);
  };
  /** A new draft copy of the published version, published as the next version. */
  const nextVersion = async (workflowId: string, edit?: (draftId: string) => Promise<void>): Promise<string> => {
    const d = await draftOf(workflowId);
    if (edit) await edit(d);
    await publish(d);
    return d;
  };
  const pointerOf = async (workflowId: string) => (await adminSql<{ p: string | null }>(`select published_version_id as p from public.workflows where id = $1`, [workflowId]))[0]!.p;
  const statusOf = async (versionId: string) => (await adminSql<{ s: string }>(`select status as s from public.workflow_versions where id = $1`, [versionId]))[0]!.s;
  const audit = (action: string, targetId: string) =>
    adminSql<{ data: Record<string, any>; target_id: string }>(`select data, target_id from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3 order by created_at, id`, [ws, action, targetId]);
  const auditCount = async (action: string, targetId: string) => (await audit(action, targetId)).length;
  const usageConsumers = async (versionIds: string[]) =>
    (await adminSql<{ consumer_id: string }>(`select distinct consumer_id from public.rule_usages where workspace_id = $1 and consumer_kind = 'workflow_version' and consumer_id = any($2::uuid[])`, [ws, versionIds])).map((r) => r.consumer_id);
  const optionValues = async (columnId: string): Promise<string[]> =>
    ((await adminSql<{ options: { choices?: { value: string }[] } | null }>(`select options from public.data_columns where id = $1`, [columnId]))[0]!.options?.choices ?? []).map((c) => c.value);
  const statusColumnOf = async (workflowId: string): Promise<string> => ((await as('alice').get(`/v1/workflows/${workflowId}`)).body as { statusColumnId: string }).statusColumnId;
  const startRun = async (workflowId: string, input: Record<string, unknown> = {}): Promise<RunDTO> => {
    const r = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input });
    expect([r.status, r.body.code, r.body.details]).toEqual([201, undefined, undefined]);
    return r.body as RunDTO;
  };
  /** Runs `sql` against a published/archived version (its graph is locked) with the lock trigger off. */
  const unlocked = async (sqlText: string, params: unknown[]): Promise<void> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      await c.query(sqlText, params);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
  };
  const graphOf = async (versionId: string) => (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string; key: string }[]; transitions: { id: string; key: string }[] };
  const transitionIdOf = async (versionId: string, key: string) => (await graphOf(versionId)).transitions.find((x) => x.key === key)!.id;

  /** A published parcel_intake workflow (start, review, done), bound to shipments unless `bound` is false. */
  const wf = (over: { bound?: boolean; key?: string; transitions?: object[]; states?: object[]; checks?: NamedCheck[] } = {}) => {
    const k = ++n;
    return makeWorkflow(ws, 'alice', {
      key: over.key ?? `parcel_intake_${k}`,
      states: (over.states ?? STATES) as never,
      transitions: (over.transitions ?? TRANSITIONS.map((x) => (over.checks && x.key === 'finish' ? { ...x, checks: over.checks } : x))) as never,
      ...(over.bound === false ? {} : { binding: { tableId, statusColumn: { key: `stage_${k}`, label: 'Stage' } } }),
    });
  };
  /** v1 published, v2 published (v1 archived). */
  const pair = async (over: Parameters<typeof wf>[0] = {}, edit?: (draftId: string) => Promise<void>) => {
    const w = await wf(over);
    const v2 = await nextVersion(w.workflowId, edit);
    return { workflowId: w.workflowId, v1: w.versionId, v2 };
  };
  const fail = async (p: Promise<unknown>): Promise<{ code?: string; details?: Record<string, unknown>; message: string }> => {
    try {
      await p;
    } catch (e) {
      return e as never;
    }
    throw new Error('expected the call to fail');
  };

  beforeAll(async () => {
    t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
    db = t.app.get(DbService);
    svc = t.app.get(UnpublishService);
    jest.spyOn(t.app.get(RateLimitService), 'take').mockResolvedValue({ allowed: true, retryAfterSeconds: 0 } as never);
    ws = (await makeWorkspace('alice', { carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    await defineAttr(ws, 'hub', 'text');
    await grantPermissionRole(ws, 'carol', 'designer', ['design_workflows', 'publish_workflows']);
    await grantPermissionRole(ws, 'dave', 'designer_only', ['design_workflows']);
    tableId = (await makeTable(ws, 'alice', 'shipments_unpublish', [colReq('text', { key: 'hub' })])).id;
    for (const role of ['member', 'approver', 'designer', 'designer_only']) await setColumnLevel(ws, tableId, 'hub', role, 'read'); // a hub scope may only read a column no role can edit
    secretsTableId = (await makeTable(ws, 'alice', 'shipment_notes_unpublish', [colReq('text', { key: 'body' })])).id;
    await adminSql(`insert into ledger_buckets (workspace_id, key, label) values ($1,'available','Available')`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label) values ($1,'cust','Cust'),($1,'shop','Shop')`, [ws]);
    await adminSql(`insert into public.event_types (workspace_id, key, name, payload_schema) values ($1, 'parcel.finished', 'parcel.finished', '{}'::jsonb)`, [ws]);
  }, 90_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('unpublish v2 of 2 falls back to v1: pointer v1, v1 published, v2 retired, audit workflow.unpublished', async () => {
    const w = await pair();
    const [{ published_at: v1PublishedAt }] = await adminSql<{ published_at: string }>(`select published_at::text from public.workflow_versions where id = $1`, [w.v1]);
    const r = await svc.unpublish(alice(), w.v2, { reason: 'wrong fee table in v2' });
    expect(r).toMatchObject({
      changed: true,
      version: { id: w.v2, status: 'retired', version: 2 },
      published: { id: w.v1, version: 1 },
      fallback: { requested: 'auto', versionId: w.v1, version: 1, skipped: null },
      openRuns: 0,
      statusSync: 'queued',
    });
    expect(await pointerOf(w.workflowId)).toBe(w.v1);
    expect([await statusOf(w.v1), await statusOf(w.v2)]).toEqual(['published', 'retired']);
    // the fallback keeps the publish time of its original publish
    expect((await adminSql<{ published_at: string }>(`select published_at::text from public.workflow_versions where id = $1`, [w.v1]))[0]!.published_at).toBe(v1PublishedAt);
    const [entry] = await audit('workflow.unpublished', w.v2);
    expect(entry!.data).toMatchObject({
      workflowId: w.workflowId,
      version: 2,
      fallbackVersionId: w.v1,
      fallbackVersion: 1,
      requested: 'auto',
      openRuns: 0,
      boundTableId: tableId,
      startPolicy: 'manual',
      enabledInvokers: {},
      reason: 'wrong fee table in v2',
      source: 'api',
    });
    expect(await auditCount('workflow.unpublish_fallback_skipped', w.v2)).toBe(0);
  });

  test('unpublish the only published version: pointer null, no archived candidate, status options untouched', async () => {
    const w = await wf();
    const column = await statusColumnOf(w.workflowId);
    const before = await optionValues(column);
    expect(before).toEqual(['start', 'review', 'done']);
    const r = await svc.unpublish(alice(), w.versionId);
    expect(r).toMatchObject({ changed: true, published: null, fallback: { requested: 'auto', versionId: null, version: null, skipped: null }, statusSync: 'none' });
    expect(await pointerOf(w.workflowId)).toBeNull();
    expect(await statusOf(w.versionId)).toBe('retired');
    expect(await optionValues(column)).toEqual(before);
    expect(await auditCount('workflow.unpublish_fallback_skipped', w.versionId)).toBe(0);
  });

  test('unpublish with fallback none leaves the pointer null even when v1 exists', async () => {
    const w = await pair();
    const r = await svc.unpublish(alice(), w.v2, { fallback: 'none' });
    expect(r).toMatchObject({ changed: true, published: null, fallback: { requested: 'none', versionId: null, skipped: null }, statusSync: 'none' });
    expect(await pointerOf(w.workflowId)).toBeNull();
    expect([await statusOf(w.v1), await statusOf(w.v2)]).toEqual(['archived', 'retired']);
    expect((await audit('workflow.unpublished', w.v2))[0]!.data).toMatchObject({ requested: 'none', fallbackVersionId: null });
  });

  test('open runs on the retired version keep their version_id, fire transitions, escalation timers and emitters after the unpublish', async () => {
    const k = ++n;
    const base = await makeWorkflow(ws, 'alice', {
      key: `parcel_intake_${k}`,
      states: [...STATES] as never,
      transitions: TRANSITIONS as never,
      timers: [{ key: 'nudge', stateKey: 'start', afterMinutes: 30, businessHours: false, action: 'notify', transitionKey: null, roles: ['admin'] }],
      emitters: [{ emitOn: 'state_enter', stateKey: 'done', target: 'event', config: { eventType: 'parcel.finished' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }],
    } as never);
    const v2 = await nextVersion(base.workflowId);
    const runs = [await startRun(base.workflowId), await startRun(base.workflowId)];
    const timerOf = async (runId: string) => (await adminSql<{ status: string }>(`select status from public.run_timers where run_id = $1 order by created_at desc limit 1`, [runId]))[0]?.status;
    expect(await timerOf(runs[0]!.id)).toBe('pending');

    const r = await svc.unpublish(alice(), v2);
    expect(r).toMatchObject({ changed: true, openRuns: 2, published: { id: base.versionId } });
    expect((await audit('workflow.unpublished', v2))[0]!.data.openRuns).toBe(2);
    const versions = await adminSql<{ version_id: string; status: string }>(`select version_id, status from public.workflow_runs where workflow_id = $1`, [base.workflowId]);
    expect(versions.map((x) => [x.version_id, x.status])).toEqual([[v2, 'running'], [v2, 'running']]);

    // the first run still moves on the retired version: its transitions fire, the timer leaves pending, the emitter writes its event
    expect((await as('alice').post(`/v1/runs/${runs[0]!.id}/transitions/submit`).send({ input: {} })).status).toBe(200);
    expect((await as('alice').post(`/v1/runs/${runs[0]!.id}/transitions/finish`).send({ input: {} })).status).toBe(200);
    const done = await adminSql<{ status: string; version_id: string }>(`select status, version_id from public.workflow_runs where id = $1`, [runs[0]!.id]);
    expect(done[0]).toEqual({ status: 'completed', version_id: v2 });
    expect(await timerOf(runs[0]!.id)).not.toBe('pending');
    expect((await adminSql(`select 1 from public.events where workspace_id = $1 and run_id = $2 and type = 'parcel.finished'`, [ws, runs[0]!.id])).length).toBe(1);
    // the other run is untouched: still running with its timer pending
    expect(await timerOf(runs[1]!.id)).toBe('pending');
    expect((await adminSql<{ status: string }>(`select status from public.workflow_runs where id = $1`, [runs[1]!.id]))[0]!.status).toBe('running');
  });

  test('rule usages: retired version keeps them while a run is open and loses them when none is; the fallback gets them back', async () => {
    const rule = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'fee_cap', name: 'fee_cap', kind: 'expression' });
    expect(rule.status).toBe(201);
    const ruleId = (rule.body as { rule: { id: string } }).rule.id;
    expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(FEE_CAP)).status).toBe(200);
    expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
    const checks = [ruleCheck('fee_ok', { rule: ['fee_cap', { amount: { var: 'input.amount' } }] })];

    // no open run: v2 loses its usages, v1 (released by the v2 publish) gets them back
    const quiet = await pair({ bound: false, checks });
    expect(await usageConsumers([quiet.v1, quiet.v2])).toEqual([quiet.v2]);
    await svc.unpublish(alice(), quiet.v2);
    expect(await usageConsumers([quiet.v1, quiet.v2])).toEqual([quiet.v1]);

    // an open run on v2: it keeps them (a run keeps executing the rule it calls); v1 gets them back as well
    const busy = await pair({ bound: false, checks });
    await startRun(busy.workflowId);
    expect(await usageConsumers([busy.v1, busy.v2])).toEqual([busy.v2]);
    const r = await svc.unpublish(alice(), busy.v2);
    expect(r.openRuns).toBe(1);
    expect((await usageConsumers([busy.v1, busy.v2])).sort()).toEqual([busy.v1, busy.v2].sort());

    // and to none with an open run: the retired version keeps its usages
    const lone = await wf({ bound: false, checks });
    await startRun(lone.workflowId);
    await svc.unpublish(alice(), lone.versionId);
    expect(await usageConsumers([lone.versionId])).toEqual([lone.versionId]);
  });

  test('status column options follow the fallback states after commit; stay as they were on none', async () => {
    const withHold = async (d: string): Promise<void> => {
      expect((await as('alice').post(`/v1/workflow-versions/${d}/states`).send({ key: 'hold', name: 'Hold', kind: 'normal' })).status).toBeLessThan(300);
      expect((await as('alice').post(`/v1/workflow-versions/${d}/transitions`).send({ key: 'park', name: 'Park', fromStateKey: 'review', toStateKey: 'hold' })).status).toBeLessThan(300);
    };
    const a = await pair({}, withHold);
    const column = await statusColumnOf(a.workflowId);
    expect(await optionValues(column)).toEqual(['start', 'review', 'hold', 'done']);
    expect((await svc.unpublish(alice(), a.v2)).statusSync).toBe('queued');
    expect(await optionValues(column)).toEqual(['start', 'review', 'done']);

    const b = await pair({}, withHold);
    const columnB = await statusColumnOf(b.workflowId);
    expect((await svc.unpublish(alice(), b.v2, { fallback: 'none' })).statusSync).toBe('none');
    expect(await optionValues(columnB)).toEqual(['start', 'review', 'hold', 'done']);
  });

  test('idempotent: second unpublish of the same version returns changed:false and writes no audit row', async () => {
    const w = await pair();
    await svc.unpublish(alice(), w.v2);
    const again = await svc.unpublish(alice(), w.v2, { fallback: 'none' });
    expect(again).toMatchObject({ changed: false, version: { id: w.v2, status: 'retired' }, published: { id: w.v1, version: 1 }, statusSync: 'none' });
    expect(await auditCount('workflow.unpublished', w.v2)).toBe(1);
    expect(await pointerOf(w.workflowId)).toBe(w.v1); // the repeat moved nothing
    // a retired version whose workflow points nowhere reports published: null
    const solo = await wf({ bound: false });
    await svc.unpublish(alice(), solo.versionId);
    expect(await svc.unpublish(alice(), solo.versionId)).toMatchObject({ changed: false, published: null });
    expect(await auditCount('workflow.unpublished', solo.versionId)).toBe(1);
  });

  test('unpublish of an archived or draft version is 409 not_published; a published version the pointer does not name is 409 pointer_mismatch; nothing changes', async () => {
    const w = await pair();
    const draft = await draftOf(w.workflowId);
    const archived = await fail(svc.unpublish(alice(), w.v1));
    expect([archived.code, archived.details]).toEqual(['conflict', { reason: 'not_published', status: 'archived' }]);
    const drafted = await fail(svc.unpublish(alice(), draft));
    expect([drafted.code, drafted.details]).toEqual(['conflict', { reason: 'not_published', status: 'draft' }]);
    await adminSql(`update public.workflows set published_version_id = null where id = $1`, [w.workflowId]);
    const mismatch = await fail(svc.unpublish(alice(), w.v2));
    expect([mismatch.code, mismatch.details]).toEqual(['conflict', { reason: 'pointer_mismatch' }]);
    expect(await statusOf(w.v2)).toBe('published');
    for (const id of [w.v1, w.v2, draft]) expect(await auditCount('workflow.unpublished', id)).toBe(0);
    expect((await fail(svc.unpublish(alice(), '00000000-0000-4000-8000-000000000000'))).code).toBe('not_found');
  });

  test('permission: a designer without the publish right gets 403 and nothing changes; unpublishInTx itself checks nothing (the caller owns the right)', async () => {
    const w = await pair();
    const denied = await fail(svc.unpublish(dave(), w.v2));
    expect([denied.code, denied.details]).toEqual(['missing_permission', { permission: 'publish_workflows' }]);
    expect(await pointerOf(w.workflowId)).toBe(w.v2);
    expect(await auditCount('workflow.unpublished', w.v2)).toBe(0);
    // publish_workflows is enough
    expect((await svc.unpublish(carol(), w.v2)).changed).toBe(true);
    // the in-transaction helper does not look at rights: config apply (which checks publish_workflows) is its caller
    const x = await pair();
    const { result } = await db.withTenant(dave(), (tx) => svc.unpublishInTx(tx, dave(), x.v2, { fallback: 'none', source: 'config_apply' }));
    expect(result.changed).toBe(true);
    expect((await audit('workflow.unpublished', x.v2))[0]!.data.source).toBe('config_apply');
  });

  test('a failing status sync after commit does not undo the unpublish and audits workflow.status_sync_failed', async () => {
    const w = await pair();
    const spy = jest.spyOn(t.app.get(BindingsService), 'syncOptions').mockRejectedValue(new Error('ddl lock timeout'));
    try {
      const r = await svc.unpublish(alice(), w.v2);
      expect(r).toMatchObject({ changed: true, statusSync: 'queued', published: { id: w.v1 } });
      expect(spy).toHaveBeenCalledTimes(2); // retried once
    } finally {
      spy.mockRestore();
    }
    expect(await pointerOf(w.workflowId)).toBe(w.v1);
    expect(await statusOf(w.v2)).toBe('retired');
    const [failed] = await audit('workflow.status_sync_failed', w.v1);
    expect(failed!.data).toMatchObject({ workflowId: w.workflowId, error: 'ddl lock timeout' });
  });

  describe('fallback gates: a fallback the actor could not have published lands on none, still retiring the version', () => {
    const skipped = (r: Awaited<ReturnType<UnpublishService['unpublish']>>, gates: string[]) => {
      expect(r).toMatchObject({ changed: true, published: null, fallback: { requested: 'auto', versionId: null, version: null, skipped: { gates } }, statusSync: 'none' });
    };
    const expectRetiredToNone = async (w: { workflowId: string; v1: string; v2: string }, gates: string[]) => {
      expect(await pointerOf(w.workflowId)).toBeNull();
      expect([await statusOf(w.v1), await statusOf(w.v2)]).toEqual(['archived', 'retired']);
      const [entry] = await audit('workflow.unpublish_fallback_skipped', w.v2);
      expect(entry!.data).toEqual({ workflowId: w.workflowId, version: 2, gates, candidateVersion: 1 });
      expect((await audit('workflow.unpublished', w.v2))[0]!.data).toMatchObject({ fallbackVersionId: null, requested: 'auto' });
    };

    test('fallback skipped: validation (the fallback no longer validates)', async () => {
      const w = await pair();
      await unlocked(`update public.transitions set allowed_roles = '{ghost_role}' where version_id = $1 and key = 'finish'`, [w.v1]);
      skipped(await svc.unpublish(alice(), w.v2), ['validation']);
      await expectRetiredToNone(w, ['validation']);
    });

    test('fallback skipped: hub_scope (the retired version carries a hub scope the fallback lacks, actor is not admin); an owner lands on the fallback and the audit names the fallback id', async () => {
      const scoped = async (): Promise<{ workflowId: string; v1: string; v2: string }> => {
        const w = await pair();
        // the scope is written onto the published v2 with the lock trigger off (publish validation would refuse an editable hub column)
        await unlocked(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 'finish'`, [w.v2, JSON.stringify(hubIsMine)]);
        return w;
      };
      const a = await scoped();
      skipped(await svc.unpublish(carol(), a.v2), ['hub_scope']);
      await expectRetiredToNone(a, ['hub_scope']);
      expect(await auditCount('workflow.hub_scope_changed', a.v1)).toBe(0);

      const b = await scoped();
      expect((await svc.unpublish(alice(), b.v2)).published).toEqual({ id: b.v1, version: 1 });
      const [changed] = await audit('workflow.hub_scope_changed', b.v1);
      expect(changed!.data).toMatchObject({ workflowId: b.workflowId, transitions: [{ key: 'finish', before: hubIsMine, after: null }] });
    });

    test('fallback skipped: hub_scope_bypass (the fallback has an unscoped twin of a scoped transition, actor is not admin); an owner lands with an allowed bypass audit', async () => {
      const bypass = async (): Promise<{ workflowId: string; v1: string; v2: string }> => {
        const w = await wf({ transitions: [...TRANSITIONS, { key: 'dup', name: 'Dup', fromStateKey: 'review', toStateKey: 'done' }] });
        const v2 = await nextVersion(w.workflowId);
        await unlocked(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 'finish'`, [w.versionId, JSON.stringify(hubIsMine)]);
        return { workflowId: w.workflowId, v1: w.versionId, v2 };
      };
      const a = await bypass();
      skipped(await svc.unpublish(carol(), a.v2), ['hub_scope_bypass']);
      await expectRetiredToNone(a, ['hub_scope_bypass']);
      // spec §8: the refused bypass audit is committed by the gate in its own transaction, so it outlives the rolled-back gate run (the unpublish succeeded)
      expect((await audit('workflow.hub_scope_bypass', a.v1)).map((r) => r.data.outcome)).toEqual(['refused']);

      const b = await bypass();
      expect((await svc.unpublish(alice(), b.v2)).published).toEqual({ id: b.v1, version: 1 });
      const rows = await audit('workflow.hub_scope_bypass', b.v1);
      expect(rows.map((r) => r.data.outcome)).toEqual(['allowed']);
    });

    /** v1 and v2 both carry a `ledger_post` effect (a copy), published by the owner. */
    const ledgerPair = async (edit?: (d: string) => Promise<void>) => {
      const effect = { key: 'p', kind: 'ledger_post', table: '', ledger: { lines: [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: 'shop', bucket: 'available', amount: '500' }] } };
      const created = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key: `parcel_intake_${++n}`, name: 'Ledger intake' });
      const w = created.body as { id: string; versions: { id: string }[] };
      const v1 = w.versions[0]!.id;
      expect((await as('alice').patch(`/v1/transitions/${await transitionIdOf(v1, 'finish')}`).send({ commitEffects: [effect] })).status).toBe(200);
      await publish(v1);
      return { workflowId: w.id, v1, v2: await nextVersion(w.id, edit) };
    };

    test('fallback skipped: ledger_post (the fallback posts to the ledger, actor lacks the right); gate audits are written only on activation', async () => {
      const a = await ledgerPair();
      skipped(await svc.unpublish(carol(), a.v2), ['ledger_post']);
      await expectRetiredToNone(a, ['ledger_post']);
      expect(await auditCount('workflow.ledger_post', a.v1)).toBe(1); // only v1's own publish
    });

    test('owner with the same facts lands on the fallback and the gate audit rows carry the fallback version id', async () => {
      const a = await ledgerPair();
      expect(await auditCount('workflow.ledger_post', a.v1)).toBe(1); // v1's own publish
      expect((await svc.unpublish(alice(), a.v2)).published).toEqual({ id: a.v1, version: 1 });
      const rows = await audit('workflow.ledger_post', a.v1);
      expect(rows).toHaveLength(2); // the activation audit names the fallback version id as its target
      expect(rows[1]!.data).toMatchObject({ workflowId: a.workflowId });
    });

    /** v1 and v2 both have a `read_as: workflow` transition reading the secrets-style table. */
    const readAs = async (): Promise<{ workflowId: string; v1: string; v2: string }> => {
      const fn = await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: `reader_fn_${++n}`, name: 'reader' });
      const fnId = (fn.body as { id: string }).id;
      const fd = (await as('alice').post(`/v1/functions/${fnId}/draft`)).body as { id: string };
      const obj = { type: 'object', 'x-wb-type': 'object', properties: {} };
      const checkOut = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' }, message: { type: 'string', 'x-wb-type': 'text' } }, required: ['ok'] };
      const code = "(i) => ({ ok: i.open.length === 0, message: 'open rows: ' + i.open.length })";
      expect((await as('alice').put(`/v1/function-versions/${fd.id}`).send({ inputSchema: obj, outputSchema: checkOut, code, tests: [{ name: 't', input: { open: [] }, expect: { ok: true, message: 'open rows: 0' } }] })).status).toBe(200);
      expect((await as('alice').post(`/v1/function-versions/${fd.id}/publish`)).status).toBe(200);
      const ref = { functionId: fnId, versionId: null, bindings: [{ name: 'open', kind: 'query' as const, table: 'shipment_notes_unpublish' }] };
      const check = { key: 'c1', label: 'Check', function: ref, message: 'no', severity: 'block' } as NamedCheck;
      const w = await wf({ bound: false, transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done', readAs: 'workflow', checks: [check] }] });
      const v1 = w.versionId;
      return { workflowId: w.workflowId, v1, v2: await nextVersion(w.workflowId) };
    };

    test('fallback skipped: read_as (the fallback reads a table as the workflow and the actor cannot manage it); an owner lands with a read_as audit', async () => {
      const a = await readAs();
      skipped(await svc.unpublish(carol(), a.v2), ['read_as']);
      await expectRetiredToNone(a, ['read_as']);
      expect(await auditCount('workflow.read_as', a.v1)).toBe(1); // only the audit of v1's own publish
      expect(secretsTableId).toBeTruthy();

      const b = await readAs();
      expect((await svc.unpublish(alice(), b.v2)).published).toEqual({ id: b.v1, version: 1 });
      const rows = await audit('workflow.read_as', b.v1);
      expect(rows).toHaveLength(2); // its own publish, then the activation
      expect(rows[1]!.data).toMatchObject({ workflowId: b.workflowId, transitionKey: 'finish', tableIds: [secretsTableId] });
    });

    test('fallback skipped: open_run_states (an open run on the retired version can reach a state the fallback lacks); a passing gate leaves no audit row behind', async () => {
      const withReview = async (d: string): Promise<void> => {
        expect((await as('alice').post(`/v1/workflow-versions/${d}/states`).send({ key: 'hold', name: 'Hold', kind: 'normal' })).status).toBeLessThan(300);
        expect((await as('alice').post(`/v1/workflow-versions/${d}/transitions`).send({ key: 'park', name: 'Park', fromStateKey: 'start', toStateKey: 'hold' })).status).toBeLessThan(300);
      };
      const a = await ledgerPair(withReview); // the ledger gate passes for an owner and would write an audit row
      const run = await startRun(a.workflowId);
      skipped(await svc.unpublish(alice(), a.v2), ['open_run_states']);
      await expectRetiredToNone(a, ['open_run_states']);
      expect(await auditCount('workflow.ledger_post', a.v1)).toBe(1); // the activation audit was rolled back with the skipped fallback
      expect((await adminSql<{ version_id: string }>(`select version_id from public.workflow_runs where id = $1`, [run.id]))[0]!.version_id).toBe(a.v2);

      // once the run is over the same facts land on the fallback
      const b = await pair({ bound: false }, withReview);
      const open = await startRun(b.workflowId);
      await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where id = $1`, [open.id]);
      expect((await svc.unpublish(alice(), b.v2)).published).toEqual({ id: b.v1, version: 1 });
    });

    // ---- LIM-UNPUBLISH-T4b: the preview writes nothing; a fallback that is not activated leaves no gate audit (review #504 item 1, #509 item 4) ----
    const auditTotal = async (): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::text as n from public.audit_log where workspace_id = $1`, [ws]))[0]!.n);

    test('preview of a fallback that would write ledger_post audit leaves the audit log unchanged; the commit then writes it', async () => {
      const a = await ledgerPair();
      const before = await auditTotal();
      const p = await svc.preview(alice(), a.v2);
      expect(p.fallback).toMatchObject({ versionId: a.v1, skipped: null });
      expect(await auditTotal()).toBe(before);
      expect(await auditCount('workflow.ledger_post', a.v1)).toBe(1); // only v1's own publish
      await svc.unpublish(alice(), a.v2);
      expect(await auditCount('workflow.ledger_post', a.v1)).toBe(2);
    });

    test('preview of a fallback that would write read_as audit leaves the audit log unchanged', async () => {
      const a = await readAs();
      const before = await auditTotal();
      expect((await svc.preview(alice(), a.v2)).fallback).toMatchObject({ versionId: a.v1, skipped: null });
      expect(await auditTotal()).toBe(before);
      expect(await auditCount('workflow.read_as', a.v1)).toBe(1);
    });

    test('preview of a fallback with rule refs leaves no rule usages behind, though its gates and registration passed; the commit registers them', async () => {
      const rule = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'fee_cap_prev', name: 'fee_cap_prev', kind: 'expression' });
      const ruleId = (rule.body as { rule: { id: string } }).rule.id;
      expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(FEE_CAP)).status).toBe(200);
      expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
      const w = await pair({ bound: false, checks: [ruleCheck('fee_ok', { rule: ['fee_cap_prev', { amount: { var: 'input.amount' } }] })] });
      expect(await usageConsumers([w.v1, w.v2])).toEqual([w.v2]);
      expect((await svc.preview(alice(), w.v2)).fallback).toMatchObject({ versionId: w.v1, skipped: null });
      expect(await usageConsumers([w.v1, w.v2])).toEqual([w.v2]); // v1 was registered inside the preview's savepoint and rolled back
      await svc.unpublish(alice(), w.v2);
      expect(await usageConsumers([w.v1, w.v2])).toEqual([w.v1]);
    });

    test('preview of a refused hub_scope_bypass writes no audit row (the real unpublish still writes the refused row in its own transaction)', async () => {
      const w = await wf({ transitions: [...TRANSITIONS, { key: 'dup', name: 'Dup', fromStateKey: 'review', toStateKey: 'done' }] });
      const v2 = await nextVersion(w.workflowId);
      await unlocked(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 'finish'`, [w.versionId, JSON.stringify(hubIsMine)]);
      const before = await auditTotal();
      expect((await svc.preview(carol(), v2)).fallback).toMatchObject({ versionId: null, skipped: { gates: ['hub_scope_bypass'] } });
      expect(await auditTotal()).toBe(before);
      expect(await auditCount('workflow.hub_scope_bypass', w.versionId)).toBe(0);
      await svc.unpublish(carol(), v2);
      expect((await audit('workflow.hub_scope_bypass', w.versionId)).map((r) => r.data.outcome)).toEqual(['refused']);
    });

    test('a fallback whose gates pass but whose rule-usage registration then fails leaves no gate audit behind (the late-failure case of the savepoint)', async () => {
      const a = await ledgerPair();
      const usages = t.app.get(RuleUsages);
      const real = usages.replaceFor.bind(usages);
      const spy = jest.spyOn(usages, 'replaceFor').mockImplementation(async (tx, w, consumer, refs) => {
        if (consumer.id === a.v1) throw new PlatformError('invalid_definition', 'a rule was archived'); // the fallback's registration only
        return real(tx, w, consumer, refs);
      });
      try {
        skipped(await svc.unpublish(alice(), a.v2), ['validation']);
      } finally {
        spy.mockRestore();
      }
      expect(await auditCount('workflow.ledger_post', a.v1)).toBe(1); // the passing ledger gate wrote inside the savepoint, which was rolled back
    });

    test('several failing gates are all reported, in gate order', async () => {
      const w = await ledgerPair();
      await unlocked(`update public.transitions set allowed_roles = '{ghost_role}' where version_id = $1 and key = 'finish'`, [w.v1]);
      skipped(await svc.unpublish(carol(), w.v2), ['validation', 'ledger_post']);
      await expectRetiredToNone(w, ['validation', 'ledger_post']);
    });
  });

  describe('gate run robustness', () => {
    afterEach(() => jest.restoreAllMocks());

    test('a later gate that throws a PlatformError after an earlier gate failed does not fail the unpublish: it retires and lands on none', async () => {
      const w = await pair();
      await unlocked(`update public.transitions set allowed_roles = '{ghost_role}' where version_id = $1 and key = 'finish'`, [w.v1]);
      jest.spyOn(ActivationGates.prototype, 'gateLedgerPost').mockRejectedValue(new PlatformError('invalid_definition', 'the graph is broken'));
      const r = await svc.unpublish(alice(), w.v2);
      expect(r).toMatchObject({ changed: true, published: null, fallback: { skipped: { gates: ['validation'] } } });
      expect(await pointerOf(w.workflowId)).toBeNull();
      expect(await statusOf(w.v2)).toBe('retired');
    });

    test('the same throw with no earlier failure, and any non-PlatformError (a SQL error) even after one, propagate and roll everything back', async () => {
      const a = await pair();
      jest.spyOn(ActivationGates.prototype, 'gateLedgerPost').mockRejectedValue(new PlatformError('invalid_definition', 'the graph is broken'));
      expect((await fail(svc.unpublish(alice(), a.v2))).code).toBe('invalid_definition');
      expect([await pointerOf(a.workflowId), await statusOf(a.v2)]).toEqual([a.v2, 'published']);

      jest.restoreAllMocks(); // publish runs the same gate: build the next fixture unmocked
      const b = await pair();
      await unlocked(`update public.transitions set allowed_roles = '{ghost_role}' where version_id = $1 and key = 'finish'`, [b.v1]);
      jest.spyOn(ActivationGates.prototype, 'gateLedgerPost').mockRejectedValue(Object.assign(new Error('relation "nope" does not exist'), { code: '42P01' }));
      expect((await fail(svc.unpublish(alice(), b.v2))).message).toContain('does not exist');
      expect([await pointerOf(b.workflowId), await statusOf(b.v2), await statusOf(b.v1)]).toEqual([b.v2, 'published', 'archived']);
    });

    test('unpublishInTx rethrows a failed gate run with its savepoint undone: the caller can go on using the same transaction (no "current transaction is aborted")', async () => {
      const w = await pair();
      jest.spyOn(ActivationGates.prototype, 'gateLedgerPost').mockImplementation(async (tx) => {
        await sql`select 1/0`.execute(tx); // a real SQL error, which aborts the transaction unless the savepoint is rolled back
        return { ok: true };
      });
      const after = await db.withTenant(alice(), async (tx) => {
        const err = await fail(svc.unpublishInTx(tx, alice(), w.v2, { fallback: 'auto', source: 'config_apply' }));
        expect(err.message).toContain('division by zero');
        await sql`savepoint caller_sp`.execute(tx);
        const one = await sql<{ one: number }>`select 1 as one`.execute(tx);
        await sql`rollback to savepoint caller_sp`.execute(tx);
        return one.rows[0]!.one;
      });
      expect(after).toBe(1);
      expect([await pointerOf(w.workflowId), await statusOf(w.v2)]).toEqual([w.v2, 'published']);
    });

    test('a failed write of the refused hub_scope_bypass audit is not swallowed as a "later gate error" after an earlier gate failed: the unpublish fails', async () => {
      const w = await wf({ transitions: [...TRANSITIONS, { key: 'dup', name: 'Dup', fromStateKey: 'review', toStateKey: 'done' }] });
      const v2 = await nextVersion(w.workflowId);
      await unlocked(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 'finish'`, [w.versionId, JSON.stringify(hubIsMine)]);
      jest.spyOn(ActivationGates.prototype, 'gateValidation').mockResolvedValue({ ok: false, code: 'validation' } as never);
      const write = AuditService.prototype.write;
      jest.spyOn(AuditService.prototype, 'write').mockImplementation(function (this: AuditService, ...args: Parameters<AuditService['write']>) {
        if (args[2].action === 'workflow.hub_scope_bypass') return Promise.reject(new PlatformError('internal', 'audit store unavailable'));
        return write.apply(this, args);
      });
      expect((await fail(svc.unpublish(carol(), v2))).message).toContain('audit store unavailable');
      expect([await pointerOf(w.workflowId), await statusOf(v2)]).toEqual([v2, 'published']);
    });

    test('an archived rule is turned into the gate validation by the rule-usage registration (commit) and by the preview alike', async () => {
      const rule = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'fee_cap_arch', name: 'fee_cap_arch', kind: 'expression' });
      const ruleId = (rule.body as { rule: { id: string } }).rule.id;
      expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send(FEE_CAP)).status).toBe(200);
      expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
      const checks = [ruleCheck('fee_ok', { rule: ['fee_cap_arch', { amount: { var: 'input.amount' } }] })];
      const w = await pair({ bound: false, checks });
      expect(await usageConsumers([w.v1, w.v2])).toEqual([w.v2]);
      // the rule is archived behind the fallback's back (the archive route refuses while v2 uses it); the validation gate is stubbed so only the usage registration can notice
      await adminSql(`update public.rules set archived_at = now() where id = $1`, [ruleId]);
      jest.spyOn(ActivationGates.prototype, 'gateValidation').mockResolvedValue({ ok: true });
      const preview = await svc.preview(alice(), w.v2);
      expect(preview.fallback).toMatchObject({ versionId: null, skipped: { gates: ['validation'] } });
      expect(await usageConsumers([w.v1])).toEqual([]); // the preview registered nothing
      const r = await svc.unpublish(alice(), w.v2);
      expect(r).toMatchObject({ changed: true, published: null, fallback: { skipped: { gates: ['validation'] } } });
      expect(await usageConsumers([w.v1])).toEqual([]); // the failed registration was rolled back with the gate savepoint
      expect(await pointerOf(w.workflowId)).toBeNull();
    });
  });

  test('unpublishInTx refuses a transaction opened for another workspace with the explicit internal error, before any read or write', async () => {
    const w = await pair();
    const other: TenantContext = { ...alice(), workspaceId: '00000000-0000-4000-8000-0000000000aa' };
    const err = await fail(db.withTenant(alice(), (tx) => svc.unpublishInTx(tx, other, w.v2, { fallback: 'auto', source: 'config_apply' })));
    expect(err).toBeInstanceOf(TxWorkspaceMismatchError);
    expect(err.code).toBe('internal');
    expect([await pointerOf(w.workflowId), await statusOf(w.v2)]).toEqual([w.v2, 'published']);
    expect(await auditCount('workflow.unpublished', w.v2)).toBe(0);
  });

  test('the reason is cut to 500 characters in the audit entry (config apply bypasses the request schema)', async () => {
    const w = await pair();
    const { result } = await db.withTenant(alice(), (tx) => svc.unpublishInTx(tx, alice(), w.v2, { fallback: 'none', reason: 'x'.repeat(900), source: 'config_apply' }));
    expect(result.changed).toBe(true);
    expect((await audit('workflow.unpublished', w.v2))[0]!.data.reason).toHaveLength(500);
  });

  test('three versions: v3 falls back to v2 (not v1); a retired v2 is skipped when v3 is unpublished later', async () => {
    const w = await pair(); // v1 archived, v2 published
    const v3 = await nextVersion(w.workflowId); // v2 archived, v3 published
    expect([await statusOf(w.v1), await statusOf(w.v2), await statusOf(v3)]).toEqual(['archived', 'archived', 'published']);
    const r = await svc.unpublish(alice(), v3);
    expect(r).toMatchObject({ changed: true, published: { id: w.v2, version: 2 }, fallback: { versionId: w.v2, version: 2, skipped: null } });
    expect([await statusOf(w.v1), await statusOf(w.v2), await statusOf(v3)]).toEqual(['archived', 'published', 'retired']);
    expect(await pointerOf(w.workflowId)).toBe(w.v2);

    // v2 is retired too (to none); a fresh v4 is published on the pointerless workflow and unpublished: v3 and v2 are retired, so the candidate is v1
    await svc.unpublish(alice(), w.v2, { fallback: 'none' });
    expect(await pointerOf(w.workflowId)).toBeNull();
    const v4 = await nextVersion(w.workflowId);
    expect(await statusOf(w.v2)).toBe('retired'); // a publish does not touch retired versions
    const r4 = await svc.unpublish(alice(), v4);
    expect(r4.fallback).toMatchObject({ versionId: w.v1, version: 1 }); // retired v2 and v3 stay skipped
    expect([await statusOf(w.v1), await statusOf(w.v2), await statusOf(v3), await statusOf(v4)]).toEqual(['published', 'retired', 'retired', 'retired']);
  });

  test('an API-key actor has no publish right (403), and through unpublishInTx its fallback is gated as a non-admin (a hub scope the fallback lacks lands on none)', async () => {
    const keyCtx: TenantContext = { workspaceId: ws, actor: { kind: 'system', userId: null, apiKeyId: '00000000-0000-4000-8000-0000000000bb', roles: [], attributes: {} }, requestId: 'req-unpublish-key' };
    const w = await pair();
    expect((await fail(svc.unpublish(keyCtx, w.v2))).code).toBe('missing_permission');
    expect(await pointerOf(w.workflowId)).toBe(w.v2);
    await unlocked(`update public.transitions set allowed_roles = '{approver}', hub_scope = $2::jsonb where version_id = $1 and key = 'finish'`, [w.v2, JSON.stringify(hubIsMine)]);
    const { result } = await db.withTenant(keyCtx, (tx) => svc.unpublishInTx(tx, keyCtx, w.v2, { fallback: 'auto', source: 'config_apply' }));
    expect(result).toMatchObject({ changed: true, published: null, fallback: { skipped: { gates: ['hub_scope'] } } });
  });

  describe('LOW-6: an open run on a retired version, pointer NULL', () => {
    test('the actor can still read the record, see and fire the run\'s transitions; only the table-level transition/startable summary empties', async () => {
      await setGrant(ws, tableId, 'member', ['view', 'edit']);
      const grant = async (d: string): Promise<void> => {
        for (const key of ['submit', 'finish']) {
          const body = { allowedRoles: ['member'], condition: null, requireAssignee: key === 'finish', fourEyes: null, escalateAfterHours: null, escalationRoles: [] };
          expect((await as('alice').put(`/v1/transitions/${await transitionIdOf(d, key)}/access`).send(body)).status).toBe(200);
        }
      };
      const w = await pair({}, grant);
      const row = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { hub: 'h1' } });
      expect(row.status).toBe(201);
      const rowId = (row.body as { id: string }).id;
      const columnId = await statusColumnOf(w.workflowId);
      const started = await as('alice').post(`/v1/tables/${tableId}/rows/${rowId}/runs/${columnId}`).send({ input: {} });
      expect([started.status, started.body.code]).toEqual([201, undefined]);
      const run = started.body as RunDTO;
      await adminSql(`insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id) values ($1, $2, $3, $4, $5)`, [ws, tableId, rowId, columnId, SEED.users.carol]);
      expect((await as('alice').put(`/v1/workflows/${w.workflowId}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
      const access = t.app.get(AccessService);
      const keysOf = async () => ((await as('carol').get(`/v1/runs/${run.id}/available-transitions`)).body as { key: string }[]).map((x) => x.key);

      const before = await access.effectiveAccess(carol(), tableId);
      expect(before.transitions[w.workflowId]!.map((x) => x.key).sort()).toEqual(['finish', 'submit']);
      expect(before.startable).toContain(w.workflowId);
      expect(await keysOf()).toEqual(['submit']);

      await svc.unpublish(alice(), w.v2, { fallback: 'none' }); // pointer NULL, the run is open on the retired v2
      expect(await pointerOf(w.workflowId)).toBeNull();

      // (b) the actor's access to the record is untouched: the grant is the table's, not the pointer's
      const got = await as('carol').get(`/v1/tables/${tableId}/rows/${rowId}`);
      expect(got.status).toBe(200);
      const after = await access.effectiveAccess(carol(), tableId);
      expect(after.actions).toEqual(expect.arrayContaining(['view', 'edit']));
      // what DOES change is the table-level summary built from the pointer (access.service.ts loadTransitions / loadStartable)
      expect(after.transitions[w.workflowId]).toBeUndefined();
      expect(after.startable).not.toContain(w.workflowId);

      // (a) the run still offers and fires its own version's transitions, to completion
      expect(await keysOf()).toEqual(['submit']);
      const submit = await as('carol').post(`/v1/runs/${run.id}/transitions/submit`).send({ input: {} });
      expect([submit.status, submit.body.code]).toEqual([200, undefined]);
      expect(await keysOf()).toEqual(['finish']);
      const finish = await as('carol').post(`/v1/runs/${run.id}/transitions/finish`).send({ input: {} });
      expect([finish.status, finish.body.code]).toEqual([200, undefined]);
      expect((await adminSql<{ status: string; version_id: string }>(`select status, version_id from public.workflow_runs where id = $1`, [run.id]))[0]).toEqual({ status: 'completed', version_id: w.v2 });
    });
  });

  test('preview: says what auto would do and writes nothing, not even audit rows', async () => {
    const w = await pair();
    const before = (await adminSql<{ n: string }>(`select count(*)::text as n from public.audit_log where workspace_id = $1`, [ws]))[0]!.n;
    const p = await svc.preview(alice(), w.v2);
    expect(p).toMatchObject({
      changed: false,
      version: { id: w.v2, status: 'published' },
      published: { id: w.v1, version: 1 },
      fallback: { requested: 'auto', versionId: w.v1, skipped: null },
      openRuns: 0,
      statusSync: 'queued',
      boundTable: { tableId, startPolicy: 'manual', autoStarts: false },
      enabledInvokers: {},
    });
    expect(await pointerOf(w.workflowId)).toBe(w.v2);
    // a skipped outcome is previewed too (a ledger-posting fallback, an actor without ledger_post)
    await unlocked(`update public.transitions set allowed_roles = '{ghost_role}' where version_id = $1 and key = 'finish'`, [w.v1]);
    expect((await svc.preview(alice(), w.v2)).fallback.skipped).toEqual({ gates: ['validation'] });
    expect((await adminSql<{ n: string }>(`select count(*)::text as n from public.audit_log where workspace_id = $1`, [ws]))[0]!.n).toBe(before);
    expect((await fail(svc.preview(dave(), w.v2))).code).toBe('missing_permission');
    expect((await fail(svc.preview(alice(), w.v1))).details).toEqual({ reason: 'not_published', status: 'archived' });
  });
});
