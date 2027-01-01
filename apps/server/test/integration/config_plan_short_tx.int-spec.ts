// A config plan does not hold a database transaction open while it computes: the idle-in-transaction limit (10 s) kills a transaction that waits, and a
// large package takes longer than that to plan. Fictional data only; the package is the conformance fixture repeated under new keys.
import { sql } from 'kysely';
import { ConfigPlanService } from '../../src/modules/config/plan/config-plan.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, colReq, makeTable } from '../support/factories';
import { approve, call, deploy, makePlan, newPlanWs, planBody, planRow, scaledFiles, url } from '../support/config-plan';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

jest.setTimeout(300_000);

let t: TestApp;
let plans: ConfigPlanService;
beforeAll(async () => {
  t = await createTestApp();
  plans = t.app.get(ConfigPlanService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

/** The transactions of this database that are open and waiting for the client. */
const idleInTransaction = async (): Promise<{ pid: number; ms: number }[]> =>
  (await adminSql<{ pid: number; ms: string }>(`select pid, extract(epoch from now() - state_change) * 1000 as ms from pg_stat_activity where state = 'idle in transaction' and datname = current_database()`)).map((r) => ({ pid: r.pid, ms: Number(r.ms) }));

/** Runs `fn` while sampling the idle-in-transaction sessions; the longest any one of them waited. */
async function longestIdle<T>(fn: () => Promise<T>): Promise<{ value: T; maxMs: number }> {
  let stop = false;
  let maxMs = 0;
  const sampler = (async () => {
    while (!stop) {
      for (const s of await idleInTransaction()) maxMs = Math.max(maxMs, s.ms);
      await new Promise((r) => setTimeout(r, 25));
    }
  })();
  try {
    return { value: await fn(), maxMs };
  } finally {
    stop = true;
    await sampler;
  }
}

describe('[platform] config plan holds no transaction while it computes', () => {
  test('no transaction is open when the plan starts to compute', async () => {
    const w = await newPlanWs();
    const open: number[] = [];
    const real = plans.make.bind(plans);
    const spy = jest.spyOn(plans, 'make').mockImplementation(async (ws, row) => {
      open.push(...(await idleInTransaction()).map((s) => s.pid));
      return real(ws, row);
    });
    try {
      const plan = await makePlan(t, w, planBody(scaledFiles(3)));
      expect(plan.status).toBe('ready');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(open).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test('a large synthetic package is planned with no transaction waiting anywhere near the limit', async () => {
    const w = await newPlanWs();
    const { value: plan, maxMs } = await longestIdle(() => makePlan(t, w, planBody(scaledFiles(60))));
    expect(plan.status).toBe('ready');
    expect(plan.changes.length).toBeGreaterThan(1400);
    // the limit is 10 s; well under it leaves room for a slow box and still fails if a transaction is held across the compute again
    expect(maxMs).toBeLessThan(4_000);
  });

  test('a change after the snapshot is caught when the plan is applied, and nothing is applied', async () => {
    const w = await newPlanWs();
    expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' })).status).toBe(200);
    const plan = await makePlan(t, w, planBody(scaledFiles(10)));
    expect(plan.blocked).toBe(false);
    expect(plan.status).toBe('ready');
    expect((await approve(t, w, plan.id)).status).toBe(200);
    await makeTable(w.id, 'alice', 'late_arrivals', [colReq('text', { key: 'note' })]);
    const r = await deploy(t, w, { planId: plan.id });
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 409, reason: 'plan_stale' });
    expect((await adminSql(`select 1 from public.config_deployments where workspace_id = $1 and result = 'applied'`, [w.id])).length).toBe(0);
  });

  test('push computes its plan with no transaction open, and stores it', async () => {
    const w = await newPlanWs();
    expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' })).status).toBe(200);
    const open: number[] = [];
    const real = plans.make.bind(plans);
    const spy = jest.spyOn(plans, 'make').mockImplementation(async (ws, row) => {
      open.push(...(await idleInTransaction()).map((s) => s.pid));
      return real(ws, row);
    });
    try {
      const r = await call(t, 'alice', 'post', url(w, 'push')).send(planBody(scaledFiles(3)));
      expect(r.status).toBe(200);
      expect(r.body.plan.status).toBe('ready');
      expect(r.body.needs).toBe('approval');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(open).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test('a plan that is no longer running when the compute ends is left as it is', async () => {
    const w = await newPlanWs();
    const real = plans.make.bind(plans);
    const spy = jest.spyOn(plans, 'make').mockImplementation(async (ws, row) => {
      const out = await real(ws, row);
      await adminSql(`update public.config_plans set status = 'failed' where workspace_id = $1 and id = $2`, [ws, row.id]);
      return out;
    });
    try {
      const created = await call(t, 'alice', 'post', url(w, 'plans')).send(planBody(scaledFiles(1)));
      expect(created.status).toBe(202);
      await drainQueue('wb_maintenance');
      const row = await planRow((created.body as { planId: string }).planId);
      expect(row.status).toBe('failed');
      expect(row.result).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  // The data checks read through `input.reader`, which opens read transactions of its own while the plan's snapshot transaction sends nothing.
  // On a populated workspace those reads outlast the idle limit; the limit is shortened here and the check waits past it.
  test('a data check that reads longer than the idle limit does not end the snapshot transaction: the plan is ready, not `internal`', async () => {
    const w = await newPlanWs();
    const slow = {
      name: 'slow_data_check',
      run: async (input: Parameters<Parameters<ConfigPlanService['register']>[0]['run']>[0]) => {
        await sql`select set_config('idle_in_transaction_session_timeout', '5s', true)`.execute(input.tx);
        await input.reader((rtx) => sql`select pg_sleep(7)`.execute(rtx));
        return [];
      },
    };
    const unregister = plans.register(slow);
    try {
      const plan = await makePlan(t, w, planBody(scaledFiles(1)));
      // a fresh workspace has findings of its own (blocked or not); this test is about the plan being made at all
      expect({ status: plan.status, internal: plan.findings.some((f) => f.code === 'internal') }).toEqual({ status: 'ready', internal: false });
    } finally {
      unregister();
    }
  });
});
