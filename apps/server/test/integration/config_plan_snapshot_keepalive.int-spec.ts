// The export's rows reader (the analyse path of a plan, the diff and export routes, and the drift check) keeps the plan's snapshot transaction from idling, and stops doing so when it ends.
// A deployed fixture gives the workspace a config table with rows (fee_schemes), so the export reads rows through the reader. The first such read
// sleeps 7 s while every snapshot transaction has its idle limit shortened to 5 s. Fictional data only.
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { ConfigDriftService } from '../../src/modules/config/drift/config-drift';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { rowsRead } from '../../src/modules/config/export/export-rows';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { approve, call, deploy, fixtureFiles, makePlan, newPlanWs, planBody, url } from '../support/config-plan';
import { as } from '../support/http';

jest.setTimeout(300_000);

let t: TestApp;
let db: DbService;
beforeAll(async () => {
  t = await createTestApp();
  db = t.app.get(DbService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const pkgFiles = (): Record<string, string> => Object.fromEntries(Object.entries(fixtureFiles()).filter(([p]) => !p.startsWith('tests/access/')));

/** While armed: snapshot reads get a 5 s idle limit; the first non-snapshot read made inside a snapshot sleeps 7 s first. */
function slowFirstRead(): { slept: () => number; restore: () => void } {
  const real = db.withTenantRead.bind(db);
  let inSnapshot = 0;
  let slept = 0;
  const spy = jest.spyOn(db, 'withTenantRead').mockImplementation((async (ctx: never, fn: (tx: never) => Promise<unknown>, opts?: { snapshot?: boolean; primary?: boolean }) => {
    if (opts?.snapshot) {
      inSnapshot++;
      try {
        return await real(ctx, async (tx) => {
          await sql`select set_config('idle_in_transaction_session_timeout', '5s', true)`.execute(tx as never);
          return fn(tx as never);
        }, opts);
      } finally {
        inSnapshot--;
      }
    }
    if (inSnapshot > 0 && slept === 0) {
      slept++;
      return real(ctx, async (tx) => {
        await sql`select pg_sleep(7)`.execute(tx as never);
        return fn(tx as never);
      }, opts);
    }
    return real(ctx, fn as never, opts);
  }) as never);
  return { slept: () => slept, restore: () => spy.mockRestore() };
}

describe('[platform] the export rows reader keeps the plan snapshot alive', () => {
  let w: Awaited<ReturnType<typeof newPlanWs>>;
  beforeAll(async () => {
    w = await newPlanWs();
    await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' });
    const first = await makePlan(t, w, planBody(pkgFiles()));
    expect((await approve(t, w, first.id)).status).toBe(200);
    expect((await deploy(t, w, { planId: first.id })).status).toBe(201);
  });

  test('[core] diff: a 7 s rows read under a 5 s idle limit still answers 200', async () => {
    const s = slowFirstRead();
    try {
      const r = await call(t, 'alice', 'post', url(w, 'diff')).send(planBody(pkgFiles()));
      expect({ slept: s.slept(), status: r.status, changes: r.body?.changes, code: r.body?.code }).toEqual({ slept: 1, status: 200, changes: [], code: undefined });
    } finally {
      s.restore();
    }
  });

  test('[core] every keepalive interval set during a diff is cleared by the time the diff answers', async () => {
    const made: unknown[] = [];
    const cleared = new Set<unknown>();
    const realSet = global.setInterval;
    const realClear = global.clearInterval;
    const setSpy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      const h = realSet(fn, ms);
      if (ms === 3_000) made.push(h);
      return h;
    }) as never);
    const clearSpy = jest.spyOn(global, 'clearInterval').mockImplementation(((h: never) => {
      cleared.add(h);
      return realClear(h);
    }) as never);
    try {
      const r = await call(t, 'alice', 'post', url(w, 'diff')).send(planBody(pkgFiles()));
      expect(r.status).toBe(200);
      expect({ made: made.length > 0, uncleared: made.filter((h) => !cleared.has(h)).length }).toEqual({ made: true, uncleared: 0 });
    } finally {
      for (const h of made) realClear(h as never);
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  test('[core] plan: a 7 s rows read under a 5 s idle limit leaves a plan that is made', async () => {
    const s = slowFirstRead();
    try {
      const plan = await makePlan(t, w, planBody(pkgFiles()));
      expect({ slept: s.slept(), status: plan.status, internal: plan.findings.some((f) => f.code === 'internal') }).toEqual({ slept: 1, status: 'ready', internal: false });
    } finally {
      s.restore();
    }
  });

  test('[core] export: a 7 s rows read under a 5 s idle limit still answers 200', async () => {
    const s = slowFirstRead();
    try {
      const r = await call(t, 'alice', 'get', url(w, 'export'));
      expect({ slept: s.slept(), status: r.status, code: r.body?.code }).toEqual({ slept: 1, status: 200, code: undefined });
    } finally {
      s.restore();
    }
  });

  test('[core] a rows read that waits on a lock is cancelled, not held as long as the lock: the snapshot is let go', async () => {
    const [{ rel }] = await adminSql<{ rel: string }>(
      `select format('%I.%I', n.nspname, c.relname) as rel from public.data_tables d join pg_class c on c.relname = d.physical_name join pg_namespace n on n.oid = c.relnamespace where d.workspace_id = $1 and d.key = 'fee_schemes'`,
      [w.id],
    );
    const was = rowsRead.statementTimeoutMs;
    rowsRead.statementTimeoutMs = 500;
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query(`lock table ${rel} in access exclusive mode`);
      const r = await call(t, 'alice', 'get', url(w, 'export'));
      expect(r.body?.code).toBe('statement_timeout');
    } finally {
      rowsRead.statementTimeoutMs = was;
      await c.query('rollback');
      c.release();
    }
  });

  test('[core] the rows read puts back the statement timeout of a transaction that is not its own', async () => {
    const seen = await db.withTenantRead(
      w.ctx(),
      async (tx) => {
        const now = async (): Promise<string> => (await sql<{ v: string }>`select current_setting('statement_timeout') as v`.execute(tx)).rows[0]!.v;
        await sql`select set_config('statement_timeout', '45s', true)`.execute(tx);
        const m = await t.app.get(ConfigExportService).exportModelInTx(tx, w.ctx());
        return { rows: m.tables.fee_schemes!.rows!.rows.length > 0, after: await now() };
      },
      { primary: true },
    );
    expect(seen).toEqual({ rows: true, after: '45s' });
  });

  // last: it locks the workspace
  test('[core] status and the drift sweep: a 7 s rows read under a 5 s idle limit still gives the drift', async () => {
    await adminSql(`update public.workspaces set config_mode = 'locked' where id = $1`, [w.id]);
    let s = slowFirstRead();
    try {
      const r = await call(t, 'alice', 'get', url(w, 'status'));
      expect({ slept: s.slept(), status: r.status, drift: r.body?.drift, code: r.body?.code }).toEqual({ slept: 1, status: 200, drift: [], code: undefined });
    } finally {
      s.restore();
    }
    s = slowFirstRead();
    try {
      await t.app.get(ConfigDriftService).sweep(); // throws when a check could not run
      expect(s.slept()).toBe(1);
    } finally {
      s.restore();
    }
  });
});
